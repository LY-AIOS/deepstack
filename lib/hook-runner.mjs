import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath } from './path-utils.mjs';
import { pathUsesFilter } from './git-filters.mjs';
import { cleanGitEnv } from './git-env.mjs';

const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);

export function parseHookStdin(rawText) {
  const raw = String(rawText ?? '');
  if (!raw.trim()) {
    return { kind: 'empty', value: null, error: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'malformed', value: null, error: error.message };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid-shape', value: null, error: 'hook payload must be a JSON object' };
  }
  return { kind: 'ok', value: parsed, error: null };
}

function safeCanonical(targetPath) {
  try {
    return canonicalPath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function resolveRealFollowingSymlinks(targetPath, maxHops = 40) {
  // Expand symlinks while walking segments: a lexical `path.resolve` would collapse
  // `alias/../cases.json` to `cases.json` even though the OS resolves `alias` first.
  const original = path.isAbsolute(String(targetPath)) ? String(targetPath) : path.resolve(process.cwd(), String(targetPath));
  let root = path.parse(original).root;
  let pending = original.slice(root.length).split(/[\\/]+/).filter((segment) => segment && segment !== '.');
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
      stat = fs.lstatSync(next);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return path.join(safeCanonical(cur), segment, ...pending);
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      if (hops <= 0) {
        throw new Error(`symlink-loop-detected: ${next}`);
      }
      hops -= 1;
      const linkTarget = fs.readlinkSync(next);
      const linkAbs = path.isAbsolute(linkTarget) ? linkTarget : path.join(path.dirname(next), linkTarget);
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

  return safeCanonical(cur);
}

function normalizeRelFromBase(baseDir, absTarget) {
  return path.relative(baseDir, absTarget).replaceAll('\\', '/').replace(/^\.\//, '');
}

export function resolvePathCandidates(baseDir, effectiveCwd, targetPath) {
  const realBase = resolveRealFollowingSymlinks(baseDir);
  const realCwd = resolveRealFollowingSymlinks(effectiveCwd);
  const absLexicalBase = path.resolve(baseDir);
  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(effectiveCwd, targetPath);
  // Keep the raw form for the symlink walker: `path.resolve` collapses `..` lexically, which is
  // exactly the difference an attacker relies on (`alias/../cases.json`).
  // No path.join here: it normalizes `..` lexically, which is exactly what lets a relative
  // `alias/../protected` bypass escape the symlink-aware walker.
  const rawTarget = path.isAbsolute(targetPath) ? String(targetPath) : `${realCwd}${path.sep}${String(targetPath)}`;

  const candidates = new Set();
  if (path.isAbsolute(targetPath)) {
    candidates.add(normalizeRelFromBase(absLexicalBase, absTarget));
    candidates.add(normalizeRelFromBase(realBase, absTarget));
  } else {
    candidates.add(normalizeRelFromBase(realBase, path.resolve(realCwd, targetPath)));
  }

  const parentReal = resolveRealFollowingSymlinks(path.dirname(rawTarget));
  candidates.add(normalizeRelFromBase(realBase, path.join(parentReal, path.basename(rawTarget))));

  const targetReal = resolveRealFollowingSymlinks(rawTarget);
  candidates.add(normalizeRelFromBase(realBase, targetReal));

  return [...candidates].filter(Boolean);
}

export function matchesProtectedRule(
  relPath,
  rule,
  { caseInsensitive = process.platform === 'win32' || process.platform === 'darwin' } = {},
) {
  // Normalize to NFC so a decomposed (NFD) filesystem name still matches its rule.
  // Windows silently strips trailing dots/spaces from path segments; `.` and `..` are path syntax.
  const normalizeSegment = (segment) =>
    (process.platform === 'win32' && segment !== '.' && segment !== '..' ? segment.replace(/[. ]+$/, '') : segment);
  let cleanRel = String(relPath || '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .split('/')
    .map(normalizeSegment)
    .join('/');
  let cleanRule = String(rule || '')
    .trim()
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .split('/')
    .map(normalizeSegment)
    .join('/');
  if (!cleanRel || !cleanRule) return false;
  if (caseInsensitive) {
    cleanRel = cleanRel.toLowerCase();
    cleanRule = cleanRule.toLowerCase();
  }
  if (cleanRule.endsWith('/')) {
    const trimmed = cleanRule.slice(0, -1);
    return cleanRel === trimmed || cleanRel.startsWith(cleanRule);
  }
  return cleanRel === cleanRule || cleanRel.startsWith(`${cleanRule}/`);
}

// Protection that cannot be edited away by the guarded agent: the policy itself and the workflow
// definitions constitute acceptance, so they are always protected once any write tool is guarded.
export const DEFAULT_PROTECTED_PATHS = [
  'deepstack.config.json',
  'deepstack-quality-gate.json',
  '.github/workflows/',
  // Git internals and attribute files can install clean filters, i.e. arbitrary commands, and are
  // never legitimate Write-tool targets.
  '.git/',
  '.gitattributes',
];

function ruleIsMatchable(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const clean = rule.trim().replaceAll('\\', '/');
  if (clean === '.' || clean === '..') return false;
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return false;
  if (/[*?[\]{}]/.test(clean)) return false;
  return !clean.split('/').includes('..');
}

function committedConfigError(repoRoot) {
  const rel = 'deepstack.config.json';
  const file = path.join(repoRoot, rel);
  if (!fs.existsSync(file)) return null;
  // A filter attribute would execute a repository-controlled command inside `hash-object`.
  if (pathUsesFilter(repoRoot, rel)) return 'config-path-uses-git-filter';
  const run = (...args) => spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv() });
  const committed = run('rev-parse', `HEAD:${rel}`);
  if (committed.status !== 0 || !/^[0-9a-f]{40,64}$/.test(committed.stdout.trim())) return 'config-not-committed';
  const worktree = run('hash-object', `--path=${rel}`, '--', file);
  if (worktree.status !== 0) return 'config-unreadable';
  return worktree.stdout.trim() === committed.stdout.trim() ? null : 'config-differs-from-head';
}

export function loadProtectedPathsConfig({ repoRoot, cliPaths = [], envValue = '' } = {}) {
  const collected = [];
  const seen = new Set();
  let configError = null;
  const add = (item) => {
    const value = typeof item === 'string' ? item.trim() : '';
    if (!value) return;
    if (!ruleIsMatchable(value)) {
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
  if (repoRoot) {
    const configPath = path.join(repoRoot, 'deepstack.config.json');
    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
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
          }
        }
      } catch (error) {
        // Fail closed on malformed project config so broken JSON cannot silently disable protection.
        configError = { path: configPath, message: error.message };
      }
      // The policy must be the committed bytes: skip-worktree/assume-unchanged must not be able to
      // swap in a weaker protection list while `git status` stays clean.
      const binding = configError ? null : committedConfigError(repoRoot);
      if (binding) configError = { path: configPath, message: binding };
    }
  }
  return { protectedPaths: collected, configError };
}

