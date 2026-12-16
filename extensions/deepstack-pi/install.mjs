#!/usr/bin/env node
/**
 * Explicit opt-in installer / uninstaller for DeepStack's native Pi Extension.
 *
 * Guarantees (R12-05, R12-07, R12-09):
 * - Never auto-invoked; never guesses or mutates ~/.pi unless --agent-dir is explicitly supplied.
 * - Reads version dynamically from package.json (no hardcoded duplicate version string).
 * - Supports `--mode dev-link` (mutable local dev tree) and `--mode pinned` (immutable dir or clean detached commit).
 * - Safe rollback (`--uninstall` without `--force-remove`) requires `--repo` and verified safe readiness
 *   (UNLOCKED + 0 activeOps + 0 pending task locks/envelopes); `--force-remove` removes only the
 *   extension package and NEVER deletes `.tx.lock`, `writer.lock`, or `writer.active/*.op`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeBuildManifestAsync, verifyBuildManifestAsync } from '../../lib/build-manifest.mjs';
import { SKILL_DOC_CLOSURE } from '../../scripts/release-artifact.mjs';
import { createAsyncBridge, inspectRollbackReadinessAsync } from './lib/async-bridge.js';
import { inspectSourceGit } from '../../lib/git-probe.mjs';

const MARKER_FILE = '.deepstack-managed.json';
const MANIFEST_FILE = 'build-manifest.json';
const EXT_DIR_NAME = 'deepstack-pi';
const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function usage() {
  console.error(
    'Usage: node extensions/deepstack-pi/install.mjs --agent-dir <dir> <--install|--uninstall|--status> [--mode dev-link|pinned] [--source-root <dir>] [--repo <git-repo>] [--dry-run] [--force] [--force-remove] [--compact]',
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    agentDir: null,
    repo: null,
    sourceRoot: defaultRoot,
    action: null,
    mode: 'dev-link',
    dryRun: false,
    force: false,
    forceRemove: false,
    compact: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--agent-dir' || arg === '--repo' || arg === '--source-root' || arg === '--mode') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) usage();
      if (arg === '--agent-dir') opts.agentDir = path.resolve(next);
      else if (arg === '--repo') opts.repo = path.resolve(next);
      else if (arg === '--source-root') opts.sourceRoot = path.resolve(next);
      else if (next === 'dev-link' || next === 'pinned') opts.mode = next;
      else usage();
    } else if (arg === '--install' || arg === '--uninstall' || arg === '--status') {
      if (opts.action) usage();
      opts.action = arg.slice(2);
    } else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--force-remove') opts.forceRemove = true;
    else if (arg === '--compact') opts.compact = true;
    else usage();
  }

  if (!opts.agentDir || !opts.action) usage();
  return opts;
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sha256FileOrNull(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function readSourceVersions(sourceRoot) {
  const extPkg = readJsonOrNull(path.join(sourceRoot, 'extensions', 'deepstack-pi', 'package.json'));
  const corePkg = readJsonOrNull(path.join(sourceRoot, 'package.json'));
  return {
    extVersion: typeof extPkg?.version === 'string' ? extPkg.version : null,
    coreVersion: typeof corePkg?.version === 'string' ? corePkg.version : null,
  };
}

function loaderPackageJson(version, { withSkills = false } = {}) {
  return `${JSON.stringify({
    name: '@deepstack/pi-extension-loader',
    version,
    private: true,
    type: 'module',
    main: './index.js',
    pi: { extensions: ['./index.js'], ...(withSkills ? { skills: ['./skills'] } : {}) },
  }, null, 2)}\n`;
}

const SKILL_OWNER_FILE = '.deepstack-owned.json';

function isSafeSkillName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

function isSafeResourceRel(rel) {
  return typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
}

function isOwnedSkillDir(dir) {
  const owner = readJsonOrNull(path.join(dir, SKILL_OWNER_FILE));
  return owner?.managedBy === 'deepstack-pi-installer';
}

function sha256DirectoryOrNull(dir) {
  const files = [];
  const walk = (current, rel) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === SKILL_OWNER_FILE) continue;
      const full = path.join(current, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { files.push(`l:${nextRel}`); continue; }
      if (entry.isDirectory()) { walk(full, nextRel); continue; }
      if (entry.isFile()) {
        const sha = sha256FileOrNull(full);
        if (!sha) return;
        files.push(`f:${nextRel}:${sha}`);
      }
    }
  };
  walk(dir, '');
  return files.length > 0 ? crypto.createHash('sha256').update(files.join('\n')).digest('hex') : null;
}

function agentResourcePlan(sourceRoot, agentDir, force, marker = null) {
  const skills = [];
  const files = [];
  const blockers = [];
  const srcSkills = path.join(sourceRoot, 'skills');
  if (fs.existsSync(srcSkills)) {
    for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
      if (!entry.isDirectory() || !fs.existsSync(path.join(srcSkills, entry.name, 'SKILL.md'))) continue;
      const dest = path.join(agentDir, 'skills', entry.name);
      const destStat = safeLstat(dest);
      if (destStat && !force && (!destStat.isDirectory() || destStat.isSymbolicLink() || !isOwnedSkillDir(dest))) {
        blockers.push(`unmanaged-skill:${entry.name}`);
      }
      skills.push(entry.name);
    }
  }
  const rels = [...SKILL_DOC_CLOSURE, 'evals/hosts.json', 'evals/goal-adapters.json'];
  const prevFiles = new Map((Array.isArray(marker?.agentResources?.files) ? marker.agentResources.files : [])
    .filter((item) => item && typeof item.rel === 'string')
    .map((item) => [item.rel, typeof item.sha256 === 'string' ? item.sha256 : null]));
  for (const rel of rels) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const sha = sha256FileOrNull(src);
    const dest = path.join(agentDir, rel);
    const destStat = safeLstat(dest);
    if (destStat && !force) {
      const currentSha = destStat.isFile() ? sha256FileOrNull(dest) : null;
      const sameSource = Boolean(currentSha) && currentSha === sha;
      const managedPrevious = Boolean(currentSha) && prevFiles.has(rel) && prevFiles.get(rel) === currentSha;
      if (!sameSource && !managedPrevious) blockers.push(`unmanaged-agent-resource:${rel}`);
    }
    files.push({ rel, sha256: sha });
  }
  return { skills, files, blockers };
}

function stageAgentResources(sourceRoot, agentDir, plan) {
  const skillDigests = {};
  for (const name of plan.skills) {
    const dest = path.join(agentDir, 'skills', name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(sourceRoot, 'skills', name), dest, { recursive: true });
    fs.writeFileSync(path.join(dest, SKILL_OWNER_FILE), `${JSON.stringify({
      managedBy: 'deepstack-pi-installer', skill: name, installedAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
    skillDigests[name] = sha256DirectoryOrNull(dest);
  }
  for (const item of plan.files) {
    const src = path.join(sourceRoot, item.rel);
    const dest = path.join(agentDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return { skillDigests };
}

function cleanupAgentResources(marker, agentDir) {
  const resources = marker?.agentResources;
  if (!resources) return { removedSkills: [], removedFiles: [] };
  const removedSkills = [];
  const removedFiles = [];
  for (const name of Array.isArray(resources.skills) ? resources.skills : []) {
    if (!isSafeSkillName(name)) continue;
    const dest = path.join(agentDir, 'skills', name);
    if (isOwnedSkillDir(dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
      removedSkills.push(name);
    }
  }
  for (const item of Array.isArray(resources.files) ? resources.files : []) {
    if (!item || !isSafeResourceRel(item.rel)) continue;
    const dest = path.join(agentDir, item.rel);
    const cur = sha256FileOrNull(dest);
    if (cur && item.sha256 && cur === item.sha256) {
      try { fs.unlinkSync(dest); removedFiles.push(item.rel); } catch { /* best effort */ }
    }
  }
  return { removedSkills, removedFiles };
}

