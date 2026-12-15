/**
 * Async cooperative path and user_bash guard for DeepStack's Pi Extension.
 *
 * Design invariants (R12-03, R12-04, R12-08, R12-10):
 * - Kept distinct from sync `lib/hook-runner.mjs` so Pi-Web's shared event loop is never blocked
 *   by `fs.*Sync` or `spawnSync`, while reusing `lib/hook-runner.mjs` pure matching & rules.
 * - Does NOT implement an ad-hoc generic shell parser: bash/powershell/custom tool side effects
 *   are honestly reported as `unknown-shell-side-effects` / `unknown-tool-side-effects`.
 * - TOCTOU races between guard check and OS write still require Layer 4 OS/UID/clone isolation.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
let hookRunnerMod = null;
try {
  hookRunnerMod = await import(new URL('../../../lib/hook-runner.mjs', import.meta.url).href);
} catch {
  hookRunnerMod = null;
}
const DEFAULT_PROTECTED_PATHS = hookRunnerMod?.DEFAULT_PROTECTED_PATHS || ['.git/**', '.deepstack/**', '.env*'];
const extractCandidatePaths = hookRunnerMod?.extractCandidatePaths || (() => []);
const matchesProtectedRule = hookRunnerMod?.matchesProtectedRule || (() => false);

const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const USER_BASH_POLICIES = new Set(['observe', 'block', 'readonly-block']);

function blockWrite(code, reason, extra = {}) {
  return {
    allow: false,
    block: true,
    coverage: 'guarded-write-tool',
    code,
    reason,
    ...extra,
  };
}

export function isMatchableRule(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const clean = rule.trim().replaceAll('\\', '/');
  if (clean === '.' || clean === '..') return false;
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return false;
  if (/[*?[\]{}]/.test(clean)) return false;
  return !clean.split('/').includes('..');
}

async function safeCanonicalAsync(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return typeof fsp.realpath?.native === 'function'
      ? await fsp.realpath.native(resolved)
      : await fsp.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolve symlinks segment-by-segment asynchronously without fs.*Sync.
 * Expands symlinks BEFORE resolving `..` and anchors non-existent paths at their
 * deepest existing canonical ancestor.
 */
export async function resolveRealFollowingSymlinksAsync(targetPath, maxHops = 40) {
  const original = path.isAbsolute(String(targetPath))
    ? String(targetPath)
    : path.resolve(process.cwd(), String(targetPath));
  const root = path.parse(original).root;
  let pending = original.slice(root.length).split(/[\\/]+/).filter((seg) => seg && seg !== '.');
  let cur = root;
  let hops = maxHops;

  while (pending.length > 0) {
    const segment = pending.shift();
    if (segment === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, segment);
    let stat;
    try {
      stat = await fsp.lstat(next);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        const canonicalCur = await safeCanonicalAsync(cur);
        return path.join(canonicalCur, segment, ...pending);
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      if (hops <= 0) {
        throw new Error(`symlink-loop-detected: ${next}`);
      }
      hops -= 1;
      const linkTarget = await fsp.readlink(next);
      const linkAbs = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.join(path.dirname(next), linkTarget);
      const linkRoot = path.parse(linkAbs).root;
      pending = [
        ...linkAbs.slice(linkRoot.length).split(/[\\/]+/).filter((part) => part && part !== '.'),
        ...pending,
      ];
      cur = linkRoot;
      continue;
    }

    cur = next;
  }

  return safeCanonicalAsync(cur);
}

