#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluatePreToolUse,
  evaluateStopGate,
  extractCandidatePaths,
  loadProtectedPathsConfig,
  parseHookStdin,
} from '../lib/hook-runner.mjs';
import { cleanGitEnv } from '../lib/git-env.mjs';
import { canonicalPath } from '../lib/path-utils.mjs';

/**
 * Canonical form of a path, resolved with the NATIVE resolver so Windows 8.3 short names
 * (`RUNNER~1`) expand to the long name. The JS resolver does not expand them, and two spellings
 * of one path then compare as different — which is how a path comparison silently flips a
 * fail-closed verdict into a pass.
 */
const canonical = (target) => {
  try { return canonicalPath(target); } catch { return path.resolve(target); }
};
/** Path equality that respects the platform's case sensitivity (Windows paths are not case sensitive). */
const samePath = (left, right) => path.relative(left, right) === '';
/** True when `target` lives inside `dir` (a path equal to `dir` is not inside it). */
const isInside = (dir, target) => {
  const relative = path.relative(dir, target);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
};

const deepstackRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const event = rawArgs[0];

const usage =
  'Usage: node scripts/hook-runner.mjs <stop-gate|pre-commit|pre-push|pre-tool-use> [--repo <path>] [--protect <path>]... [--compact] [-- <trailing-args>...]';

let repoArg = null;
const protectFlags = [];
const trailingArgs = [];
let compact = false;

for (let i = 1; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--') {
    trailingArgs.push(...rawArgs.slice(i + 1));
    break;
  } else if (arg === '--compact') {
    compact = true;
  } else if (arg === '--repo' && rawArgs[i + 1]) {
    repoArg = rawArgs[++i];
  } else if (arg === '--protect' && rawArgs[i + 1]) {
    protectFlags.push(rawArgs[++i]);
  } else {
    console.error(usage);
    process.exit(2);
  }
}

if (!['stop-gate', 'pre-commit', 'pre-push', 'pre-tool-use'].includes(event)) {
  console.error(usage);
  process.exit(2);
}

function readStdinSync() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function gitRoot(cwd) {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    shell: false,
    timeout: 15_000,
    env: cleanGitEnv(),
  });
  return r.status === 0 && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}

