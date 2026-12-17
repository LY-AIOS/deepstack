import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';

// R1 H04 historical-case mapping (supersedes archive/host-verify-20261204 tests/h04-task-lock.test.mjs).
// The old narrow .task-op.lock auto-swept a 300s stale lock. Current contract: the .tx.lock
// transaction never steals by timestamp; a busy lock fails closed (UNKNOWN envelope-tx-busy)
// writes no event, and only an explicit named recovery clears a crashed holder's member.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const BASE = 'a'.repeat(40);
const LATER = '2037-01-01T00:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-h04map-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args) => {
    const res = spawnGit(args, { cwd: root });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
    return res;
  };
  git(['init']);
  fs.writeFileSync(path.join(root, 'CURRENT.md'), 'authority\n');
  git(['add', 'CURRENT.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const tree = git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  return { root, head, tree };
}

function deadPid() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', shell: false });
    assert.equal(exited.status, 0);
    assert.ok(Number.isInteger(exited.pid) && exited.pid > 0);
    let alive = true;
    try { process.kill(exited.pid, 0); } catch (err) { if (err?.code === 'ESRCH') alive = false; }
    if (!alive) return exited.pid;
  }
  throw new Error('failed to observe an exited child pid');
}

async function startedTask(fx, taskId) {
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  assert.equal(env.createTask(fx.root, {
    taskId,
    authorityKind: 'current',
    authorityRef: 'CURRENT.md',
    authorityRevision: 'rev-1',
    expectedRevision: BASE,
    baselineHeadSha: fx.head,
    authorizationRef: 'auth:h04',
    authorizationExpiresAt: LATER,
    dispatchedBy: 'coord',
  }).status, 'PASS');
  const lease = leaseLib.acquireWriter(fx.root, 'coord');
  assert.equal(lease.status, 'PASS');
  assert.equal(env.claimTask(fx.root, taskId, {
    attempt: 1, expectedRevision: BASE, owner: 'coord', leaseId: lease.id, writerToken: lease.token,
  }).status, 'PASS');
  const completed = env.completeTask(fx.root, taskId, {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:local@${fx.tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token,
  });
  assert.equal(completed.status, 'PASS', JSON.stringify(completed));
  assert.equal(leaseLib.releaseWriter(fx.root, lease.token).status, 'PASS');
  const taskDir = path.join(fx.root, '.git', 'deepstack', 'envelopes', taskId);
  return { env, taskDir };
}

test('H04-mapped: a stale .tx.lock is never auto-stolen; busy escalate/redispatch fail closed with no event and recover by name', async (t) => {
  const fx = fixture(t);
  const { env, taskDir } = await startedTask(fx, 'h04-busy');
  const lockDir = path.join(taskDir, '.tx.lock');
  const member = 'cafe0000-0000-4000-8000-000000000042.owner.json';
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, member), JSON.stringify({ pid: deadPid(), startedAt: '2026-12-04T00:00:00.000Z' }));
  // Older than the retired 300s staleness cap: current behavior must still refuse to steal.
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lockDir, old, old);
  fs.utimesSync(path.join(lockDir, member), old, old);

  const before = fs.readdirSync(taskDir).sort();
  const stopBusy = env.escalateTask(fx.root, 'h04-busy', { reason: 'safety stop while busy', escalatedBy: 'coord-a', lockTimeoutMs: 50 });
  assert.deepEqual({ status: stopBusy.status, reason: stopBusy.reason }, { status: 'UNKNOWN', reason: 'envelope-tx-busy' });
  const retryBusy = env.redispatchTask(fx.root, 'h04-busy', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coord-b', failureRootCause: 'retry needed', lockTimeoutMs: 50,
  });
  assert.deepEqual({ status: retryBusy.status, reason: retryBusy.reason }, { status: 'UNKNOWN', reason: 'envelope-tx-busy' });
  assert.deepEqual(fs.readdirSync(taskDir).sort(), before, 'busy escalate/redispatch must write no event');
  assert.equal(fs.readFileSync(path.join(lockDir, member), 'utf8').includes('"startedAt"'), true, 'stale lock survives untouched');

  const blind = env.recoverTaskLock(fx.root, 'h04-busy', { force: true, reason: 'blind recovery' });
  assert.equal(blind.reason, 'recover-expect-owner-required');
  assert.equal(fs.existsSync(lockDir), true);
  const recovered = env.recoverTaskLock(fx.root, 'h04-busy', { force: true, reason: 'crashed holder explicit recovery', expectOwner: member });
  assert.equal(recovered.status, 'PASS', JSON.stringify(recovered));
  assert.equal(recovered.cleared, true);
  assert.equal(fs.existsSync(lockDir), false);

  const stopAfter = env.escalateTask(fx.root, 'h04-busy', { reason: 'safety stop after recovery', escalatedBy: 'coord-a' });
  assert.equal(stopAfter.status, 'PASS', JSON.stringify(stopAfter));
  assert.equal(env.showEnvelope(fx.root, 'h04-busy').view.state, 'escalated');
});

