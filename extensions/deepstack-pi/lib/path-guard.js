/**
 * Async cooperative path and user_bash guard for DeepStack's Pi Extension.
 *
 * Design invariants (R12-03, R12-04):
 * - Zero fs.*Sync, zero spawnSync, zero execSync, zero network calls, zero module mutable state.
 * - Reuses lib/hook-runner.mjs pure matching & default rules instead of duplicating rule tables.
 * - Does NOT implement an ad-hoc generic shell parser: bash/powershell/custom tool side effects
 *   are honestly reported as `unknown-shell-side-effects` / `unknown-tool-side-effects`.
 * - TOCTOU races between guard check and OS write still require Layer 4 OS/UID/clone isolation.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_PROTECTED_PATHS,
  extractCandidatePaths,
  matchesProtectedRule,
} from '../../../lib/hook-runner.mjs';

const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const USER_BASH_POLICIES = new Set(['observe', 'block', 'readonly-block']);

export function isMatchableRule(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const clean = rule.trim().replaceAll('\\', '/');
  if (clean === '.' || clean === '..') return false;
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return false;
  if (/[*?[\]{}]/.test(clean)) return false;
  return !clean.split('/').includes('..');
}

async function canonicalPathAsync(targetPath) {
  const resolved = path.resolve(targetPath);
  if (typeof fsp.realpath?.native === 'function') {
    return fsp.realpath.native(resolved);
  }
  return fsp.realpath(resolved);
}

async function safeCanonicalAsync(targetPath) {
  try {
    return await canonicalPathAsync(targetPath);
  } catch {
    return path.resolve(targetPath);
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
  const resolvedViaParent = path.join(parentReal, path.basename(rawTarget));
  candidates.add(normalizeRelFromBase(realBase, resolvedViaParent));

  const targetReal = await resolveRealFollowingSymlinksAsync(rawTarget);
  candidates.add(normalizeRelFromBase(realBase, targetReal));

  // Unconditionally follow symlinks on both collapsed `targetReal` and `absTarget`,
  // because when `effectiveCwd` is already canonical, `targetReal === absTarget` for
  // `nonexistent/../alias/protected` where `alias` is a symlink after the nonexistent `..`.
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

async function verifyCommittedConfigAsync(repoRoot, runGitAsync) {
  if (typeof runGitAsync !== 'function') return null;
  const rel = 'deepstack.config.json';
  const file = path.join(repoRoot, rel);

  const attr = await runGitAsync(['-C', repoRoot, 'check-attr', '--all', '--', rel], { cwd: repoRoot });
  if (!attr.ok || attr.exitCode !== 0) return 'config-path-uses-git-filter';
  if (attr.stdout.split('\n').some((line) => /:\s*filter:\s*(?!unspecified\b)\S+/.test(line.trim()))) {
    return 'config-path-uses-git-filter';
  }

  const committed = await runGitAsync(['-C', repoRoot, 'rev-parse', `HEAD:${rel}`], { cwd: repoRoot });
  if (!committed.ok || committed.exitCode !== 0 || !/^[0-9a-f]{40,64}$/i.test(committed.stdout.trim())) {
    return 'config-not-committed';
  }

  const worktree = await runGitAsync(['-C', repoRoot, 'hash-object', `--path=${rel}`, '--', file], { cwd: repoRoot });
  if (!worktree.ok || worktree.exitCode !== 0) return 'config-unreadable';
  return worktree.stdout.trim() === committed.stdout.trim() ? null : 'config-differs-from-head';
}

export async function loadProtectedPathsConfigAsync({
  repoRoot = null,
  cliPaths = [],
  envValue = '',
  userBashEnv = '',
  isGitRepo = false,
  runGitAsync = null,
} = {}) {
  const collected = [];
  const seen = new Set();
  let configError = null;
  let explicitConfigured = Boolean(cliPaths.length > 0 || String(envValue || '').trim());
  let userBashPolicy = 'observe';

  const add = (item) => {
    const value = typeof item === 'string' ? item.trim() : '';
    if (!value) return;
    if (!isMatchableRule(value)) {
      configError = { path: '<protected-paths>', message: `unmatchable protected path rule: ${value}` };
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
      configError = { path: '<env>', message: `invalid DEEPSTACK_USER_BASH_POLICY: ${candidatePolicy}` };
    } else {
      userBashPolicy = candidatePolicy;
      if (candidatePolicy !== 'observe') explicitConfigured = true;
    }
  }

  if (repoRoot) {
    const configPath = path.join(repoRoot, 'deepstack.config.json');
    let stat = null;
    try {
      stat = await fsp.lstat(configPath);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        configError = { path: configPath, message: error.message };
      }
    }

    if (stat) {
      if (stat.isSymbolicLink()) {
        configError = { path: configPath, message: 'config-path-is-symlink' };
      } else {
        try {
          const raw = await fsp.readFile(configPath, 'utf8');
          const config = JSON.parse(raw);
          if (!config || typeof config !== 'object' || Array.isArray(config)) {
            configError = { path: configPath, message: 'deepstack.config.json must be a JSON object' };
          } else if (
            config.hooks !== undefined &&
            (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))
          ) {
            configError = { path: configPath, message: 'hooks must be an object' };
          } else {
            const rules = config.hooks?.protectedPaths;
            if (
              rules !== undefined &&
              (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string' || !rule.trim()))
            ) {
              configError = {
                path: configPath,
                message: 'hooks.protectedPaths must be an array of non-empty strings',
              };
            } else if (Array.isArray(rules)) {
              for (const rule of rules) add(rule);
              if (rules.length > 0) explicitConfigured = true;
            }
            const cfgPolicy = config.hooks?.userBashPolicy;
            if (!configError && cfgPolicy !== undefined) {
              if (typeof cfgPolicy !== 'string' || !USER_BASH_POLICIES.has(cfgPolicy)) {
                configError = {
                  path: configPath,
                  message: 'hooks.userBashPolicy must be observe|block|readonly-block',
                };
              } else if (!userBashEnv) {
                userBashPolicy = cfgPolicy;
                if (cfgPolicy !== 'observe') explicitConfigured = true;
              }
            }
          }
        } catch (error) {
          configError = { path: configPath, message: error.message };
        }

        if (!configError && isGitRepo) {
          const binding = await verifyCommittedConfigAsync(repoRoot, runGitAsync);
          if (binding) configError = { path: configPath, message: binding };
        }
      }
    }
  }

  return {
    protectedPaths: collected,
    userBashPolicy,
    explicitConfigured,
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
 * Resolve cross-repo / nested-repo policy when a write targets another repository
 * or a nested submodule/subrepo inside the session repo.
 */
