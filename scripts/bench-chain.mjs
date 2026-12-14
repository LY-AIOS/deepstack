#!/usr/bin/env node
/**
 * Measure the governance chain two ways (PR-A):
 *  - CLI chain: the same operations as separate `node scripts/...` invocations — one process and
 *    one host round trip per operation;
 *  - batch chain: the same operations as ONE `node scripts/governance-batch.mjs` invocation.
 *
 * The comparison is honest about what it measures: process count, wall clock, and how often the
 * repository had to be resolved (`git rev-parse --git-common-dir`). It does NOT include the host
 * round trip (seconds per tool call), which the batch removes by collapsing eight calls into one.
 *
 * Usage: node scripts/bench-chain.mjs [--n 5] [--repo <existing-repo>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanGitEnv, createGitContext, gitResolutionCount, resetGitResolutionCount } from '../lib/git-env.mjs';
import { runGovernanceChain } from '../lib/governance-batch.mjs';
import { summarizeDurations } from '../lib/perf-metrics.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const n = Number(readArg('--n', '5'));
if (!Number.isSafeInteger(n) || n < 1) {
  console.error('ERROR --n must be a positive integer');
  process.exit(2);
}
const existingRepo = readArg('--repo', null);

function git(argsList, cwd) {
  return spawnSync('git', argsList, { cwd, encoding: 'utf8', shell: false, env: cleanGitEnv() });
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-bench-'));
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'bench@local'], repo);
  git(['config', 'user.name', 'bench'], repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
  git(['add', 'a.txt'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

const repo = existingRepo ?? makeRepo();
const head = git(['rev-parse', 'HEAD'], repo).stdout.trim();
const tree = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim();

function plan(taskId) {
  return {
    taskId,
    steps: [
      { op: 'lease-acquire', flags: { owner: 'bench' } },
      { op: 'envelope-create', flags: {
        'task-id': taskId, 'authority-kind': 'current', 'authority-ref': 'ref', 'authority-revision': 'rev-1',
        'expected-revision': 'a'.repeat(40), 'baseline-head': head, 'authorization-ref': 'auth-1', 'dispatched-by': 'bench',
      } },
      { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'current', owner: 'bench' } },
      { op: 'envelope-complete', flags: {
        attempt: 1, 'expected-revision': 'current', 'candidate-head': head, 'candidate-tree': tree,
        'evidence-ref': [`ci:run-1@${tree}`],
      } },
      { op: 'envelope-record-verified', flags: { attempt: 1, 'evidence-ref': [`ci:run-1@${tree}`], 'verified-by': 'bench' } },
      { op: 'envelope-record-review', flags: {
        attempt: 1, 'review-ref': `review:r1@${tree}`, independence: 'separate-session', adjudication: 'no-blockers',
        'recorded-by': 'bench', 'reviewer-session-id': 'sess-r', 'executor-session-id': 'sess-e',
      } },
      { op: 'envelope-verify', flags: { 'verify-git-objects': true } },
      { op: 'lease-release' },
    ],
  };
}

/** The same chain driven through the individual CLIs — eight processes, eight round trips. */
function cliChain(taskId) {
  const env = { ...process.env };
  const run = (script, argv) => spawnSync('node', [`${here}/${script}`, ...argv], {
    encoding: 'utf8', env, shell: false,
  });
  const lease = run('writer-lease.mjs', ['acquire', repo, 'bench']);
  const leaseBody = JSON.parse(lease.stdout);
  env.DEEPSTACK_WRITER_TOKEN = leaseBody.token;
  let shows = 0;
  const show = () => {
    shows += 1;
    return JSON.parse(run('task-envelope.mjs', ['show', repo, '--task-id', taskId]).stdout).view.expectedRevision;
  };
  const steps = [
    run('task-envelope.mjs', ['create', repo, '--task-id', taskId, '--authority-kind', 'current',
      '--authority-ref', 'ref', '--authority-revision', 'rev-1', '--expected-revision', 'a'.repeat(40),
      '--baseline-head', head, '--authorization-ref', 'auth-1', '--dispatched-by', 'bench']),
    run('task-envelope.mjs', ['claim', repo, '--task-id', taskId, '--attempt', '1',
      '--expected-revision', show(), '--owner', 'bench']),
    run('task-envelope.mjs', ['complete', repo, '--task-id', taskId, '--attempt', '1',
      '--expected-revision', show(), '--candidate-head', head, '--candidate-tree', tree,
      '--evidence-ref', `ci:run-1@${tree}`]),
    run('task-envelope.mjs', ['record-verified', repo, '--task-id', taskId, '--attempt', '1',
      '--evidence-ref', `ci:run-1@${tree}`, '--verified-by', 'bench']),
    run('task-envelope.mjs', ['record-review', repo, '--task-id', taskId, '--attempt', '1',
      '--review-ref', `review:r1@${tree}`, '--independence', 'separate-session',
      '--adjudication', 'no-blockers', '--recorded-by', 'bench',
      '--reviewer-session-id', 'sess-r', '--executor-session-id', 'sess-e']),
    run('task-envelope.mjs', ['verify', repo, '--task-id', taskId, '--verify-git-objects']),
  ];
  run('writer-lease.mjs', ['release', repo]);
  const failed = steps.filter((step) => step.status !== 0);
  return { ok: failed.length === 0, processes: steps.length + 2 + shows,
    failures: failed.map((step) => ({ code: step.status, stdout: String(step.stdout).slice(0, 300), stderr: String(step.stderr).slice(0, 200) })) };
}

