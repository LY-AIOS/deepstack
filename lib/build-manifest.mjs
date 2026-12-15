/**
 * Full-artifact build manifest computation & immutability verification (D3 Amendment #1).
 *
 * Pure Node.js ESM with zero external dependencies and zero sync blocking calls.
 * Covers the shipped product closure under a DeepStack build root:
 * extensions/deepstack-pi/**, lib/**, scripts/**, adapters/** (the MCP bridge, advisor
 * runner, SDK client, and MiniApp console product surface), package.json, plugin.json,
 * and evals/*.json. Docs/templates (skills/, templates/, LICENSE, README) are not
 * runtime code and stay outside this closure; a clean manifest is not a claim about
 * the full NPM tarball.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUILD_MANIFEST_SCHEMA = 1;

export const TRUSTED_CLOSURE_DIRS = [
  'extensions/deepstack-pi',
  'lib',
  'scripts',
  'adapters',
];

export const TRUSTED_ROOT_FILES = [
  'package.json',
  'plugin.json',
];

export const TRUSTED_EVAL_DIR = 'evals';
const ALLOWED_EXTS = new Set(['.js', '.mjs', '.json']);
const IGNORED_NAMES = new Set(['.DS_Store']);

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

async function sha256FileAsync(filePath) {
  const buf = await fs.readFile(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

async function walkClosureDirAsync(baseRoot, relDir, outFiles, symlinkHits) {
  const startAbs = path.join(baseRoot, relDir);
  let rootStat;
  try {
    rootStat = await fs.lstat(startAbs);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (rootStat.isSymbolicLink()) {
    symlinkHits.push(relDir);
    return;
  }
  if (!rootStat.isDirectory()) return;

  async function visit(dirAbs) {
    const entries = await fs.readdir(dirAbs, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      const fullAbs = path.join(dirAbs, entry.name);
      const rel = toPosixRel(baseRoot, fullAbs);
      if (entry.isSymbolicLink()) {
        symlinkHits.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') {
          symlinkHits.push(`unexpected-dir:${rel}`);
          continue;
        }
        await visit(fullAbs);
        continue;
      }
      if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (ALLOWED_EXTS.has(ext)) {
          outFiles.push({ rel, abs: fullAbs });
        } else {
          // Record non-code artifacts inside closure dirs as unexpected unless known
          outFiles.push({ rel, abs: fullAbs, nonStandardExt: ext });
        }
      }
    }
  }

  await visit(startAbs);
}

async function collectClosureFilesAsync(deepstackRoot) {
  const absRoot = path.resolve(deepstackRoot);
  const files = [];
  const anomalies = [];

  for (const rel of TRUSTED_ROOT_FILES) {
    const abs = path.join(absRoot, rel);
    try {
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) anomalies.push(`symlink:${rel}`);
      else if (st.isFile()) files.push({ rel, abs });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  for (const relDir of TRUSTED_CLOSURE_DIRS) {
    await walkClosureDirAsync(absRoot, relDir, files, anomalies);
  }

  // Include governance/routing eval assets when present in the build tree.
  const evalsAbs = path.join(absRoot, TRUSTED_EVAL_DIR);
  try {
    const evalStat = await fs.lstat(evalsAbs);
    if (evalStat.isSymbolicLink()) {
      anomalies.push(`symlink:${TRUSTED_EVAL_DIR}`);
    } else if (evalStat.isDirectory()) {
      const entries = await fs.readdir(evalsAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry.name)) continue;
        const abs = path.join(evalsAbs, entry.name);
        const rel = `${TRUSTED_EVAL_DIR}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          anomalies.push(`symlink:${rel}`);
        } else if (entry.isFile() && entry.name.endsWith('.json')) {
          files.push({ rel, abs });
        }
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { absRoot, files, anomalies };
}

export function computeManifestDigest(filesMap) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson({ schema: BUILD_MANIFEST_SCHEMA, files: filesMap }))
    .digest('hex');
}

export async function computeBuildManifestAsync(deepstackRoot) {
  const { absRoot, files, anomalies } = await collectClosureFilesAsync(deepstackRoot);
  if (anomalies.length > 0) {
    throw new Error(`Cannot compute build manifest: closure anomalies (${anomalies.join(', ')})`);
  }

  const filesMap = {};
  for (const item of files) {
    filesMap[item.rel] = await sha256FileAsync(item.abs);
  }

  const manifestSha256 = computeManifestDigest(filesMap);
  return {
    schema: BUILD_MANIFEST_SCHEMA,
    manifestSha256,
    fileCount: Object.keys(filesMap).length,
    files: filesMap,
    deepstackRoot: absRoot,
  };
}

/**
 * Resolve real and effective POSIX identities. Filesystem access uses the effective
 * UID/GID; a root real UID can regain privileges even after euid is dropped, so the
 * managed trust boundary treats both as part of the actual execution identity.
 */