function nearestExistingDir(target) {
  let cur = target;
  for (let hops = 0; hops < 64; hops += 1) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

// Every repository between the target and the session root contributes its committed policy.
function repoRootsForTarget(absTarget, stopRoot) {
  const roots = new Set();
  let cur = nearestExistingDir(path.dirname(absTarget));
  for (let hops = 0; hops < 64; hops += 1) {
    const root = gitRoot(cur);
    if (root) {
      roots.add(path.resolve(root));
      if (path.resolve(root) === path.resolve(stopRoot)) break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return roots;
}

function runSubScript(scriptRel, scriptArgs, { input } = {}) {
  const scriptPath = path.join(deepstackRoot, scriptRel);
  if (!fs.existsSync(scriptPath)) {
    console.error(`deepstack ${event}: missing ${scriptRel} under ${deepstackRoot}`);
    process.exit(1);
  }
  const child = spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
    cwd: deepstackRoot,
    encoding: 'utf8',
    shell: false,
    timeout: 120_000,
    ...(input !== undefined ? { input } : {}),
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  process.exit(child.status ?? 1);
}

const rawStdin = readStdinSync();
const jsonHook = event === 'stop-gate' || event === 'pre-tool-use' ? parseHookStdin(rawStdin) : null;
const stdinPayload = jsonHook?.kind === 'ok' ? jsonHook.value : null;
const cwdInput =
  repoArg ||
  (typeof stdinPayload?.cwd === 'string' && stdinPayload.cwd.trim() ? stdinPayload.cwd.trim() : null) ||
  process.env.DEEPSTACK_PROJECT_ROOT ||
  process.cwd();
const effectiveCwd = path.resolve(cwdInput);

if (event === 'stop-gate') {
  try {
    if (jsonHook.kind === 'malformed' || jsonHook.kind === 'invalid-shape') {
      const decision = evaluateStopGate({ payloadState: jsonHook.kind });
      console.error(JSON.stringify(decision));
      process.exit(decision.exitCode);
    }

    const repoRoot = gitRoot(effectiveCwd);
    const diffCached = repoRoot
      ? spawnSync('git', ['-C', repoRoot, 'diff', '--cached', '--quiet', '--'], { encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv() })
      : null;
    const hasStagedChanges = diffCached?.status === 1;
    if (!hasStagedChanges) {
      // One decision path: loop guard, non-repo and no-staged cases all live in evaluateStopGate.
      const decision = evaluateStopGate({
        payloadState: jsonHook.kind,
        payload: stdinPayload,
        isGitRepo: Boolean(repoRoot),
        hasStagedChanges: false,
        ...(diffCached && diffCached.status !== 0 ? { scriptError: 'git-diff-cached-failed' } : {}),
      });
      if (decision.exitCode !== 0) console.error(JSON.stringify(decision));
      process.exit(decision.exitCode);
    }

    const stagedScript = path.join(deepstackRoot, 'scripts/staged-check.mjs');
    if (!fs.existsSync(stagedScript)) {
      const decision = evaluateStopGate({
        payloadState: jsonHook.kind, payload: stdinPayload, isGitRepo: true, hasStagedChanges: true,
        scriptError: 'missing-staged-check-script',
      });
      console.error(JSON.stringify(decision));
      process.exit(decision.exitCode);
    }

    const child = spawnSync(
      process.execPath,
      [stagedScript, 'inspect', repoRoot, ...(compact ? ['--compact'] : [])],
      { cwd: deepstackRoot, encoding: 'utf8', shell: false, timeout: 120_000 },
    );

    let stagedCheck = null;
    try {
      stagedCheck = JSON.parse(child.stdout || '');
    } catch {
      stagedCheck = null;
    }

    const decision = evaluateStopGate({
      payloadState: jsonHook.kind, payload: stdinPayload, isGitRepo: true, hasStagedChanges: true,
      stagedCheck, scriptError: stagedCheck ? null : 'invalid-staged-check-output',
    });

    if (decision.exitCode === 0) {
      if (child.stdout) process.stdout.write(child.stdout);
      process.exit(0);
    }
    console.error(JSON.stringify(decision));
    process.exit(decision.exitCode);
  } catch (error) {
    console.error(
      JSON.stringify({
        exitCode: 1, allow: true, blocking: false, status: 'ERROR', hook: 'stop-gate',
        reason: 'hook-internal-error', error: error.message,
      }),
    );
    process.exit(1);
  }
} else if (event === 'pre-commit') {
  const repoRoot = gitRoot(effectiveCwd);
  if (!repoRoot) {
    console.error(`deepstack pre-commit: not a git repository (${effectiveCwd})`);
    process.exit(1);
  }
  // `git commit -o/-i/-a` runs the hook against a temporary index: worktree changes outside the
  // committed paths are not part of the claim and must not block the commit.
  const indexProbe = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'index'], {
    encoding: 'utf8', shell: false, env: cleanGitEnv(), timeout: 15_000,
  });
  const defaultIndex = indexProbe.status === 0 ? canonical(path.resolve(repoRoot, indexProbe.stdout.trim())) : null;
  const envIndex = process.env.GIT_INDEX_FILE ? canonical(path.resolve(effectiveCwd, process.env.GIT_INDEX_FILE)) : null;
  // The index the hook validates must be the repository's own index, or a temporary index git
  // itself created INSIDE the git directory (`git commit -o/-i` writes `next-index-*` there).
  // An index from anywhere else is a different snapshot: validating it proves nothing about the
  // bytes that are about to be committed, so it is refused — not downgraded to a warning.
  let pathspecLimited = false;
  if (envIndex) {
    const gitDirProbe = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-dir'], {
      encoding: 'utf8', shell: false, env: cleanGitEnv(), timeout: 15_000,
    });
    const gitDir = gitDirProbe.status === 0 ? canonical(gitDirProbe.stdout.trim()) : null;
    if (!gitDir || !isInside(gitDir, canonical(envIndex))) {
      console.error('deepstack pre-commit: GIT_INDEX_FILE points outside the git directory — refusing to validate a foreign index');
      process.exit(1);
    }
    pathspecLimited = Boolean(defaultIndex) && !samePath(envIndex, defaultIndex);
  }
  const args = ['inspect', repoRoot, ...(pathspecLimited ? ['--pathspec-limited'] : []), ...(compact ? ['--compact'] : [])];
  const scriptPath = path.join(deepstackRoot, 'scripts/staged-check.mjs');
  if (!fs.existsSync(scriptPath)) {
    console.error(`deepstack ${event}: missing scripts/staged-check.mjs under ${deepstackRoot}`);
    process.exit(1);
  }
  const child = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: deepstackRoot, encoding: 'utf8', shell: false, timeout: 120_000,
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.status === 0) process.exit(0);
  let payload = null;
  try { payload = JSON.parse(child.stdout); } catch { /* not JSON */ }
  // Nothing staged means a message-only amend or an explicit empty commit: there is nothing to verify.
  if (Array.isArray(payload?.reasons) && payload.reasons.includes('no-staged-changes')) process.exit(0);
  process.exit(child.status ?? 1);
} else if (event === 'pre-push') {
  const repoRoot = gitRoot(effectiveCwd);
  if (!repoRoot) {
    console.error(`deepstack pre-push: not a git repository (${effectiveCwd})`);
    process.exit(1);
  }
  if (!fs.existsSync(path.join(repoRoot, 'deepstack.config.json'))) {
    // No DeepStack configuration in this repository means there is no gate to enforce here.
    // The push is allowed, but the hook says so: a silent exit reads like "the gate passed".
    console.error('deepstack pre-push: no deepstack.config.json in this repository — no DeepStack gate configured, push allowed');
    process.exit(0);
  }
  const remoteName = trailingArgs[0];
  const remoteUrl = trailingArgs[1];
  const args = ['push-check', repoRoot];
  if (remoteName) args.push('--remote-name', remoteName);
  if (remoteUrl) args.push('--remote-url', remoteUrl);
  if (rawStdin.trim() || remoteName) args.push('--pre-push-stdin');
  if (compact) args.push('--compact');
  runSubScript('scripts/scm-workflow.mjs', args, { input: rawStdin });
} else if (event === 'pre-tool-use') {
  try {
    const repoRoot = gitRoot(effectiveCwd) || effectiveCwd;
    const { protectedPaths, configError } = loadProtectedPathsConfig({
      repoRoot,
      cliPaths: protectFlags,
      envValue: process.env.DEEPSTACK_PROTECTED_PATHS || '',
    });
    // A target inside a nested repository is governed by that repository's committed policy as well.
    const mergedPaths = new Set(protectedPaths);
    let mergedError = configError;
    const extraRoots = new Set();
    for (const target of extractCandidatePaths(stdinPayload?.tool_input)) {
      const abs = path.isAbsolute(target) ? target : path.resolve(effectiveCwd, target);
      for (const root of repoRootsForTarget(abs, repoRoot)) {
        if (root !== path.resolve(repoRoot)) extraRoots.add(root);
      }
    }
    for (const targetRoot of extraRoots) {
      const extra = loadProtectedPathsConfig({ repoRoot: targetRoot });
      // Rules are written relative to their own repository root; rebase them onto the session root.
      const prefix = path.relative(repoRoot, targetRoot).replaceAll('\\', '/');
      if (!prefix || prefix.startsWith('..')) continue;
      for (const rule of extra.protectedPaths) mergedPaths.add(`${prefix}/${rule.replace(/^\.\//, '')}`);
      mergedError ??= extra.configError;
    }
    const lockValue = String(process.env.DEEPSTACK_READONLY_LOCK || '').trim().toLowerCase();
    const readonlyLock = ['1', 'true', 'yes', 'on'].includes(lockValue);
    const decision = evaluatePreToolUse({
      payload: stdinPayload,
      payloadState: jsonHook.kind,
      repoRoot,
      cwd: effectiveCwd,
      protectedPaths: [...mergedPaths],
      readonlyLock,
      configError: mergedError,
    });
    if (!decision.allow) {
      console.error(JSON.stringify(decision));
      process.exit(2);
    }
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify({
        allow: false,
        status: 'BLOCKED',
        hook: 'pre-tool-use',
        reason: 'hook-internal-error',
        error: error.message,
      }),
    );
    process.exit(2);
  }
}