const cliRuns = [];
const batchRuns = [];
let batchResolutions = 0;
for (let index = 0; index < n; index += 1) {
  const cliTask = `bench-cli-${index}-${Math.random().toString(36).slice(2, 8)}`;
  let started = performance.now();
  const cli = cliChain(cliTask);
  cliRuns.push({ ms: performance.now() - started, ...cli });

  const batchTask = `bench-batch-${index}-${Math.random().toString(36).slice(2, 8)}`;
  started = performance.now();
  resetGitResolutionCount();
  const batch = runGovernanceChain(repo, plan(batchTask), { durability: 'strict' });
  batchRuns.push({ ms: performance.now() - started, status: batch.status });
  batchResolutions = Math.max(batchResolutions, gitResolutionCount());
}

// The same chain in relaxed durability (the fsync of every published event is skipped).
const relaxedRuns = [];
for (let index = 0; index < n; index += 1) {
  const taskId = `bench-relaxed-${index}-${Math.random().toString(36).slice(2, 8)}`;
  const started = performance.now();
  const relaxed = runGovernanceChain(repo, plan(taskId), { durability: 'relaxed' });
  relaxedRuns.push({ ms: performance.now() - started, status: relaxed.status });
}

const cliStats = summarizeDurations(cliRuns.map((run) => run.ms));
const batchStats = summarizeDurations(batchRuns.map((run) => run.ms));
const relaxedStats = summarizeDurations(relaxedRuns.map((run) => run.ms));
const cliMs = cliStats.p50Ms ?? 0;
const batchMs = batchStats.p50Ms ?? 0;
const report = {
  schema: 1,
  command: 'bench-chain',
  ok: batchRuns.every((run) => run.status === 'PASS') && cliRuns.every((run) => run.ok),
  repo,
  n,
  cliChain: { medianMs: +cliMs.toFixed(1), ...cliStats, processes: cliRuns[0]?.processes ?? 0 },
  batchChain: { medianMs: +batchMs.toFixed(1), ...batchStats, processes: 1, gitResolutions: batchResolutions },
  localSpeedup: batchMs > 0 ? +(cliMs / batchMs).toFixed(1) : null,
  relaxedBatchChain: { medianMs: +(relaxedStats.p50Ms ?? 0).toFixed(1), ...relaxedStats, processes: 1,
    ok: relaxedRuns.every((run) => run.status === 'PASS') },
  hostRoundTrips: { cli: cliRuns[0]?.processes ?? 0, batch: 1 },
  failures: cliRuns.flatMap((run) => run.failures ?? []).slice(0, 4),
  batchFailures: batchRuns.filter((run) => run.status !== 'PASS').slice(0, 4),
  note: 'localSpeedup compares process-bound local work only; the host also saves one round trip per operation (the host round trip itself is not measured here)',
};
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