function stagePiSkillsClosure(sourceRoot, targetDir) {
  const srcSkills = path.join(sourceRoot, 'skills');
  if (!fs.existsSync(srcSkills)) return { staged: false, skillsCount: 0 };
  const skillsOut = path.join(targetDir, 'skills');
  fs.mkdirSync(skillsOut, { recursive: true });
  let skillsCount = 0;
  for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!fs.existsSync(path.join(srcSkills, entry.name, 'SKILL.md'))) continue;
    fs.cpSync(path.join(srcSkills, entry.name), path.join(skillsOut, entry.name), { recursive: true });
    skillsCount += 1;
  }
  for (const rel of SKILL_DOC_CLOSURE) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  for (const rel of ['evals/hosts.json', 'evals/goal-adapters.json']) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return { staged: true, skillsCount };
}

function loaderEntrySource(targetEntryAbs, runtimeConfig) {
  const entryUrl = pathToFileURL(targetEntryAbs).href;
  return [
    '// Managed by DeepStack opt-in installer; do not edit manually.',
    `import { createDeepStackExtension } from ${JSON.stringify(entryUrl)};`,
    `const config = ${JSON.stringify(runtimeConfig)};`,
    'export default function deepstackPiExtensionLoader(pi) {',
    '  createDeepStackExtension(config).register(pi);',
    '}',
    '',
  ].join('\n');
}