export function resolveExecutionIdentity(options = {}) {
  const realUid = options.currentRealUid === null
    ? null
    : Number.isInteger(options.currentRealUid)
      ? options.currentRealUid
      : Number.isInteger(options.currentUid)
        ? options.currentUid
        : (typeof process.getuid === 'function' ? process.getuid() : null);
  const effectiveUid = options.currentEuid === null
    ? null
    : Number.isInteger(options.currentEuid)
      ? options.currentEuid
      : Number.isInteger(options.currentUid)
        ? options.currentUid
        : (typeof process.geteuid === 'function' ? process.geteuid() : realUid);
  const realGid = Number.isInteger(options.currentGid)
    ? options.currentGid
    : (typeof process.getgid === 'function' ? process.getgid() : null);
  const effectiveGid = Number.isInteger(options.currentEgid)
    ? options.currentEgid
    : (typeof process.getegid === 'function' ? process.getegid() : realGid);
  return { realUid, effectiveUid, realGid, effectiveGid };
}

export async function checkPathImmutableAsync(targetPath, options = {}) {
  const resolved = path.resolve(targetPath);
  if (typeof options.checkWritable === 'function') {
    const res = await options.checkWritable(resolved);
    if (res && typeof res === 'object') return res;
    return res
      ? { immutable: false, reason: 'writable-by-execution-uid' }
      : { immutable: true, reason: null };
  }

  const { realUid, effectiveUid, effectiveGid } = resolveExecutionIdentity(options);
  const uid = effectiveUid;

  if (uid === null) {
    return { immutable: false, reason: 'posix-uid-unavailable' };
  }
  if (realUid === null) {
    return { immutable: false, reason: 'posix-real-uid-unavailable' };
  }
  if (uid === 0) {
    return { immutable: false, reason: 'execution-uid-is-root' };
  }
  // A root real UID can re-raise the effective UID (for example via setuid-like
  // launchers), so it is not a trustworthy execution identity even when euid != 0.
  if (realUid === 0) {
    return { immutable: false, reason: 'execution-real-uid-is-root' };
  }

  let st;
  try {
    st = await fs.lstat(resolved);
  } catch (error) {
    return { immutable: false, reason: `path-stat-failed:${error.code || error.message}` };
  }
  if (st.isSymbolicLink()) {
    return { immutable: false, reason: 'symlink-not-allowed' };
  }
  // An owner can always chmod +w, so ownership by the execution UID is unsafe.
  if (st.uid === uid) {
    return { immutable: false, reason: 'owned-by-execution-uid' };
  }
  if ((st.mode & 0o002) !== 0) {
    return { immutable: false, reason: 'world-writable' };
  }
  const hasEffectiveUid = typeof process.geteuid === 'function';
  const currentUidForAccess = hasEffectiveUid ? process.geteuid() : process.getuid?.();
  // Compare against the real process identity, not an "was anything injected" flag:
  // managed-auth propagates the process-derived UID and must still get the kernel
  // W_OK probe. Test-injected synthetic UIDs naturally differ from the real one.
  if (uid === currentUidForAccess) {
    try {
      await fs.access(resolved, fsConstants.W_OK);
      return { immutable: false, reason: 'writable-by-execution-uid' };
    } catch {
      // EACCES / EROFS is expected and confirms kernel write refusal
    }
  } else if (Number.isInteger(effectiveGid) && st.gid === effectiveGid && (st.mode & 0o020) !== 0) {
    return { immutable: false, reason: 'group-writable' };
  }

  return { immutable: true, reason: null };
}