test('H04-mapped: stop-first keeps the redispatch refusal honest', async (t) => {
  const fx = fixture(t);
  const { env } = await startedTask(fx, 'h04-stop-first');
  const stop = env.escalateTask(fx.root, 'h04-stop-first', { reason: 'safety stop wins first', escalatedBy: 'coord-a' });
  assert.equal(stop.status, 'PASS', JSON.stringify(stop));
  const retry = env.redispatchTask(fx.root, 'h04-stop-first', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coord-b',
  });
  assert.deepEqual({ status: retry.status, reason: retry.reason }, { status: 'FAIL', reason: 'task-escalated' });
  assert.equal(env.verifyTask(fx.root, 'h04-stop-first').status, 'PASS');
});

test('H04-mapped: dispatch-first linearizes legally — the stop lands on attempt 2 with no residue', async (t) => {
  const fx = fixture(t);
  const { env, taskDir } = await startedTask(fx, 'h04-dispatch-first');
  const retry = env.redispatchTask(fx.root, 'h04-dispatch-first', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coord-b', failureRootCause: 'retry needed',
  });
  assert.equal(retry.status, 'PASS', JSON.stringify(retry));
  assert.equal(retry.attempt, 2);
  const stop = env.escalateTask(fx.root, 'h04-dispatch-first', { reason: 'stop the current attempt', escalatedBy: 'coord-a' });
  assert.equal(stop.status, 'PASS', JSON.stringify(stop));
  const view = env.showEnvelope(fx.root, 'h04-dispatch-first').view;
  assert.equal(view.state, 'escalated');
  assert.equal(view.attempt, 2);
  assert.deepEqual(view.problems, [], 'serialized pair must not leave redispatch-after-escalation');
  assert.deepEqual(view.notes, [], 'the lock must leave no foreign-file residue');
  assert.equal(fs.existsSync(path.join(taskDir, '.tx.lock')), false);
  assert.equal(env.verifyTask(fx.root, 'h04-dispatch-first').status, 'PASS');
});

test('H04-mapped: an invalid task id is rejected without touching any lock path', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const badStop = env.escalateTask(fx.root, '../escape', { reason: 'nope', escalatedBy: 'coord' });
  assert.deepEqual({ status: badStop.status, reason: badStop.reason }, { status: 'FAIL', reason: 'invalid-task-id' });
  const badRetry = env.redispatchTask(fx.root, '../escape', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coord',
  });
  assert.deepEqual({ status: badRetry.status, reason: badRetry.reason }, { status: 'FAIL', reason: 'invalid-task-id' });
  const badRecover = env.recoverTaskLock(fx.root, '../escape', { force: true, reason: 'nope', expectOwner: 'none' });
  assert.deepEqual({ status: badRecover.status, reason: badRecover.reason }, { status: 'FAIL', reason: 'invalid-task-id' });
  const badInspect = env.inspectTaskLock(fx.root, '../escape');
  assert.deepEqual({ status: badInspect.status, reason: badInspect.reason }, { status: 'FAIL', reason: 'invalid-task-id' });
  assert.equal(fs.existsSync(path.join(fx.root, '.git', 'deepstack', 'escape', '.tx.lock')), false);
  assert.equal(fs.existsSync(path.join(fx.root, 'escape', '.tx.lock')), false);
});