export function extractCandidatePaths(toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return [];
  const candidates = [];
  for (const key of ['file_path', 'path', 'notebook_path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
      candidates.push(toolInput[key].trim());
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== 'object') continue;
      for (const key of ['file_path', 'path']) {
        if (typeof edit[key] === 'string' && edit[key].trim()) {
          candidates.push(edit[key].trim());
        }
      }
    }
  }
  return candidates;
}

export function evaluatePreToolUse({
  payload,
  payloadState = 'ok',
  repoRoot,
  cwd,
  protectedPaths = [],
  readonlyLock = false,
  configError = null,
} = {}) {
  if (payloadState !== 'ok' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      reason: payloadState === 'empty' ? 'missing-hook-payload' : 'invalid-hook-payload',
      nextAction: 'Provide a valid JSON object payload to PreToolUse hook.',
    };
  }

  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
  if (!toolName) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      reason: 'missing-tool-name',
      nextAction: 'PreToolUse payload requires tool_name.',
    };
  }

  if (!WRITE_TOOLS.has(toolName.toLowerCase())) {
    return { allow: true };
  }

  if (configError) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      tool: toolName,
      reason: 'invalid-hook-config',
      error: configError.message,
      nextAction: 'Fix invalid JSON or hooks.protectedPaths in deepstack.config.json before modifying files.',
    };
  }

  if (readonlyLock) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      tool: toolName,
      reason: 'readonly-lock-enabled',
      nextAction: 'Unset DEEPSTACK_READONLY_LOCK before modifying files.',
    };
  }

  if (!protectedPaths.length) {
    return { allow: true };
  }

  const effectiveCwd = cwd || repoRoot || process.cwd();
  const baseDir = repoRoot || effectiveCwd;
  const candidates = extractCandidatePaths(payload.tool_input);
  if (candidates.length === 0) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      tool: toolName,
      reason: 'missing-target-path',
      nextAction: 'Write tool invocation lacked a target path while protectedPaths is active.',
    };
  }

  for (const candidate of candidates) {
    let relCandidates;
    try {
      relCandidates = resolvePathCandidates(baseDir, effectiveCwd, candidate);
    } catch (error) {
      return {
        allow: false,
        status: 'BLOCKED',
        hook: 'pre-tool-use',
        tool: toolName,
        path: candidate,
        reason: 'path-resolution-error',
        error: error.message,
        nextAction: 'Target path could not be safely resolved (e.g. symlink loop); modification blocked.',
      };
    }

    for (const relPath of relCandidates) {
      for (const rule of protectedPaths) {
        if (matchesProtectedRule(relPath, rule)) {
          return {
            allow: false,
            status: 'BLOCKED',
            hook: 'pre-tool-use',
            tool: toolName,
            path: relPath,
            matchedRule: rule,
            nextAction: 'Target path is protected by DeepStack PreToolUse policy; do not modify protected eval/gate fixtures.',
          };
        }
      }
    }
  }

  return { allow: true };
}

