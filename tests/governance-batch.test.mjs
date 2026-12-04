import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Counterexamples for the PR-A governance chain runner. Every refusal asserts the SPECIFIC
// reason: a non-zero exit alone would also pass on any unrelated error, and a chain that
// "succeeds" by dropping a flag it did not understand is worse than a chain that stops.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'governance-batch.mjs');
const BATCH_URL = pathToFileURL(path.join(ROOT, 'lib', 'governance-batch.mjs')).href;
const GIT_ENV_URL = pathToFileURL(path.join(ROOT, 'lib', 'git-env.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const BASE = 'a'.repeat(40);

const { runGovernanceChain } = await import(BATCH_URL);
const { ENVELOPE_OPS, cliFlagSchema, CLI_COMMANDS } = await import(
  pathToFileURL(path.join(ROOT, 'lib', 'flag-schema.mjs')).href);
const { durabilityModeOf } = await import(pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href);
const { gitResolutionCount, resetGitResolutionCount } = await import(GIT_ENV_URL);
const { inspectWriter } = await import(LEASE_URL);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-batch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim(), tree: git(['rev-parse', 'HEAD^{tree}']).stdout.trim() };
}

function plan(fx, taskId, overrides = {}) {
  return {
    taskId,
    steps: [
      { op: 'lease-acquire', flags: { owner: 'batch-host' } },
      { op: 'envelope-create', flags: {
        'task-id': taskId, 'authority-kind': 'current', 'authority-ref': 'CURRENT.md',
        'authority-revision': 'rev-7', 'expected-revision': BASE, 'baseline-head': fx.head,
        'authorization-ref': 'auth:manual', 'dispatched-by': 'coordinator',
      } },
      { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'current', owner: 'batch-host' } },
      { op: 'envelope-complete', flags: {
        attempt: 1, 'expected-revision': 'current', 'candidate-head': fx.head, 'candidate-tree': fx.tree,
        'evidence-ref': [`ci:run-1@${fx.tree}`],
      } },
      { op: 'envelope-record-verified', flags: { attempt: 1, 'evidence-ref': [`ci:run-1@${fx.tree}`], 'verified-by': 'verifier' } },
      { op: 'envelope-record-review', flags: {
        attempt: 1, 'review-ref': `review:r1@${fx.tree}`, independence: 'separate-session',
        adjudication: 'no-blockers', 'recorded-by': 'reviewer',
        'reviewer-session-id': 'sess-r', 'executor-session-id': 'sess-e',
      } },
      { op: 'envelope-verify', flags: { 'verify-git-objects': true } },
      { op: 'lease-release' },
    ],
    ...overrides,
  };
}

test('a chain runs every step in one process and reports each verdict', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, plan(fx, 't-batch-1'));
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(result.steps.length, 8);
  assert.ok(result.steps.every((step) => step.status === 'PASS'));
  assert.equal(result.steps[result.steps.length - 1].op, 'lease-release');
  assert.equal(result.durability, 'strict');
});

test('the chain resolves the repository ONCE, not once per step', (t) => {
  const fx = fixture(t);
  resetGitResolutionCount();
  const result = runGovernanceChain(fx.root, plan(fx, 't-batch-resolve'));
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(gitResolutionCount(), 1, 'the whole chain must share one repository resolution');
});

test('the chain leaves no writer lease behind', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, plan(fx, 't-batch-lease'));
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(inspectWriter(fx.root).status, 'UNLOCKED');
});

test('an unknown operation is refused and nothing runs', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, { steps: [{ op: 'envelope-push', flags: {} }] });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'unknown-op');
  assert.equal(result.steps[0].reason, 'unknown-op');
  assert.equal(inspectWriter(fx.root).status, 'UNLOCKED');
});

test('an unknown flag is refused instead of being dropped', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, {
    steps: [{ op: 'lease-acquire', flags: { owner: 'batch-host', 'may-push': 'true' } }],
  });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'invalid-step-flags');
  assert.equal(result.steps[0].reason, 'unknown-flag');
});

test('a plan cannot smuggle the writer token or the lease identity', (t) => {
  const fx = fixture(t);
  for (const forbidden of ['writerToken', 'leaseId']) {
    const result = runGovernanceChain(fx.root, {
      steps: [{ op: 'envelope-claim', flags: { attempt: 1, owner: 'x', [forbidden]: 'stolen' } }],
    });
    assert.equal(result.status, 'FAIL', forbidden);
    assert.equal(result.steps[0].reason, 'forbidden-flag', forbidden);
  }
});

test('a writer operation without a live lease is refused', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, {
    steps: [{ op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'current', owner: 'batch-host' } }],
  });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'writer-token-required');
});

test('the first failing step stops the chain and later steps do not run', (t) => {
  const fx = fixture(t);
  const steps = [
    { op: 'lease-acquire', flags: { owner: 'batch-host' } },
    { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'current', owner: 'batch-host' } },
    { op: 'envelope-complete', flags: { attempt: 1, 'expected-revision': 'current' } },
  ];
  const result = runGovernanceChain(fx.root, { taskId: 't-missing', steps });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.stoppedAt, 1);
  assert.equal(result.steps.length, 2, 'the third step must not be reported as executed');
  assert.ok(result.steps[1].reason);
});