function readManagedMarker(targetDir) {
  const parsed = readJsonOrNull(path.join(targetDir, MARKER_FILE));
  return parsed?.managedBy === 'deepstack-pi-installer' ? parsed : null;
}

function safeLstat(targetPath) {
  try { return fs.lstatSync(targetPath); } catch { return null; }
}

function emitJson(payload, compact) {
  console.log(compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
}

async function evaluateInstallStatusAsync(exists, marker, opts) {
  if (!exists || !marker) {
    return {
      ok: true,
      action: 'status',
      agentDir: opts.agentDir,
      targetDir: path.join(opts.agentDir, 'extensions', EXT_DIR_NAME),
      installed: exists,
      managed: false,
      healthy: false,
      driftDetected: false,
      driftReasons: [],
    };
  }

  const targetDir = path.join(opts.agentDir, 'extensions', EXT_DIR_NAME);
  const sourceRoot = marker.deepstackRoot || opts.sourceRoot;
  const sourceEntry = marker.sourceEntry || path.join(sourceRoot, 'extensions', 'deepstack-pi', 'index.js');
  const coreBatch = path.join(sourceRoot, 'scripts', 'governance-batch.mjs');
  const driftReasons = [];

  if (!fs.existsSync(sourceEntry)) driftReasons.push('install-source-missing');
  if (!fs.existsSync(coreBatch)) driftReasons.push('core-scripts-missing');

  const { extVersion, coreVersion } = readSourceVersions(sourceRoot);
  if (extVersion && marker.version && extVersion !== marker.version) driftReasons.push('extension-version-drift');
  if (coreVersion && marker.coreVersion && coreVersion !== marker.coreVersion) driftReasons.push('core-version-drift');
  if (extVersion && coreVersion && extVersion !== coreVersion) driftReasons.push('extension-core-version-mismatch');

  const currentSha = sha256FileOrNull(sourceEntry);
  if (marker.entrySha256 && currentSha && currentSha !== marker.entrySha256) {
    driftReasons.push('entry-content-drift');
  }

  const gitNow = inspectSourceGit(sourceRoot);
  if (gitNow.status === 'UNKNOWN') {
    // Pinned installs claim an immutable, verifiable source; an UNKNOWN probe is
    // therefore drift. A dev-link deliberately points at a mutable local tree, so it
    // reports the UNKNOWN state (gitStatus/gitReason) without claiming drift.
    if (marker.installMode === 'pinned') {
      driftReasons.push(`source-git-status-unknown:${gitNow.reason}`);
    }
  } else if (marker.gitHead && gitNow.status === 'GIT' && gitNow.head && gitNow.head !== marker.gitHead) {
    driftReasons.push('source-branch-or-commit-drift');
  }

  let manifestVerification = null;
  if (marker.installMode === 'pinned' && (marker.manifestSha256 || marker.buildManifestPath)) {
    const manifestPath = marker.buildManifestPath || path.join(targetDir, MANIFEST_FILE);
    const expectedManifest = readJsonOrNull(manifestPath);
    if (!expectedManifest) {
      driftReasons.push('build-manifest-missing');
    } else {
      manifestVerification = await verifyBuildManifestAsync(sourceRoot, expectedManifest, {
        expectedManifestSha256: marker.manifestSha256 || undefined,
        loaderDir: targetDir,
        loaderEntryPath: path.join(targetDir, 'index.js'),
        expectedManifestPath: manifestPath,
      });
      if (!manifestVerification.ok) {
        driftReasons.push(`manifest-drift:${manifestVerification.reason}`);
      }
    }
  }

  return {
    ok: true,
    action: 'status',
    agentDir: opts.agentDir,
    targetDir,
    installed: true,
    managed: true,
    installMode: marker.installMode || 'dev-link',
    version: marker.version || null,
    coreVersion: marker.coreVersion || null,
    currentExtVersion: extVersion,
    currentCoreVersion: coreVersion,
    deepstackRoot: sourceRoot,
    gitStatus: gitNow.status,
    gitReason: gitNow.reason,
    manifestSha256: marker.manifestSha256 || null,
    artifactCount: marker.artifactCount ?? manifestVerification?.fileCount ?? null,
    healthy: driftReasons.length === 0,
    driftDetected: driftReasons.length > 0,
    driftReasons,
  };
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const targetDir = path.join(opts.agentDir, 'extensions', EXT_DIR_NAME);
  const targetStat = safeLstat(targetDir);
  const exists = Boolean(targetStat);
  const marker = exists && targetStat.isDirectory() ? readManagedMarker(targetDir) : null;

  if (opts.action === 'status') {
    emitJson(await evaluateInstallStatusAsync(exists, marker, opts), opts.compact);
    return;
  }

  if (opts.action === 'install') {
    const sourceRoot = opts.sourceRoot;
    const sourceEntry = path.join(sourceRoot, 'extensions', 'deepstack-pi', 'index.js');
    const coreBatch = path.join(sourceRoot, 'scripts', 'governance-batch.mjs');
    if (!fs.existsSync(sourceEntry) || !fs.existsSync(coreBatch)) {
      console.error(`install: missing extension/core files under ${sourceRoot}`);
      process.exit(1);
    }

    const { extVersion, coreVersion } = readSourceVersions(sourceRoot);
    if (!extVersion || !coreVersion || extVersion !== coreVersion) {
      console.error(`install: extension/core version mismatch (${extVersion} != ${coreVersion})`);
      process.exit(1);
    }

    const gitInfo = inspectSourceGit(sourceRoot);
    if (gitInfo.status === 'UNKNOWN' && opts.mode === 'pinned') {
      console.error(
        `install: refusing a pinned install because the source Git state is UNKNOWN (${gitInfo.reason}); `
        + 'a missing, timed-out, or unreadable git probe is not treated as a non-git directory',
      );
      process.exit(1);
    }
    if (opts.mode === 'pinned' && gitInfo.status === 'GIT') {
      if (gitInfo.dirty || gitInfo.branch) {
        console.error(
          'install: --mode pinned requires an immutable directory or clean detached/tagged commit (not a dirty or mutable branch working tree)',
        );
        process.exit(1);
      }
    }

    if (exists && !marker && !opts.force) {
      console.error(`install: refusing to overwrite unmanaged directory ${targetDir} without --force`);
      process.exit(1);
    }
    if (targetStat?.isSymbolicLink() && !opts.force) {
      console.error(`install: refusing symlinked target ${targetDir} without --force`);
      process.exit(1);
    }

    const agentResPlan = agentResourcePlan(sourceRoot, opts.agentDir, opts.force, marker);
    if (agentResPlan.blockers.length > 0) {
      console.error(`install: refusing to overwrite unmanaged agent resources (${agentResPlan.blockers.join(', ')}) without --force`);
      process.exit(1);
    }

    const entrySha256 = sha256FileOrNull(sourceEntry);
    const fullManifest = opts.mode === 'pinned' ? await computeBuildManifestAsync(sourceRoot) : null;
    const manifestOutPath = path.join(targetDir, MANIFEST_FILE);
    const runtimeConfig = {
      deepstackRoot: sourceRoot,
      installMode: opts.mode,
      expectedVersion: extVersion,
      webBase: './web',
      ...(opts.mode === 'pinned' ? {
        loaderDir: targetDir,
        loaderEntryPath: path.join(targetDir, 'index.js'),
      } : {}),
      ...(opts.mode === 'pinned' && entrySha256 ? { expectedEntrySha256: entrySha256 } : {}),
      ...(fullManifest ? { expectedManifestSha256: fullManifest.manifestSha256, expectedManifestPath: manifestOutPath } : {}),
    };

    if (!opts.dryRun) {
      if (exists) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.mkdirSync(targetDir, { recursive: true });
      if (fullManifest) {
        fs.writeFileSync(manifestOutPath, `${JSON.stringify(fullManifest, null, 2)}\n`, 'utf8');
      }
      const stagedSkills = stagePiSkillsClosure(sourceRoot, targetDir);
      const stagedAgentResources = stageAgentResources(sourceRoot, opts.agentDir, agentResPlan);
      const sourceWebDir = path.join(path.dirname(sourceEntry), 'web');
      if (fs.existsSync(sourceWebDir)) {
        fs.cpSync(sourceWebDir, path.join(targetDir, 'web'), { recursive: true });
      }
      fs.writeFileSync(path.join(targetDir, 'package.json'), loaderPackageJson(extVersion, { withSkills: stagedSkills.staged }), 'utf8');
      fs.writeFileSync(path.join(targetDir, 'index.js'), loaderEntrySource(sourceEntry, runtimeConfig), 'utf8');
      fs.writeFileSync(
        path.join(targetDir, MARKER_FILE),
        `${JSON.stringify({
          managedBy: 'deepstack-pi-installer',
          installMode: opts.mode,
          version: extVersion,
          coreVersion,
          deepstackRoot: sourceRoot,
          sourceEntry,
          entrySha256,
          skillsCount: stagedSkills.skillsCount,
          skillsStaged: stagedSkills.staged,
          agentResources: { skills: agentResPlan.skills, files: agentResPlan.files, skillDigests: stagedAgentResources.skillDigests },
          ...(fullManifest ? { manifestSha256: fullManifest.manifestSha256, artifactCount: fullManifest.fileCount, buildManifestPath: manifestOutPath } : {}),
          gitStatus: gitInfo.status,
          gitReason: gitInfo.reason,
          gitHead: gitInfo.head,
          gitBranch: gitInfo.branch,
          installedAt: new Date().toISOString(),
        }, null, 2)}\n`,
        'utf8',
      );
    }

    emitJson({
      ok: true,
      action: 'install',
      installMode: opts.mode,
      dryRun: opts.dryRun,
      agentDir: opts.agentDir,
      targetDir,
      version: extVersion,
      coreVersion,
      deepstackRoot: sourceRoot,
      gitStatus: gitInfo.status,
      gitReason: gitInfo.reason,
      ...(fullManifest ? { manifestSha256: fullManifest.manifestSha256, artifactCount: fullManifest.fileCount } : {}),
    }, opts.compact);
    return;
  }

  // action === 'uninstall' (R12-05 / R12-07: safe rollback vs explicit --force-remove; never delete locks)
  const uninstallMode = opts.forceRemove ? 'force-remove' : 'safe-rollback';
  const bridgeRoot = fs.existsSync(path.join(marker?.deepstackRoot || '', 'scripts', 'writer-lease.mjs'))
    ? marker.deepstackRoot
    : defaultRoot;

  if (!opts.forceRemove && !opts.repo) {
    emitJson({
      ok: false,
      action: 'uninstall',
      uninstallMode,
      dryRun: opts.dryRun,
      removed: false,
      targetDir,
      safeToUninstall: false,
      blockers: ['repo-not-checked'],
      locksUntouched: true,
      warning: 'Safe rollback requires --repo <git-repo> so lease/task state can be verified; pass --force-remove for manual package removal (never deletes locks).',
    }, opts.compact);
    process.exit(1);
  }

  let readiness = null;
  if (opts.repo) {
    const bridge = createAsyncBridge({ deepstackRoot: bridgeRoot });
    readiness = await inspectRollbackReadinessAsync({
      repo: opts.repo,
      bridge,
      executionStopped: true,
    });
  }

  if (exists && !marker && !opts.force) {
    console.error(`uninstall: refusing to remove unmanaged directory ${targetDir} without --force`);
    process.exit(1);
  }

  if (!opts.forceRemove && !readiness.safeToUninstall) {
    emitJson({
      ok: false,
      action: 'uninstall',
      uninstallMode,
      dryRun: opts.dryRun,
      removed: false,
      targetDir,
      ...readiness,
      warning: `Safe rollback blocked (${readiness.blockers.join(', ')}); extension and residual locks left untouched.`,
    }, opts.compact);
    process.exit(1);
  }

  let agentResourcesCleaned = { removedSkills: [], removedFiles: [] };
  if (exists && !opts.dryRun) {
    agentResourcesCleaned = cleanupAgentResources(marker, opts.agentDir);
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  const safeToUninstall = readiness ? readiness.safeToUninstall : false;
  emitJson({
    ok: true,
    action: 'uninstall',
    uninstallMode,
    dryRun: opts.dryRun,
    removed: exists,
    targetDir,
    safeToUninstall,
    blockers: readiness ? readiness.blockers : ['repo-not-checked'],
    writerStatus: readiness ? readiness.writerStatus : null,
    pendingTaskLocks: readiness ? readiness.pendingTaskLocks : [],
    pendingTasks: readiness ? readiness.pendingTasks : [],
    agentResourcesCleaned,
    locksUntouched: true,
    warning: opts.forceRemove && !safeToUninstall
      ? 'Forced package removal completed with unresolved/active repo state; residual protocol locks were NOT deleted.'
      : null,
  }, opts.compact);
}

await run();