export function evaluateStopGate({
  payloadState = 'ok',
  payload = null,
  isGitRepo = false,
  hasStagedChanges = false,
  stagedCheck = null,
  scriptError = null,
} = {}) {
  if (payloadState === 'malformed' || payloadState === 'invalid-shape') {
    return {
      exitCode: 1,
      allow: true,
      blocking: false,
      status: 'ERROR',
      hook: 'stop-gate',
      reason: 'invalid-hook-payload',
      nextAction: 'Fix malformed JSON payload passed to Claude Code Stop hook.',
    };
  }

  if (payload?.stop_hook_active === true) {
    return {
      exitCode: 0,
      allow: true,
      blocking: false,
      status: 'ALLOW',
      hook: 'stop-gate',
      reason: 'stop-hook-active-loop-guard',
    };
  }

  if (!isGitRepo) {
    return {
      exitCode: 0,
      allow: true,
      blocking: false,
      status: 'ALLOW',
      hook: 'stop-gate',
      reason: 'non-git-directory',
    };
  }

  if (scriptError) {
    return {
      exitCode: 1,
      allow: true,
      blocking: false,
      status: 'ERROR',
      hook: 'stop-gate',
      reason: scriptError,
      nextAction: 'Inspect Stop hook internal execution error; treated as non-blocking to avoid trapping session.',
    };
  }

  if (!hasStagedChanges) {
    return {
      exitCode: 0,
      allow: true,
      blocking: false,
      status: 'ALLOW',
      hook: 'stop-gate',
      reason: 'no-staged-changes',
    };
  }

  if (stagedCheck?.status === 'PASS') {
    return {
      exitCode: 0,
      allow: true,
      blocking: false,
      status: 'PASS',
      hook: 'stop-gate',
      stagedCount: stagedCheck.stagedCount ?? stagedCheck.stagedPaths?.length ?? 0,
    };
  }

  if (stagedCheck?.status === 'FAIL') {
    return {
      exitCode: 2,
      allow: false,
      blocking: true,
      status: 'BLOCKED',
      hook: 'stop-gate',
      reason: 'staged-worktree-drift',
      reasons: stagedCheck.reasons || [],
      nextAction:
        stagedCheck.nextAction ||
        'Align working tree with Git index before finishing or committing. Stop hook verifies index consistency only, not task or delivery completion.',
    };
  }

  return {
    exitCode: 1,
    allow: true,
    blocking: false,
    status: 'ERROR',
    hook: 'stop-gate',
    reason: 'staged-check-unknown',
    reasons: stagedCheck?.reasons || [],
    nextAction: 'staged-check returned non-FAIL unknown status; non-blocking exit.',
  };
}