function normalizeRelFromBase(baseDir, absTarget) {
  return path.relative(baseDir, absTarget).replaceAll('\\', '/').replace(/^\.\//, '');
}

function isInsideOrEqual(baseDir, absTarget) {
  const rel = path.relative(baseDir, absTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function nearestExistingDirAsync(target) {
  let cur = path.resolve(target);
  for (let hops = 0; hops < 64; hops += 1) {
    try {
      const st = await fsp.lstat(cur);
      if (st.isDirectory()) return cur;
    } catch {
      // walk up
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

export async function resolvePathCandidatesAsync(baseDir, effectiveCwd, targetPath) {
  const realBase = await resolveRealFollowingSymlinksAsync(baseDir);
  const realCwd = await resolveRealFollowingSymlinksAsync(effectiveCwd);
  const absLexicalBase = path.resolve(baseDir);
  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(effectiveCwd, targetPath);
  const rawTarget = path.isAbsolute(targetPath)
    ? String(targetPath)
    : `${realCwd}${path.sep}${String(targetPath)}`;

  const candidates = new Set();
  if (path.isAbsolute(targetPath)) {
    candidates.add(normalizeRelFromBase(absLexicalBase, absTarget));
    candidates.add(normalizeRelFromBase(realBase, absTarget));
  } else {
    candidates.add(normalizeRelFromBase(realBase, path.resolve(realCwd, targetPath)));
  }

  const parentReal = await resolveRealFollowingSymlinksAsync(path.dirname(rawTarget));
  candidates.add(normalizeRelFromBase(realBase, path.join(parentReal, path.basename(rawTarget))));

  const targetReal = await resolveRealFollowingSymlinksAsync(rawTarget);
  candidates.add(normalizeRelFromBase(realBase, targetReal));

  // Unconditionally follow symlinks on collapsed targetReal/absTarget (`nonexistent/../alias/protected`).
  const collapsedReal = await resolveRealFollowingSymlinksAsync(targetReal);
  candidates.add(normalizeRelFromBase(realBase, collapsedReal));

  let finalTarget = collapsedReal;
  if (absTarget !== targetReal) {
    const absCollapsedReal = await resolveRealFollowingSymlinksAsync(absTarget);
    candidates.add(normalizeRelFromBase(realBase, absCollapsedReal));
    if (finalTarget === targetReal && absCollapsedReal !== absTarget) {
      finalTarget = absCollapsedReal;
    }
  }

  return {
    realBase,
    realCwd,
    resolvedTarget: finalTarget,
    outsideRepo: !isInsideOrEqual(realBase, finalTarget),
    candidates: [...candidates].filter(Boolean),
  };
}

async function inspectCommittedConfigHeadAsync(repoRoot, runGitAsync, gitOpts = {}) {
  if (typeof runGitAsync !== 'function') {
    return { state: 'git-unconfirmable', errorKind: 'git-runner-missing' };
  }
  const res = await runGitAsync(['-C', repoRoot, 'ls-tree', 'HEAD', '--', 'deepstack.config.json'], {
    cwd: repoRoot,
    ...gitOpts,
  });
  if (res.ok) {
    const line = res.stdout.trim();
    if (!line) return { state: 'absent-in-head', blobSha: null };
    const [mode, _type, blobSha] = line.split(/\s+/);
    return {
      state: mode === '120000' ? 'committed-symlink' : 'present-in-head',
      blobSha: blobSha || null,
    };
  }
  if (/not a valid object name head/i.test(res.stderr || '')) {
    const wt = await runGitAsync(['-C', repoRoot, 'rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      ...gitOpts,
    });
    if (wt.ok && wt.stdout.trim() === 'true') {
      return { state: 'unborn-head', blobSha: null };
    }
    return { state: 'git-unconfirmable', errorKind: wt.gitErrorKind || 'git-query-failed' };
  }
  return { state: 'git-unconfirmable', errorKind: res.gitErrorKind || res.reason || 'git-query-failed' };
}

async function verifyCommittedConfigAsync(repoRoot, runGitAsync, gitOpts = {}) {
  if (typeof runGitAsync !== 'function') return 'git-unconfirmable';
  const rel = 'deepstack.config.json';
  const file = path.join(repoRoot, rel);

  const attr = await runGitAsync(['-C', repoRoot, 'check-attr', '--all', '--', rel], {
    cwd: repoRoot,
    ...gitOpts,
  });
  if (!attr.ok || attr.exitCode !== 0) return 'git-unconfirmable';
  if (attr.stdout.split('\n').some((line) => /:\s*filter:\s*(?!unspecified\b)\S+/.test(line.trim()))) {
    return 'config-path-uses-git-filter';
  }

  const committed = await runGitAsync(['-C', repoRoot, 'rev-parse', `HEAD:${rel}`], {
    cwd: repoRoot,
    ...gitOpts,
  });
  if (!committed.ok || committed.exitCode !== 0) {
    if (/not a valid object name|unknown revision|does not exist|not on any branch|path .* does not exist/i.test(committed.stderr || '')) {
      return 'config-not-committed';
    }
    return 'git-unconfirmable';
  }
  if (!/^[0-9a-f]{40,64}$/i.test(committed.stdout.trim())) {
    return 'config-not-committed';
  }

  const worktree = await runGitAsync(['-C', repoRoot, 'hash-object', `--path=${rel}`, '--', file], {
    cwd: repoRoot,
    ...gitOpts,
  });
  if (!worktree.ok || worktree.exitCode !== 0) {
    if (['git-not-found', 'git-timeout', 'git-aborted', 'bridge-draining', 'git-termination-unverified'].includes(worktree.gitErrorKind)) {
      return 'git-unconfirmable';
    }
    return 'config-unreadable';
  }
  return worktree.stdout.trim() === committed.stdout.trim() ? null : 'config-differs-from-head';
}

function parseProjectConfigText(raw, configPath, add, userBashEnv) {
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    return { configError: { path: configPath, code: 'invalid-json', message: error.message } };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { configError: { path: configPath, code: 'invalid-config-shape', message: 'deepstack.config.json must be a JSON object' } };
  }
  if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))) {
    return { configError: { path: configPath, code: 'invalid-config-shape', message: 'hooks must be an object' } };
  }

  const rules = config.hooks?.protectedPaths;
  let explicitConfigured = false;
  if (rules !== undefined) {
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string' || !rule.trim())) {
      return {
        configError: { path: configPath, code: 'invalid-protected-paths', message: 'hooks.protectedPaths must be an array of non-empty strings' },
      };
    }
    for (const rule of rules) add(rule);
    if (rules.length > 0) explicitConfigured = true;
  }

  let userBashPolicy = null;
  const cfgPolicy = config.hooks?.userBashPolicy;
  if (cfgPolicy !== undefined) {
    if (typeof cfgPolicy !== 'string' || !USER_BASH_POLICIES.has(cfgPolicy)) {
      return {
        configError: { path: configPath, code: 'invalid-user-bash-policy', message: 'hooks.userBashPolicy must be observe|block|readonly-block' },
      };
    }
    if (!userBashEnv) {
      userBashPolicy = cfgPolicy;
      if (cfgPolicy !== 'observe') explicitConfigured = true;
    }
  }
  return { configError: null, explicitConfigured, userBashPolicy };
}

export async function loadProtectedPathsConfigAsync({
  repoRoot = null,
  cliPaths = [],
  envValue = '',
  userBashEnv = '',
  isGitRepo = false,
  gitStatus = undefined,
  gitErrorKind = null,
  runGitAsync = null,
  gitOpts = {},
} = {}) {
  const collected = [];
  const seen = new Set();
  let configError = null;
  let configState = 'none';
  let explicitConfigured = Boolean(cliPaths.length > 0 || String(envValue || '').trim());
  let userBashPolicy = 'observe';

  const add = (item) => {
    const value = typeof item === 'string' ? item.trim() : '';
    if (!value) return;
    if (!isMatchableRule(value)) {
      configError = { path: '<protected-paths>', code: 'unmatchable-rule', message: `unmatchable protected path rule: ${value}` };
      return;
    }
    if (!seen.has(value)) {
      seen.add(value);
      collected.push(value);
    }
  };

  for (const item of DEFAULT_PROTECTED_PATHS) add(item);
  for (const item of cliPaths) add(item);
  if (envValue) {
    for (const part of String(envValue).split(',')) add(part);
  }
  if (userBashEnv && String(userBashEnv).trim()) {
    const candidatePolicy = String(userBashEnv).trim();
    if (!USER_BASH_POLICIES.has(candidatePolicy)) {
      configError = { path: '<env>', code: 'invalid-user-bash-env', message: `invalid DEEPSTACK_USER_BASH_POLICY: ${candidatePolicy}` };
    } else {
      userBashPolicy = candidatePolicy;
      if (candidatePolicy !== 'observe') explicitConfigured = true;
    }
  }

  if (gitStatus === 'UNKNOWN' || isGitRepo === null) {
    configState = 'git-unconfirmable';
    configError = {
      path: repoRoot || '<workspace>',
      code: 'git-status-unknown',
      message: `git-status-unknown: ${gitErrorKind || 'unconfirmable'}`,
    };
    return { protectedPaths: collected, userBashPolicy, explicitConfigured, configState, configError };
  }

  if (repoRoot) {
    const configPath = path.join(repoRoot, 'deepstack.config.json');
    let stat = null;
    try {
      stat = await fsp.lstat(configPath);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        configState = 'fs-unreadable';
        configError = { path: configPath, code: 'config-unreadable', message: error.message };
      }
    }

    if (!stat && !configError && isGitRepo) {
      const headState = await inspectCommittedConfigHeadAsync(repoRoot, runGitAsync, gitOpts);
      if (headState.state === 'present-in-head' || headState.state === 'committed-symlink') {
        configState = 'committed-missing-in-worktree';
        configError = {
          path: configPath,
          code: 'committed-config-missing',
          message: 'committed deepstack.config.json is missing from worktree',
        };
      } else if (headState.state === 'git-unconfirmable') {
        configState = 'git-unconfirmable';
        configError = {
          path: configPath,
          code: 'git-query-failed',
          message: `git-unconfirmable: ${headState.errorKind}`,
        };
      }
    } else if (stat) {
      if (stat.isSymbolicLink()) {
        configState = 'inconsistent';
        configError = { path: configPath, code: 'config-path-is-symlink', message: 'config-path-is-symlink' };
      } else if (!stat.isFile()) {
        configState = 'inconsistent';
        configError = { path: configPath, code: 'config-not-regular-file', message: 'config-not-regular-file' };
      } else {
        try {
          const raw = await fsp.readFile(configPath, 'utf8');
          const parsed = parseProjectConfigText(raw, configPath, add, userBashEnv);
          if (parsed.configError) {
            configState = 'inconsistent';
            configError = parsed.configError;
          } else {
            if (parsed.explicitConfigured) explicitConfigured = true;
            if (parsed.userBashPolicy) userBashPolicy = parsed.userBashPolicy;
            configState = 'ok';
          }
        } catch (error) {
          configState = 'fs-unreadable';
          configError = { path: configPath, code: 'config-unreadable', message: error.message };
        }

        if (!configError && isGitRepo) {
          const binding = await verifyCommittedConfigAsync(repoRoot, runGitAsync, gitOpts);
          if (binding) {
            configState = binding === 'git-unconfirmable'
              ? 'git-unconfirmable'
              : binding === 'config-unreadable'
                ? 'fs-unreadable'
                : 'inconsistent';
            configError = { path: configPath, code: binding, message: binding };
          }
        }
      }
    }
  }

  return {
    protectedPaths: collected,
    userBashPolicy,
    explicitConfigured,
    configState,
    configError,
  };
}