async function checkTargetRepoProtectionAsync({
  resolvedTarget,
  sessionRepoRoot,
  runGitAsync,
  cliPaths,
  envValue,
}) {
  if (typeof runGitAsync !== 'function') return null;
  const searchStart = await nearestExistingDirAsync(path.dirname(resolvedTarget));
  const gitRes = await runGitAsync(['-C', searchStart, 'rev-parse', '--show-toplevel'], { cwd: searchStart });
  if (!gitRes.ok || gitRes.exitCode !== 0 || !gitRes.stdout.trim()) return null;

  const targetRoot = await safeCanonicalAsync(gitRes.stdout.trim());
  const sessionRootCanonical = sessionRepoRoot ? await safeCanonicalAsync(sessionRepoRoot) : null;
  if (sessionRootCanonical && targetRoot === sessionRootCanonical) return null;

  const targetCfg = await loadProtectedPathsConfigAsync({
    repoRoot: targetRoot,
    cliPaths,
    envValue,
    isGitRepo: true,
    runGitAsync,
  });
  if (targetCfg.configError) {
    return {
      allow: false,
      block: true,
      code: 'invalid-target-repo-config',
      reason: `[DeepStack] Blocked write: target repository ${targetRoot} has invalid or uncommitted config (${targetCfg.configError.message}).`,
      targetRoot,
    };
  }
  const relInTarget = normalizeRelFromBase(targetRoot, resolvedTarget);
  const hit = matchProtectedCandidates([relInTarget], targetCfg.protectedPaths);
  if (hit.matched) {
    return {
      allow: false,
      block: true,
      code: 'protected-path',
      reason: `[DeepStack] Blocked write to protected path in target repo (${hit.relPath}, rule: ${hit.rule}).`,
      path: hit.relPath,
      matchedRule: hit.rule,
      targetRoot,
    };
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
  config = null,
  cliPaths = [],
  envValue = '',
  readonlyLock = false,
  runGitAsync = null,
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
    return {
      allow: true,
      block: false,
      coverage: 'unknown-tool-side-effects',
    };
  }

  const effectiveCwd = cwd || repoRoot;
  if (!effectiveCwd) {
    return {
      allow: false,
      block: true,
      coverage: 'guarded-write-tool',
      code: 'workspace-unavailable',
      reason: '[DeepStack] Blocked write: no active workspace cwd is bound.',
    };
  }

  // Verify workspace still exists on disk (catches deleted workspace counterexample).
  let cwdStat;
  try {
    cwdStat = await fsp.stat(effectiveCwd);
  } catch {
    cwdStat = null;
  }
  if (!cwdStat || !cwdStat.isDirectory()) {
    return {
      allow: false,
      block: true,
      coverage: 'guarded-write-tool',
      code: 'workspace-unavailable',
      reason: '[DeepStack] Blocked write: active workspace directory is missing or inaccessible.',
    };
  }

  // Reload live repo/workspace config on write calls so uncommitted deepstack.config.json
  // mutations, non-git workspace configs, or recreated workspaces fail closed immediately.
  const configRoot = repoRoot || effectiveCwd;
  const activeConfig = configRoot
    ? await loadProtectedPathsConfigAsync({
      repoRoot: configRoot,
      cliPaths,
      envValue,
      isGitRepo,
      runGitAsync,
    })
    : (config || await loadProtectedPathsConfigAsync({ cliPaths, envValue }));

  if (activeConfig.configError) {
    return {
      allow: false,
      block: true,
      coverage: 'guarded-write-tool',
      code: 'invalid-hook-config',
      reason: `[DeepStack] Blocked write: ${activeConfig.configError.message}. Fix or commit deepstack.config.json first.`,
      error: activeConfig.configError.message,
    };
  }

  if (readonlyLock) {
    return {
      allow: false,
      block: true,
      coverage: 'guarded-write-tool',
      code: 'readonly-lock-enabled',
      reason: '[DeepStack] Blocked write: DEEPSTACK_READONLY_LOCK is active.',
    };
  }

  const candidates = extractCandidatePaths(input);
  if (candidates.length === 0) {
    return {
      allow: false,
      block: true,
      coverage: 'guarded-write-tool',
      code: 'missing-target-path',
      reason: '[DeepStack] Blocked write: tool invocation omitted target file path while protectedPaths guard is active.',
    };
  }

  const baseDir = repoRoot || effectiveCwd;
  for (const candidate of candidates) {
    let resolved;
    try {
      resolved = await resolvePathCandidatesAsync(baseDir, effectiveCwd, candidate);
    } catch (error) {
      return {
        allow: false,
        block: true,
        coverage: 'guarded-write-tool',
        code: 'path-resolution-error',
        path: candidate,
        reason: `[DeepStack] Blocked write: cannot resolve target path (${error.message}).`,
        error: error.message,
      };
    }

    const sessionHit = matchProtectedCandidates(resolved.candidates, activeConfig.protectedPaths);
    if (sessionHit.matched) {
      return {
        allow: false,
        block: true,
        coverage: 'guarded-write-tool',
        code: 'protected-path',
        path: sessionHit.relPath,
        matchedRule: sessionHit.rule,
        outsideRepo: resolved.outsideRepo,
        reason: `[DeepStack] Blocked write to protected path "${sessionHit.relPath}" (rule: ${sessionHit.rule}).`,
      };
    }

    const targetRepoResult = await checkTargetRepoProtectionAsync({
      resolvedTarget: resolved.resolvedTarget,
      sessionRepoRoot: repoRoot,
      runGitAsync,
      cliPaths,
      envValue,
    });
    if (targetRepoResult) {
      return {
        ...targetRepoResult,
        coverage: 'guarded-write-tool',
      };
    }
  }

  return {
    allow: true,
    block: false,
    coverage: 'guarded-write-tool',
  };
}

export function evaluateUserBashPolicy({
  command = '',
  excludeFromContext = false,
  policy = 'observe',
  readonlyLock = false,
} = {}) {
  const effectivePolicy = USER_BASH_POLICIES.has(policy) ? policy : 'observe';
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