test('an explicit revision that no longer matches is refused', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, {
    taskId: 't-rev',
    steps: [
      { op: 'lease-acquire', flags: { owner: 'batch-host' } },
      { op: 'envelope-create', flags: {
        'task-id': 't-rev', 'authority-kind': 'current', 'authority-ref': 'CURRENT.md',
        'authority-revision': 'rev-7', 'expected-revision': BASE, 'baseline-head': fx.head,
        'authorization-ref': 'auth:manual', 'dispatched-by': 'coordinator',
      } },
      { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'f'.repeat(40), owner: 'batch-host' } },
    ],
  });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.steps[2].reason, 'revision-conflict');
});

test('a replayed chain is refused as a duplicate dispatch, not silently accepted', (t) => {
  const fx = fixture(t);
  const first = runGovernanceChain(fx.root, plan(fx, 't-replay'));
  assert.equal(first.status, 'PASS', JSON.stringify(first));
  const second = runGovernanceChain(fx.root, plan(fx, 't-replay'));
  assert.equal(second.status, 'FAIL');
  assert.ok(['duplicate-dispatch', 'already-claimed', 'illegal-transition', 'other-or-stale-writer-lease'].includes(second.reason), second.reason);
});

test('the CLI reports the same verdict and exits 1 on a refused chain', (t) => {
  const fx = fixture(t);
  const planPath = path.join(fx.root, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify(plan(fx, 't-cli')));
  const child = spawnSync(process.execPath, [SCRIPT, fx.root, '--plan', planPath], {
    cwd: fx.root, encoding: 'utf8', shell: false, timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const body = JSON.parse(child.stdout);
  assert.equal(body.status, 'PASS');
  assert.equal(body.durability, 'strict');

  const badPath = path.join(fx.root, 'bad.json');
  fs.writeFileSync(badPath, JSON.stringify({ steps: [{ op: 'envelope-push' }] }));
  const bad = spawnSync(process.execPath, [SCRIPT, fx.root, '--plan', badPath], {
    cwd: fx.root, encoding: 'utf8', shell: false, timeout: 60_000,
  });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).reason, 'unknown-op');
});

test('relaxed durability is opt-in and is reported with the result', (t) => {
  const fx = fixture(t);
  const strict = runGovernanceChain(fx.root, plan(fx, 't-strict'), { durability: 'strict' });
  assert.equal(strict.status, 'PASS', JSON.stringify(strict));
  assert.equal(strict.durability, 'strict');
  const relaxed = runGovernanceChain(fx.root, plan(fx, 't-relaxed'), { durability: 'relaxed' });
  assert.equal(relaxed.status, 'PASS', JSON.stringify(relaxed));
  assert.equal(relaxed.durability, 'relaxed');
});

test('a failed chain releases the lease it acquired (the repository must not stay locked)', (t) => {
  const fx = fixture(t);
  const steps = [
    { op: 'lease-acquire', flags: { owner: 'batch-host' } },
    // The task does not exist, so the revision cannot be resolved and the chain stops.
    { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'current', owner: 'batch-host' } },
  ];
  const result = runGovernanceChain(fx.root, { taskId: 't-missing', steps });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.leaseRelease, 'released', JSON.stringify(result));
  assert.equal(inspectWriter(fx.root).status, 'UNLOCKED', 'the lease must not outlive the failed chain');
});

test('the durability mode is restored after a run, so a relaxed run cannot leak into the next call', (t) => {
  const fx = fixture(t);
  const before = durabilityModeOf();
  const relaxed = runGovernanceChain(fx.root, plan(fx, 't-relaxed-restore'), { durability: 'relaxed' });
  assert.equal(relaxed.status, 'PASS', JSON.stringify(relaxed));
  assert.equal(relaxed.durability, 'relaxed');
  assert.equal(durabilityModeOf(), before, 'the process must not stay relaxed after the run');
});

test('names inherited from Object.prototype are refused like any unknown flag', (t) => {
  const fx = fixture(t);
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const result = runGovernanceChain(fx.root, {
      steps: [{ op: 'lease-acquire', flags: { owner: 'batch-host', [name]: 'x' } }],
    });
    assert.equal(result.status, 'FAIL', name);
    assert.equal(result.steps[0].reason, 'unknown-flag', name);
  }
});

test('a step that names a different task than the plan is refused', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, {
    taskId: 't-plan',
    steps: [{ op: 'envelope-create', flags: {
      'task-id': 't-other', 'authority-kind': 'current', 'authority-ref': 'CURRENT.md',
      'authority-revision': 'rev-7', 'expected-revision': BASE, 'baseline-head': fx.head,
      'authorization-ref': 'auth:manual', 'dispatched-by': 'coordinator',
    } }],
  });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'task-id-mismatch');
});

test('the report names the task that was actually created', (t) => {
  const fx = fixture(t);
  const result = runGovernanceChain(fx.root, plan(fx, 't-reported'));
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(result.taskId, 't-reported');
});

test('the CLI and the batch runner accept exactly the same flag names', () => {
  for (const [command, op] of Object.entries(CLI_COMMANDS)) {
    if (!ENVELOPE_OPS[op]) continue;
    assert.equal(cliFlagSchema(command), ENVELOPE_OPS[op].flags, `${command} must share the plan table`);
  }
  // The names that had drifted apart are the ones worth pinning down.
  assert.ok(Object.hasOwn(ENVELOPE_OPS['envelope-create'].flags, 'authorization-expires-at'));
  assert.ok(Object.hasOwn(ENVELOPE_OPS['envelope-create'].flags, 'package-expires-at'));
});
