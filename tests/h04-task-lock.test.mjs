import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// H04-D2 candidate: the per-task op lock that serializes the escalate/redispatch read-judge-
// publish span. The behavioural contract asserted here: (1) a busy lock fails the pair CLOSED
// with UNKNOWN `task-lock-busy` and writes no event; (2) a dead holder's stale lock is swept by
// the same 300s rule the event publisher uses, a fresh one never; (3) the lock is released after
// every op, leaving no note residue in the folded view; (4) both serial orders of the pair
// produce a legal history — stop-first leaves `task-escalated`, dispatch-first stops the CURRENT
// attempt with no `redispatch-after-escalation` problem; (5) an invalid task id never touches the
// lock path at all. Real git repositories, real envelopes, nothing mocked.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const LATER = '2037-01-01T00:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-h04lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false, timeout: 15_000 });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r;
  };
  git(['init']);
  fs.writeFileSync(path.join(root, 'CURRENT.md'), 'authority\n');
  git(['add', 'CURRENT.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const tree = git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  return { root, git, head, tree };
}

async function startedTask(fx, taskId) {
  const env = await import(LIB_URL);
  const leaseMod = await import(LEASE_URL);
  assert.equal(env.createTask(fx.root, {
    taskId, authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:h04',
    authorizationExpiresAt: LATER, dispatchedBy: 'coord',
  }).status, 'PASS');
  const lease = leaseMod.acquireWriter(fx.root, 'coord');
  assert.equal(lease.status, 'PASS');
  assert.equal(env.claimTask(fx.root, taskId, { attempt: 1, expectedRevision: fx.head, owner: 'coord', leaseId: lease.id }).status, 'PASS');
  const completed = env.completeTask(fx.root, taskId, {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:local@${fx.tree}`], resultStatus: 'completed', leaseId: lease.id,
  });
  assert.equal(completed.status, 'PASS', JSON.stringify(completed));
  assert.equal(leaseMod.releaseWriter(fx.root, lease.token).status, 'PASS');
  const commonDir = fx.git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  return { env, taskDir: path.join(commonDir, 'deepstack', 'envelopes', taskId), lockPath: path.join(commonDir, 'deepstack', 'envelopes', taskId, '.task-op.lock') };
}

test('H04-D2: a busy task lock fails the stop/redispatch pair closed and writes no event', async (t) => {
  const fx = fixture(t);
  const { env, taskDir, lockPath } = await startedTask(fx, 't-busy');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, holder: 'other' }));
  const stop = env.escalateTask(fx.root, 't-busy', { reason: 'safety stop', escalatedBy: 'coord-a' });
  assert.deepEqual({ status: stop.status, reason: stop.reason }, { status: 'UNKNOWN', reason: 'task-lock-busy' });
  const retry = env.redispatchTask(fx.root, 't-busy', { expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coord-b' });
  assert.deepEqual({ status: retry.status, reason: retry.reason }, { status: 'UNKNOWN', reason: 'task-lock-busy' });
  const eventFiles = fs.readdirSync(taskDir).filter((name) => name.endsWith('.json') && name !== 'task.json').sort();
  assert.deepEqual(eventFiles, ['1.claimed.json', '1.dispatched.json', '1.terminal.json']);
  fs.unlinkSync(lockPath);
  const stop2 = env.escalateTask(fx.root, 't-busy', { reason: 'safety stop after release', escalatedBy: 'coord-a' });
  assert.equal(stop2.status, 'PASS', JSON.stringify(stop2));
  assert.equal(env.showEnvelope(fx.root, 't-busy').view.state, 'escalated');
});

test('H04-D2: a dead holder is swept after the staleness cap, a fresh one is never stolen', async (t) => {
  const fx = fixture(t);
  const { env, lockPath } = await startedTask(fx, 't-stale');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, holder: 'crashed' }));
  fs.utimesSync(lockPath, new Date(Date.now() - 301_000), new Date(Date.now() - 301_000));
  const stale = env.escalateTask(fx.root, 't-stale', { reason: 'stop after crash sweep', escalatedBy: 'coord-a' });
  assert.equal(stale.status, 'PASS', JSON.stringify(stale));
  assert.equal(fs.existsSync(lockPath), false, 'lock must be released after the op');
  const env2 = await import(LIB_URL);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 1, holder: 'fresh' }));
  const fresh = env2.escalateTask(fx.root, 't-stale', { reason: 'must not steal a live lock', escalatedBy: 'coord-b' });
  assert.deepEqual({ status: fresh.status, reason: fresh.reason }, { status: 'UNKNOWN', reason: 'task-lock-busy' });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), JSON.stringify({ pid: 1, holder: 'fresh' }), 'fresh lock must survive untouched');
});

test('H04-D2: dispatch-first linearizes legally — the stop lands on the current attempt', async (t) => {
  const fx = fixture(t);
  const { env } = await startedTask(fx, 't-linear');
  const retry = env.redispatchTask(fx.root, 't-linear', { expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coord-b', failureRootCause: 'retry needed' });
  assert.equal(retry.status, 'PASS', JSON.stringify(retry));
  assert.equal(retry.attempt, 2);
  const stop = env.escalateTask(fx.root, 't-linear', { reason: 'stop the current attempt', escalatedBy: 'coord-a' });
  assert.equal(stop.status, 'PASS', JSON.stringify(stop));
  const view = env.showEnvelope(fx.root, 't-linear').view;
  assert.equal(view.state, 'escalated');
  assert.equal(view.attempt, 2);
  assert.deepEqual(view.problems, [], 'the serialized pair must not leave redispatch-after-escalation');
  assert.deepEqual(view.notes, [], 'the lock must leave no foreign-file residue');
});

test('H04-D2: stop-first keeps the redispatch refusal honest', async (t) => {
  const fx = fixture(t);
  const { env } = await startedTask(fx, 't-stop-first');
  const stop = env.escalateTask(fx.root, 't-stop-first', { reason: 'safety stop wins first', escalatedBy: 'coord-a' });
  assert.equal(stop.status, 'PASS', JSON.stringify(stop));
  const retry = env.redispatchTask(fx.root, 't-stop-first', { expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coord-b' });
  assert.deepEqual({ status: retry.status, reason: retry.reason }, { status: 'FAIL', reason: 'task-escalated' });
  const verify = env.verifyTask(fx.root, 't-stop-first');
  assert.equal(verify.status, 'PASS', JSON.stringify(verify));
});

test('H04-D2: an invalid task id is rejected without ever touching a lock path', async (t) => {
  const fx = fixture(t);
  const lib = await import(LIB_URL);
  const bad = lib.escalateTask(fx.root, '../escape', { reason: 'nope', escalatedBy: 'coord' });
  assert.deepEqual({ status: bad.status, reason: bad.reason }, { status: 'FAIL', reason: 'invalid-task-id' });
  const envelopes = path.join(fx.git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim(), 'deepstack');
  assert.equal(fs.existsSync(path.join(envelopes, 'escape', '.task-op.lock')), false);
  assert.equal(fs.existsSync(path.join(fx.root, 'escape', '.task-op.lock')), false);
});