function normalizeToolName(toolName) {
  return String(toolName || '').trim().toLowerCase();
}

function matchProtectedCandidates(candidates, rules) {
  for (const relPath of candidates) {
    for (const rule of rules) {
      if (matchesProtectedRule(relPath, rule)) {
        return { matched: true, relPath, rule };
      }
    }
  }
  return { matched: false };
}

/**
 * Resolve cross-repo / nested-repo policy when a write targets another repository.
 * Fails closed if git discovery fails for any reason other than genuinely not being a git repo.
 */
async function hasCorruptGitEntryUpwardsAsync(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    try {
      await fsp.lstat(path.join(cur, '.git'));
      return true;
    } catch {
      // keep walking
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

async function checkTargetRepoProtectionAsync({
  resolvedTarget,
  sessionRepoRoot,
  runGitAsync,
  cliPaths,
  envValue,
  gitOpts = {},
}) {
  if (typeof runGitAsync !== 'function') return null;
  const searchStart = await nearestExistingDirAsync(path.dirname(resolvedTarget));
  const gitRes = await runGitAsync(['-C', searchStart, 'rev-parse', '--show-toplevel'], {
    cwd: searchStart,
    ...gitOpts,
  });
  if (!gitRes.ok) {
    if (gitRes.gitErrorKind === 'not-a-git-repo' && !(await hasCorruptGitEntryUpwardsAsync(searchStart))) {
      return null;
    }
    return blockWrite(
      'target-repo-git-unknown',
      `[DeepStack] Blocked write: cannot verify target repository git state (${gitRes.gitErrorKind || gitRes.reason || 'git-query-failed'}).`,
      { gitErrorKind: gitRes.gitErrorKind || gitRes.reason || 'git-query-failed' },
    );
  }
  if (!gitRes.stdout.trim()) {
    return blockWrite(
      'target-repo-git-unknown',
      '[DeepStack] Blocked write: git rev-parse returned empty target repository root.',
      { gitErrorKind: 'git-query-failed' },
    );
  }

  const targetRoot = await safeCanonicalAsync(gitRes.stdout.trim());
  const sessionRootCanonical = sessionRepoRoot ? await safeCanonicalAsync(sessionRepoRoot) : null;
  if (sessionRootCanonical && targetRoot === sessionRootCanonical) return null;

  const targetCfg = await loadProtectedPathsConfigAsync({
    repoRoot: targetRoot,
    cliPaths,
    envValue,
    isGitRepo: true,
    gitStatus: 'GIT_REPO',
    runGitAsync,
    gitOpts,
  });
  if (targetCfg.configError) {
    return blockWrite(
      'invalid-target-repo-config',
      `[DeepStack] Blocked write: target repository ${targetRoot} has invalid, missing, or unconfirmable config (${targetCfg.configError.message}).`,
      { targetRoot, configState: targetCfg.configState },
    );
  }
  const relInTarget = normalizeRelFromBase(targetRoot, resolvedTarget);
  const hit = matchProtectedCandidates([relInTarget], targetCfg.protectedPaths);
  if (hit.matched) {
    return blockWrite(
      'protected-path',
      `[DeepStack] Blocked write to protected path in target repo (${hit.relPath}, rule: ${hit.rule}).`,
      { path: hit.relPath, matchedRule: hit.rule, targetRoot },
    );
  }
  return null;
}

/**
 * Evaluate a `tool_call` event against cooperative protected-path policy.
 * Never returns `managed` guarantees; reports honest coverage semantics.
 */
export async function evaluateToolCallGuardAsync({
  toolName,
  input,
  cwd,
  repoRoot = null,
  isGitRepo = false,
  gitStatus = undefined,
  gitErrorKind = null,
  cliPaths = [],
  envValue = '',
  readonlyLock = false,
  runGitAsync = null,
  resolveGitContextAsync = null,
  gitOpts = {},
} = {}) {
  const normalized = normalizeToolName(toolName);

  if (READ_TOOLS.has(normalized)) {
    return { allow: true, block: false, coverage: 'observed-read-tool' };
  }
  if (SHELL_TOOLS.has(normalized)) {
    return {
      allow: true,
      block: false,
      coverage: 'unknown-shell-side-effects',
      warning: 'Shell tool side effects (redirections/subprocesses) are not enforced by Extension hooks; OS isolation required for untrusted writes.',
    };
  }
  if (!WRITE_TOOLS.has(normalized)) {
    return { allow: true, block: false, coverage: 'unknown-tool-side-effects' };
  }

  const effectiveCwd = cwd || repoRoot;
  if (!effectiveCwd) {
    return blockWrite('workspace-unavailable', '[DeepStack] Blocked write: no active workspace cwd is bound.');
  }

  let cwdStat = null;
  try {
    cwdStat = await fsp.stat(effectiveCwd);
  } catch {
    cwdStat = null;
  }
  if (!cwdStat || !cwdStat.isDirectory()) {
    return blockWrite('workspace-unavailable', '[DeepStack] Blocked write: active workspace directory is missing or inaccessible.');
  }

  let liveRepoRoot = repoRoot;
  let liveIsGitRepo = isGitRepo;
  let liveGitStatus = gitStatus;
  let liveGitErrorKind = gitErrorKind;

  if (typeof resolveGitContextAsync === 'function' && liveGitStatus === undefined) {
    const liveGit = await resolveGitContextAsync(effectiveCwd, gitOpts);
    liveRepoRoot = liveGit.repoRoot;
    liveIsGitRepo = liveGit.isGitRepo;
    liveGitStatus = liveGit.gitStatus;
    liveGitErrorKind = liveGit.gitErrorKind;
  }

  if (liveGitStatus === 'UNKNOWN' || liveIsGitRepo === null) {
    return blockWrite(
      'git-status-unknown',
      `[DeepStack] Blocked write: repository git status is unconfirmable (${liveGitErrorKind || 'git-query-failed'}).`,
      { gitErrorKind: liveGitErrorKind || 'git-query-failed' },
    );
  }

  const configRoot = liveRepoRoot || effectiveCwd;
  const activeConfig = await loadProtectedPathsConfigAsync({
    repoRoot: configRoot,
    cliPaths,
    envValue,
    isGitRepo: Boolean(liveIsGitRepo),
    gitStatus: liveGitStatus,
    gitErrorKind: liveGitErrorKind,
    runGitAsync,
    gitOpts,
  });

  if (activeConfig.configError) {
    return blockWrite(
      'invalid-hook-config',
      `[DeepStack] Blocked write: ${activeConfig.configError.message}. Fix or commit deepstack.config.json first.`,
      { error: activeConfig.configError.message, configCode: activeConfig.configError.code || null, configState: activeConfig.configState },
    );
  }

  if (readonlyLock) {
    return blockWrite('readonly-lock-enabled', '[DeepStack] Blocked write: DEEPSTACK_READONLY_LOCK is active.');
  }

  const candidates = extractCandidatePaths(input);
  if (candidates.length === 0) {
    return blockWrite('missing-target-path', '[DeepStack] Blocked write: tool invocation omitted target file path while protectedPaths guard is active.');
  }

  const baseDir = liveRepoRoot || effectiveCwd;
  for (const candidate of candidates) {
    let resolved;
    try {
      resolved = await resolvePathCandidatesAsync(baseDir, effectiveCwd, candidate);
    } catch (error) {
      return blockWrite('path-resolution-error', `[DeepStack] Blocked write: cannot resolve target path (${error.message}).`, {
        path: candidate,
        error: error.message,
      });
    }

    const sessionHit = matchProtectedCandidates(resolved.candidates, activeConfig.protectedPaths);
    if (sessionHit.matched) {
      return blockWrite(
        'protected-path',
        `[DeepStack] Blocked write to protected path "${sessionHit.relPath}" (rule: ${sessionHit.rule}).`,
        { path: sessionHit.relPath, matchedRule: sessionHit.rule, outsideRepo: resolved.outsideRepo },
      );
    }

    const targetRepoResult = await checkTargetRepoProtectionAsync({
      resolvedTarget: resolved.resolvedTarget,
      sessionRepoRoot: liveRepoRoot,
      runGitAsync,
      cliPaths,
      envValue,
      gitOpts,
    });
    if (targetRepoResult) return targetRepoResult;
  }

  return { allow: true, block: false, coverage: 'guarded-write-tool' };
}

export function evaluateUserBashPolicy({
  command = '',
  excludeFromContext = false,
  policy = 'observe',
  readonlyLock = false,
  configError = null,
} = {}) {
  const effectivePolicy = USER_BASH_POLICIES.has(policy) ? policy : 'observe';
  if (configError) {
    return {
      block: true,
      coverage: 'blocked-user-bash-config-error',
      policy: effectivePolicy,
      excludeFromContext: Boolean(excludeFromContext),
      commandPreview: String(command).slice(0, 120),
      result: {
        output: `[DeepStack] user_bash blocked fail-closed: ${configError.message}.`,
        exitCode: 126,
        cancelled: false,
        truncated: false,
      },
    };
  }
  if (effectivePolicy === 'block' || (effectivePolicy === 'readonly-block' && readonlyLock)) {
    return {
      block: true,
      coverage: 'blocked-user-bash',
      policy: effectivePolicy,
      excludeFromContext: Boolean(excludeFromContext),
      commandPreview: String(command).slice(0, 120),
      result: {
        output: `[DeepStack] user_bash blocked by policy (${effectivePolicy}).`,
        exitCode: 126,
        cancelled: false,
        truncated: false,
      },
    };
  }
  return {
    block: false,
    coverage: 'observed-user-bash',
    policy: effectivePolicy,
    excludeFromContext: Boolean(excludeFromContext),
    commandPreview: String(command).slice(0, 120),
  };
}