/**
 * Verify every directory along the ancestor chain from filesystem root down to targetPath
 * (inclusive of non-leaf parent dirs, checking targetPath itself only when checkLeaf=true).
 */
export async function checkAncestorChainImmutableAsync(targetPath, options = {}) {
  const { checkLeaf = false, stopAt = null, ...checkOpts } = options;
  const abs = path.resolve(targetPath);
  const stopResolved = stopAt ? path.resolve(stopAt) : null;
  const parsed = path.parse(abs);
  const segments = abs.slice(parsed.root.length).split(path.sep).filter(Boolean);

  const ancestors = [parsed.root];
  let cur = parsed.root;
  const limit = checkLeaf ? segments.length : Math.max(0, segments.length - 1);
  for (let i = 0; i < limit; i += 1) {
    cur = path.join(cur, segments[i]);
    if (stopResolved && cur === stopResolved) break;
    ancestors.push(cur);
  }

  const checked = [];
  for (const dirPath of ancestors) {
    // eslint-disable-next-line no-await-in-loop
    const res = await checkPathImmutableAsync(dirPath, checkOpts);
    checked.push(dirPath);
    if (!res.immutable) {
      return {
        immutable: false,
        reason: dirPath === abs ? res.reason : `ancestor-${res.reason}`,
        failingPath: dirPath,
        checked,
      };
    }
  }
  return { immutable: true, reason: null, failingPath: null, checked };
}

