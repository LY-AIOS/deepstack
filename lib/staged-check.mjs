/**
 * Git-index snapshot evidence for precommit checks.
 * This is a consistency verifier, not a sandbox, writer fence or CI replacement.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { cleanGitEnv } from './git-env.mjs';
import { canonicalPath } from './path-utils.mjs';

function git(repo, ...args) {
  const r = spawnSync('git', args, {
    cwd: repo, encoding: 'utf8', shell: false, timeout: 20_000,
    env: cleanGitEnv(process.env.GIT_INDEX_FILE ? { GIT_INDEX_FILE: process.env.GIT_INDEX_FILE } : {}),
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || r.error?.message || '' };
}

/** Canonical form of a path, falling back to the lexical path when it does not exist yet. */
function canonicalOrResolve(target) {
  try { return canonicalPath(target); } catch { return path.resolve(target); }
}

/**
 * Trust of the index this check reads.
 *
 * The index must be the repository's own index, or a temporary index git itself created INSIDE
 * the git directory (`git commit -o/-i` writes `next-index-*` there). A GIT_INDEX_FILE from
 * anywhere else is a DIFFERENT snapshot: the check would then certify bytes that are not the
 * bytes being committed, and the mismatch is invisible — the gate reports PASS. It is refused.
 */
function indexTrust(repo) {
  const envIndex = process.env.GIT_INDEX_FILE;
  if (!envIndex) return { trusted: true, temporary: false };
  // git resolves a relative GIT_INDEX_FILE against ITS OWN working directory, which is the
  // repository this check runs against (the check spawns git with cwd=repo) — not the working
  // directory of whoever spawned the check.
  const resolved = path.resolve(repo, envIndex);
  const gitDir = git(repo, 'rev-parse', '--path-format=absolute', '--git-dir');
  if (gitDir.status !== 0) return { trusted: false, reason: 'git-dir-unavailable' };
  // Compare CANONICAL paths: the same directory can be spelled through a symlink (macOS /tmp ->
  // /private/tmp) or a Windows 8.3 short name, and a lexical comparison then calls a file that
  // IS inside the git directory "outside" it.
  const dir = canonicalOrResolve(gitDir.stdout.trim());
  const target = canonicalOrResolve(resolved);
  const relative = path.relative(dir, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { trusted: false, reason: 'index-outside-git-dir' };
  }
  // The same file may be spelled two ways (Windows 8.3 short names); compare canonically.
  if (canonicalOrResolve(path.join(dir, 'index')) === target) return { trusted: true, temporary: false };
  return { trusted: true, temporary: true };
}

export function inspectStagedSnapshot(repoInput, { pathspecLimited = false } = {}) {
  const repo = path.resolve(repoInput);
  const result = { status: 'UNKNOWN', repo, headSha: null, indexTreeSha: null, stagedPaths: [], reasons: [], warnings: [] };
  // A foreign index is refused BEFORE anything is read: the snapshot would describe another set of
  // bytes, and every verdict derived from it would be about the wrong content.
  const trust = indexTrust(repo);
  if (!trust.trusted) return { ...result, status: 'FAIL', reasons: [trust.reason] };
  const root = git(repo, 'rev-parse', '--show-toplevel');
  if (root.status !== 0) return { ...result, reasons: ['git-worktree-unavailable'] };
  result.repo = path.resolve(root.stdout.trim());
  const head = git(repo, 'rev-parse', 'HEAD');
  if (head.status !== 0) return { ...result, reasons: ['git-head-unavailable'] };
  result.headSha = head.stdout.trim();
  const staged = git(repo, 'diff', '--cached', '--name-only', '--diff-filter=ACDMRTUXB', '-z');
  if (staged.status !== 0) return { ...result, reasons: ['git-index-unavailable'] };
  result.stagedPaths = staged.stdout.split('\0').filter(Boolean);
  if (!result.stagedPaths.length) return { ...result, reasons: ['no-staged-changes'] };
  // skip-worktree / assume-unchanged entries hide worktree changes from every diff below, so the
  // comparison would silently certify the wrong bytes. Refuse instead of guessing (fail closed).
  const flags = git(repo, 'ls-files', '-v', '-z');
  if (flags.status !== 0) return { ...result, reasons: ['git-index-unavailable'] };
  const hidden = flags.stdout.split('\0').filter(Boolean).filter((entry) => entry.startsWith('S ') || /^[a-z]/.test(entry));
  if (hidden.length) result.reasons.push('index-flags-present');
  const indexTree = git(repo, 'write-tree');
  if (indexTree.status !== 0) return { ...result, reasons: ['unmerged-or-unwritable-index'] };
  result.indexTreeSha = indexTree.stdout.trim();
  // A clean index-to-worktree diff proves that check tools read the same tracked
  // tree that would be committed. Reject untracked files: they can shadow imports.
  const unstaged = git(repo, 'diff', '--name-only', '-z', '--ignore-submodules=none');
  const untracked = git(repo, 'ls-files', '--others', '--exclude-standard', '-z');
  if (unstaged.status !== 0 || untracked.status !== 0) {
    return { ...result, reasons: ['git-worktree-unavailable'] };
  }
  if (pathspecLimited) {
    // A pathspec-limited commit (`git commit -o/-i/-a`) runs against a temporary index: changes
    // outside the committed paths are not part of this claim.
    if (unstaged.stdout.length) result.warnings.push('unstaged-changes-outside-commit');
    if (untracked.stdout.length) result.warnings.push('untracked-files-outside-commit');
  } else {
    if (unstaged.stdout.length) result.reasons.push('unstaged-changes');
    if (untracked.stdout.length) result.reasons.push('untracked-files');
  }
  const whitespace = git(repo, 'diff', '--cached', '--check');
  if (whitespace.status !== 0) result.reasons.push('staged-diff-check-failed');
  result.status = result.reasons.length ? 'FAIL' : 'PASS';
  return result;
}

export function compareStagedSnapshots(before, after) {
  if (before?.status !== 'PASS') return { status: 'FAIL', reasons: ['precheck-incomplete', ...(before?.reasons || [])] };
  if (after?.status !== 'PASS') return { status: 'FAIL', reasons: ['postcheck-incomplete', ...(after?.reasons || [])] };
  const reasons = [];
  if (before.repo !== after.repo) reasons.push('repository-changed');
  if (before.headSha !== after.headSha) reasons.push('head-changed');
  if (before.indexTreeSha !== after.indexTreeSha) reasons.push('index-changed');
  return { status: reasons.length ? 'FAIL' : 'PASS', reasons,
    repo: before.repo, headSha: before.headSha, indexTreeSha: before.indexTreeSha,
    stagedPaths: before.stagedPaths };
}
