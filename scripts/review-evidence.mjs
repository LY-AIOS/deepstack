#!/usr/bin/env node
/** Read-only review readiness projection from canonical commit/config and fresh CI. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { judgeCiEvidence } from '../lib/ci-evidence.mjs';
import { judgeReviewEvidence, mergePolicies } from '../lib/review-evidence.mjs';
import { compactReviewEvidence } from '../lib/compact-output.mjs';
import { cleanGitEnv } from '../lib/git-env.mjs';

const rawArgs = process.argv.slice(2);
const compact = rawArgs.includes('--compact');
const allowPolicyChange = rawArgs.includes('--allow-policy-change');
const [repoArg, commitSha, ...args] = rawArgs.filter(
  (arg) => arg !== '--compact' && arg !== '--allow-policy-change',
);
const fullSha = /^[a-f0-9]{40}$/;
function run(command, argv, cwd) {
  return spawnSync(command, argv, { cwd, encoding: 'utf8', shell: false,
    timeout: 40_000, env: cleanGitEnv() });
}
function printPayload(data) {
  console.log(compact ? JSON.stringify(compactReviewEvidence(data)) : JSON.stringify(data, null, 2));
}
function result(data, code = 3) {
  printPayload(data);
  process.exit(code);
}
if (!repoArg || !fullSha.test(commitSha || '')) {
  console.error('Usage: node scripts/review-evidence.mjs <repo> <full-commit-sha> [--check-report <file>]... [--base <ref>] [--remote <configured-name>] [--allow-policy-change] [--compact]');
  process.exit(2);
}
const repo = path.resolve(repoArg);
const reports = [];
let baseRef = null;
let trustedRemote = 'origin';
let remoteExplicit = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--check-report') {
    if (!args[i + 1]) result({ status: 'BLOCKED', reason: 'invalid-args' }, 2);
    try { reports.push(JSON.parse(fs.readFileSync(path.resolve(args[++i]), 'utf8'))); }
    catch { result({ status: 'INCOMPLETE', reason: 'check-report-unreadable' }); }
  } else if (args[i] === '--base') {
    if (!args[i + 1]) result({ status: 'BLOCKED', reason: 'invalid-args' }, 2);
    baseRef = args[++i];
  } else if (args[i] === '--remote') {
    if (remoteExplicit || !args[i + 1]) result({ status: 'BLOCKED', reason: 'invalid-args' }, 2);
    trustedRemote = args[++i];
    remoteExplicit = true;
  } else {
    result({ status: 'BLOCKED', reason: 'invalid-args' }, 2);
  }
}
const rawConfig = run('git', ['show', `${commitSha}:deepstack.config.json`], repo);
if (rawConfig.status !== 0) result({ status: 'INCOMPLETE', reason: 'committed-verification-policy-missing', commitSha });
let policy;
let committedConfig = null;
try {
  committedConfig = JSON.parse(rawConfig.stdout);
  policy = committedConfig.verification;
} catch {
  result({ status: 'INCOMPLETE', reason: 'invalid-committed-verification-policy', commitSha });
}
// Candidate-controlled configuration must not select a transport or even a different configured
// remote. The caller may explicitly select a trusted local remote; otherwise use origin.
const validRemote = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)
  && !name.includes('..') && !name.includes('//');
const candidateRemote = committedConfig?.git?.remote ?? 'origin';
if (!validRemote(trustedRemote) || !validRemote(candidateRemote) || candidateRemote !== trustedRemote) {
  result({ status: 'BLOCKED', reason: 'untrusted-remote', commitSha }, 1);
}
const configuredRemotes = run('git', ['remote'], repo);
const remoteConfigured = configuredRemotes.status === 0 && configuredRemotes.stdout.split(/\r?\n/).includes(trustedRemote);
function parseGithubSlug(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null;
  const trimmed = remoteUrl.trim();
  const match = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed)
    || /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(trimmed);
  return match ? match[1] : null;
}
const remoteUrlRes = remoteConfigured ? run('git', ['remote', 'get-url', '--', trustedRemote], repo) : { status: 1, stdout: '' };
const remoteGithubSlug = remoteUrlRes.status === 0 ? parseGithubSlug(remoteUrlRes.stdout) : null;
function probeRemote(argv) {
  if (!remoteConfigured) result({ status: 'BLOCKED', reason: 'untrusted-remote', commitSha }, 1);
  return run('git', ['ls-remote', ...argv, '--', trustedRemote, argv.includes('--heads') ? `refs/heads/${baseBranchUsed}` : 'HEAD'], repo);
}
// The reviewed commit must not choose its own baseline: a commit could set git.baseBranch to the
// branch under review and hide its own policy weakening.
const committedBaseBranch =
  typeof committedConfig?.git?.baseBranch === 'string' && committedConfig.git.baseBranch.trim()
    ? committedConfig.git.baseBranch.trim()
    : null;
if (!Array.isArray(policy?.requiredWorkflows) || !policy.requiredWorkflows.length ||
    !Array.isArray(policy?.requiredLocalChecks)) {
  result({ status: 'INCOMPLETE', reason: 'required-verification-policy-missing', commitSha });
}
const parents = run('git', ['show', '-s', '--format=%P', commitSha], repo);
const tree = run('git', ['rev-parse', `${commitSha}^{tree}`], repo);
const parentList = parents.stdout.trim() ? parents.stdout.trim().split(/\s+/) : [];
if (parents.status !== 0 || tree.status !== 0 || parentList.some(p => !fullSha.test(p))) {
  result({ status: 'INCOMPLETE', reason: 'commit-parent-tree-unavailable', commitSha });
}

// The baseline for policy-weakening detection is the merge-base with the project base branch, not just the
// first parent: otherwise a weakened policy commit followed by an unrelated commit hides the weakening.
const warnings = [];
if (committedBaseBranch && committedBaseBranch !== 'main') {
  warnings.push(`committed-base-branch-ignored(${committedBaseBranch})`);
}
let baselineRef = null;
let baselineSource = null;
let baseBranchUsed = null;
if (baseRef) {
  const verified = run('git', ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], repo);
  if (verified.status !== 0 || !fullSha.test(verified.stdout.trim())) {
    result({ status: 'BLOCKED', reason: 'invalid-base-ref', commitSha }, 2);
  }
  baselineRef = verified.stdout.trim();
  baselineSource = 'explicit---base';
  // A base equal to the reviewed commit makes the comparison vacuous.
  if (baselineRef === commitSha) result({ status: 'BLOCKED', reason: 'base-ref-must-precede-commit', commitSha }, 2);
  const ancestor = run('git', ['merge-base', '--is-ancestor', baselineRef, commitSha], repo);
  if (ancestor.status !== 0) result({ status: 'BLOCKED', reason: 'base-ref-not-ancestor', commitSha }, 2);
} else {
  // Trust the bound remote repository's default branch, never falling back to origin for a non-origin --remote.
  let defaultBranch = '';
  let resolvedDefault = false;
  if (remoteGithubSlug || trustedRemote === 'origin') {
    const ghArgs = remoteGithubSlug
      ? ['repo', 'view', remoteGithubSlug, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']
      : ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'];
    const slugForBase = run('gh', ghArgs, repo);
    if (slugForBase.status === 0 && slugForBase.stdout.trim()) {
      defaultBranch = slugForBase.stdout.trim();
      resolvedDefault = true;
    }
  } else if (remoteConfigured) {
    const symref = run('git', ['ls-remote', '--symref', '--', trustedRemote, 'HEAD'], repo);
    const match = symref.status === 0 ? /^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m.exec(symref.stdout) : null;
    if (match) {
      defaultBranch = match[1];
      resolvedDefault = true;
    }
  }
  if (!defaultBranch) defaultBranch = 'main';
  baseBranchUsed = defaultBranch;
  if (!resolvedDefault) warnings.push('default-branch-unresolved');
  // A locally moved default-branch ref must not become the baseline: bind to the remote SHA.
  // The refname is matched exactly (ls-remote patterns also match longer refs that end with it).
  const remoteName = trustedRemote;
  const remoteDefault = probeRemote(['--heads']);
  const remoteRef = `refs/heads/${defaultBranch}`;
  const remoteMatches = remoteDefault.status === 0
    ? remoteDefault.stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 2 && parts[1] === remoteRef)
    : [];
  if (remoteMatches.length > 1) {
    result({ status: 'BLOCKED', reason: 'remote-ref-ambiguous', commitSha, warnings, remoteDefaultSha: null }, 1);
  }
  const remoteDefaultSha = remoteMatches.length === 1 ? remoteMatches[0][0].toLowerCase() : '';
  if (!remoteDefaultSha) {
    // Without a trustworthy remote baseline, only an explicit --base can authorize the comparison.
    result({ status: 'BLOCKED', reason: 'remote-default-branch-unresolved', commitSha, warnings }, 1);
  }
  const localDefault = run('git', ['rev-parse', `refs/remotes/${remoteName}/${defaultBranch}`], repo);
  const localDefaultSha = localDefault.status === 0 ? localDefault.stdout.trim() : '';
  if (localDefaultSha !== remoteDefaultSha) {
    result({ status: 'BLOCKED', reason: 'default-branch-ref-out-of-sync', commitSha, warnings, remoteDefaultSha }, 1);
  }
  const baselineCommit = remoteDefaultSha;
  const mergeBase = run('git', ['merge-base', commitSha, baselineCommit], repo);
  const mergeBaseSha = mergeBase.status === 0 ? mergeBase.stdout.trim() : '';
  if (!mergeBaseSha) {
    // A shallow clone cannot prove where the branch forked; refuse instead of guessing a parent.
    result({ status: 'BLOCKED', reason: 'baseline-unavailable-provide---base', commitSha, warnings }, 1);
  }
  if (mergeBaseSha !== commitSha) {
    baselineRef = mergeBaseSha;
    baselineSource = `merge-base(${defaultBranch}@remote)`;
  } else {
    // The commit is already on the default branch: its parent is the only available baseline.
    baselineRef = parentList[0] || null;
    baselineSource = 'parent-on-default-branch';
    if (!baselineRef) warnings.push('baseline-parent-unavailable');
  }
}
let baselinePolicy = null;
if (baselineRef) {
  const baseConfig = run('git', ['show', `${baselineRef}:deepstack.config.json`], repo);
  if (baseConfig.status === 0) {
    try {
      baselinePolicy = JSON.parse(baseConfig.stdout).verification || null;
    } catch {
      baselinePolicy = null;
    }
  }
}

let repository = null;
let restrictedLocalMode = false;
if (remoteGithubSlug || trustedRemote === 'origin') {
  const slugArgs = remoteGithubSlug
    ? ['repo', 'view', remoteGithubSlug, '--json', 'nameWithOwner', '--jq', '.nameWithOwner']
    : ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'];
  const slug = run('gh', slugArgs, repo);
  if (slug.status === 0 && slug.stdout.trim()) repository = slug.stdout.trim();
}
if (!repository) {
  // Restricted-local acceptance (a non-GitHub but reachable remote): the git baseline protocol is
  // fully checkable here, so adjudication proceeds with CI honestly UNKNOWN instead of collapsing
  // the whole verdict into github-repo-unavailable. Without ANY reachable remote there is nothing
  // to bind to and the old refusal stands.
  const remoteProbe = probeRemote([]);
  if (remoteProbe.status !== 0) result({ status: 'INCOMPLETE', reason: 'github-repo-unavailable', commitSha });
  restrictedLocalMode = true;
  warnings.push('restricted-local-mode: no GitHub slug; CI evidence stays UNKNOWN');
}
let ci;
if (restrictedLocalMode) {
  ci = { status: 'UNKNOWN', reason: 'restricted-local-mode' };
} else {
const query = run('gh', ['run', 'list', '-R', repository, '--commit', commitSha, '--limit', '100',
  '--json', 'databaseId,workflowName,workflowDatabaseId,status,conclusion,headSha,event,createdAt,updatedAt,attempt'], repo);
if (query.status !== 0) result({ status: 'INCOMPLETE', reason: 'github-ci-unavailable', commitSha });
try {
  const parsedRuns = JSON.parse(query.stdout);
  if (Array.isArray(parsedRuns)) {
    const wfRes = run('gh', ['api', `repos/${repository}/actions/workflows`, '--jq', '.workflows'], repo);
    if (wfRes.status === 0 && wfRes.stdout.trim()) {
      try {
        const workflows = JSON.parse(wfRes.stdout);
        const pathById = new Map((workflows || []).map((w) => [w.id, w.path]));
        for (const item of parsedRuns) {
          if (item && item.workflowDatabaseId !== undefined && pathById.has(item.workflowDatabaseId)) {
            item.workflowPath = pathById.get(item.workflowDatabaseId);
          }
        }
      } catch {
        // Best-effort workflow path resolution.
      }
    }
    const hydrated = new Set();
    for (const item of parsedRuns) {
      if (item?.headSha === commitSha && item.status === 'completed' && item.conclusion === 'success' && Number.isFinite(item.databaseId)) {
        if (hydrated.has(item.databaseId)) continue;
        hydrated.add(item.databaseId);
        const view = run('gh', ['run', 'view', String(item.databaseId), '-R', repository, '--json', 'jobs,attempt,updatedAt'], repo);
        if (view.status === 0 && view.stdout.trim()) {
          try {
            const detail = JSON.parse(view.stdout);
            if (Array.isArray(detail.jobs)) item.jobs = detail.jobs;
            if (Number.isFinite(detail.attempt)) item.attempt = detail.attempt;
            if (detail.updatedAt) item.updatedAt = detail.updatedAt;
          } catch {
            // Keep unhydrated if run view fails to parse.
          }
        }
      }
    }
  }
  const requiredWorkflows = baselinePolicy
    ? mergePolicies(baselinePolicy, policy).requiredWorkflows
    : policy.requiredWorkflows;
  ci = judgeCiEvidence(commitSha, requiredWorkflows, parsedRuns);
} catch { result({ status: 'INCOMPLETE', reason: 'github-ci-unparseable', commitSha }); }
}

const diff = baselineRef
  ? run('git', ['diff', '--name-only', '--no-renames', `${baselineRef}..${commitSha}`], repo)
  : run('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', commitSha], repo);
const changedFiles = diff.status === 0 ? diff.stdout.trim().split('\n').filter(Boolean) : null;
const assessment = judgeReviewEvidence({
  commitSha,
  parentSha: parentList[0] || null,
  parentShas: parentList,
  treeSha: tree.stdout.trim(),
  policy,
  baselinePolicy,
  changedFiles,
  allowPolicyChange,
  ci,
  checks: reports,
});
printPayload({
  ...assessment, repository, ci, changedFiles, baselineRef, baselineSource,
  baseBranch: baseBranchUsed ?? committedBaseBranch ?? 'main',
  restrictedLocalMode,
  warnings: [...warnings, ...(assessment.warnings || [])],
  source: restrictedLocalMode ? 'git-commit+committed-config+reachable-remote(ci-unknown)' : 'git-commit+committed-config+live-github-actions',
  worktreeIndependent: true,
});
process.exitCode = assessment.status === 'READY_FOR_HUMAN_REVIEW' ? 0 : assessment.status === 'BLOCKED' ? 1 : 3;