export async function verifyLoaderBindingAsync(loaderEntryPath, deepstackRoot, expectedManifestSha256 = null) {
  const absLoaderEntry = path.resolve(loaderEntryPath);
  const absRoot = path.resolve(deepstackRoot);
  let canonicalRoot = absRoot;
  try {
    canonicalRoot = await fs.realpath(absRoot);
  } catch {
    return { ok: false, reason: 'build-root-unresolvable' };
  }
  const canonicalEntry = path.join(canonicalRoot, 'extensions', 'deepstack-pi', 'index.js');
  const expectedUrl = pathToFileURL(canonicalEntry).href;
  const absEntryUrl = pathToFileURL(path.join(absRoot, 'extensions', 'deepstack-pi', 'index.js')).href;

  let st;
  try {
    st = await fs.lstat(absLoaderEntry);
  } catch (error) {
    return { ok: false, reason: `loader-entry-unreadable:${error.code || error.message}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: 'loader-entry-not-regular-file' };
  }

  let content;
  try {
    content = await fs.readFile(absLoaderEntry, 'utf8');
  } catch (error) {
    return { ok: false, reason: `loader-entry-unreadable:${error.code || error.message}` };
  }

  if (!content.includes(expectedUrl) && !content.includes(absEntryUrl)) {
    return { ok: false, reason: 'loader-target-mismatch' };
  }
  if (expectedManifestSha256 && !content.includes(expectedManifestSha256)) {
    return { ok: false, reason: 'loader-manifest-mismatch' };
  }
  return { ok: true, reason: null };
}

export async function checkRuntimeExecutableImmutableAsync(executablePath, options = {}) {
  const absExe = path.resolve(executablePath);
  if (typeof options.checkWritable === 'function') {
    const chain = await checkAncestorChainImmutableAsync(absExe, { ...options, checkLeaf: true });
    if (!chain.immutable) {
      return { immutable: false, reason: `runtime-${chain.reason}`, failingPath: chain.failingPath };
    }
    return { immutable: true, reason: null, failingPath: null };
  }

  // On POSIX, /usr/bin/node or /opt/homebrew/bin/node may be a symlink owned by root/brew.
  // Verify the symlink's parent ancestor chain (no symlink replacement), then verify realpath target + ancestors.
  const parentChain = await checkAncestorChainImmutableAsync(path.dirname(absExe), { ...options, checkLeaf: true });
  if (!parentChain.immutable) {
    return { immutable: false, reason: `runtime-${parentChain.reason}`, failingPath: parentChain.failingPath };
  }

  let realExe;
  try {
    realExe = await fs.realpath(absExe);
  } catch (error) {
    return { immutable: false, reason: `runtime-realpath-failed:${error.code || error.message}`, failingPath: absExe };
  }
  const realChain = await checkAncestorChainImmutableAsync(realExe, { ...options, checkLeaf: true });
  if (!realChain.immutable) {
    return { immutable: false, reason: `runtime-${realChain.reason}`, failingPath: realChain.failingPath };
  }
  return { immutable: true, reason: null, failingPath: null };
}

export async function verifyBuildManifestAsync(deepstackRoot, expectedManifest, options = {}) {
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    manifestSha256: extra.manifestSha256 || null,
    fileCount: extra.fileCount ?? 0,
    missingFiles: extra.missingFiles || [],
    modifiedFiles: extra.modifiedFiles || [],
    extraFiles: extra.extraFiles || [],
    writablePaths: extra.writablePaths || [],
    immutable: extra.immutable ?? false,
  });

  if (!expectedManifest || typeof expectedManifest !== 'object' || expectedManifest.schema !== BUILD_MANIFEST_SCHEMA) {
    return fail('invalid-expected-manifest');
  }
  const expectedFiles = expectedManifest.files;
  if (!expectedFiles || typeof expectedFiles !== 'object' || Array.isArray(expectedFiles)) {
    return fail('invalid-expected-manifest-files');
  }

  const recomputedExpectedSha = computeManifestDigest(expectedFiles);
  if (
    typeof expectedManifest.manifestSha256 !== 'string'
    || expectedManifest.manifestSha256 !== recomputedExpectedSha
  ) {
    return fail('manifest-self-digest-mismatch');
  }
  if (options.expectedManifestSha256 && expectedManifest.manifestSha256 !== options.expectedManifestSha256) {
    return fail('expected-manifest-sha256-mismatch');
  }

  const absRoot = path.resolve(deepstackRoot);
  const { files, anomalies } = await collectClosureFilesAsync(absRoot);
  if (anomalies.length > 0) {
    return fail(`closure-anomaly:${anomalies[0]}`, { manifestSha256: recomputedExpectedSha });
  }

  const actualMap = {};
  for (const item of files) {
    actualMap[item.rel] = await sha256FileAsync(item.abs);
  }

  const missingFiles = [];
  const modifiedFiles = [];
  const extraFiles = [];

  for (const [rel, expectedEntry] of Object.entries(expectedFiles)) {
    const actualEntry = actualMap[rel];
    if (!actualEntry) {
      missingFiles.push(rel);
    } else if (
      actualEntry.sha256 !== expectedEntry?.sha256
      || actualEntry.bytes !== expectedEntry?.bytes
    ) {
      modifiedFiles.push(rel);
    }
  }

  for (const rel of Object.keys(actualMap)) {
    if (!Object.prototype.hasOwnProperty.call(expectedFiles, rel)) {
      extraFiles.push(rel);
    }
  }

  const actualManifestSha256 = computeManifestDigest(actualMap);

  if (missingFiles.length || modifiedFiles.length || extraFiles.length || actualManifestSha256 !== recomputedExpectedSha) {
    const primaryReason = missingFiles.length
      ? 'artifact-missing'
      : extraFiles.length
        ? 'unexpected-extra-artifact'
        : 'artifact-modified';
    return fail(primaryReason, {
      manifestSha256: actualManifestSha256,
      fileCount: Object.keys(actualMap).length,
      missingFiles,
      modifiedFiles,
      extraFiles,
    });
  }

  let immutable = false;
  const writablePaths = [];
  if (options.requireImmutable) {
    const pathsToCheck = [
      absRoot,
      ...TRUSTED_CLOSURE_DIRS.map((d) => path.join(absRoot, d)),
    ];
    for (const rel of Object.keys(actualMap)) {
      const full = path.join(absRoot, rel);
      pathsToCheck.push(full);
      let dir = path.dirname(full);
      while (dir.startsWith(absRoot + path.sep) && dir !== absRoot) {
        pathsToCheck.push(dir);
        dir = path.dirname(dir);
      }
    }
    const loaderEntryPath = options.loaderEntryPath
      ? path.resolve(options.loaderEntryPath)
      : (options.loaderDir ? path.join(path.resolve(options.loaderDir), 'index.js') : null);
    if (options.loaderDir) {
      const absLoader = path.resolve(options.loaderDir);
      pathsToCheck.push(
        absLoader,
        path.join(absLoader, 'index.js'),
        path.join(absLoader, 'package.json'),
      );
    }
    if (options.expectedManifestPath) {
      pathsToCheck.push(path.resolve(options.expectedManifestPath));
    }
    if (loaderEntryPath) {
      pathsToCheck.push(loaderEntryPath);
    }

    const ancestorTargets = [absRoot];
    if (options.loaderDir) ancestorTargets.push(path.resolve(options.loaderDir));
    if (options.expectedManifestPath) ancestorTargets.push(path.dirname(path.resolve(options.expectedManifestPath)));
    if (loaderEntryPath) ancestorTargets.push(path.dirname(loaderEntryPath));

    const seen = new Set();
    let firstImmReason = null;
    for (const ancestorTarget of ancestorTargets) {
      // eslint-disable-next-line no-await-in-loop
      const anc = await checkAncestorChainImmutableAsync(ancestorTarget, {
        ...options,
        checkLeaf: ancestorTarget !== absRoot,
      });
      if (!anc.immutable) {
        writablePaths.push({ path: anc.failingPath || ancestorTarget, reason: anc.reason });
        if (!firstImmReason) firstImmReason = anc.reason;
      }
    }
    for (const p of pathsToCheck) {
      if (seen.has(p)) continue;
      seen.add(p);
      // eslint-disable-next-line no-await-in-loop
      const chk = await checkPathImmutableAsync(p, options);
      if (!chk.immutable) {
        writablePaths.push({ path: p, reason: chk.reason });
        if (!firstImmReason) firstImmReason = chk.reason;
      }
    }
    if (options.runtimeExecutablePath) {
      const rtChk = await checkRuntimeExecutableImmutableAsync(options.runtimeExecutablePath, options);
      if (!rtChk.immutable) {
        writablePaths.push({ path: rtChk.failingPath || options.runtimeExecutablePath, reason: rtChk.reason });
        if (!firstImmReason) firstImmReason = rtChk.reason;
      }
    }
    if (writablePaths.length > 0) {
      return fail(`build-not-immutable:${firstImmReason || 'writable'}`, {
        manifestSha256: actualManifestSha256,
        fileCount: Object.keys(actualMap).length,
        writablePaths,
        immutable: false,
      });
    }
    if (loaderEntryPath) {
      const bindChk = await verifyLoaderBindingAsync(
        loaderEntryPath,
        absRoot,
        options.expectedManifestSha256 || expectedManifest.manifestSha256,
      );
      if (!bindChk.ok) {
        return fail(bindChk.reason, {
          manifestSha256: actualManifestSha256,
          fileCount: Object.keys(actualMap).length,
          immutable: false,
        });
      }
    }
    immutable = true;
  }

  return {
    ok: true,
    reason: null,
    manifestSha256: actualManifestSha256,
    fileCount: Object.keys(actualMap).length,
    missingFiles: [],
    modifiedFiles: [],
    extraFiles: [],
    writablePaths: [],
    immutable,
  };
}
