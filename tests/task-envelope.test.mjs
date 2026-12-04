import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Counterexamples for the DS-01 task envelope and DS-02 takeover contract. Every rejected case
// asserts the specific reason: a non-zero exit alone would also pass on any unrelated error.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'task-envelope.mjs');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const BASE = 'a'.repeat(40);
const TREE_A = 'b'.repeat(40);
const TREE_B = 'c'.repeat(40);
const HEAD_B = 'd'.repeat(40);
const LATER = '2037-01-01T00:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-envelope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim(), tree: git(['rev-parse', 'HEAD^{tree}']).stdout.trim() };
}

function run(root, args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 30_000, env: { ...process.env, ...env },
  });
}

function envelope(root, args, env = {}) {
  const child = run(root, args, env);
  let body = null;
  try { body = JSON.parse(child.stdout); } catch { /* caller asserts on the raw result */ }
  return { child, body };
}

function createArgs(overrides = {}) {
  const values = {
    'task-id': 't-envelope', 'authority-kind': 'current', 'authority-ref': 'CURRENT.md',
    'authority-revision': 'rev-7', 'expected-revision': BASE, 'baseline-head': BASE,
    'authorization-ref': 'auth:manual-2026-12-01', 'authorization-expires-at': LATER,
    'dispatched-by': 'coordinator', ...overrides,
  };
  const args = ['create', '.'];
  for (const [key, value] of Object.entries(values)) args.push(`--${key}`, value);
  return args;
}

function rejected(name, outcome, reason, extra = {}) {
  assert.equal(outcome.body?.status, 'FAIL', `${name}: expected FAIL, got ${JSON.stringify(outcome.body)}`);
  assert.equal(outcome.body.reason, reason, `${name}: wrong reason`);
  for (const [key, value] of Object.entries(extra)) assert.deepEqual(outcome.body[key], value, `${name}: ${key}`);
  if (outcome.child) assert.notEqual(outcome.child.status, 0, `${name}: FAIL must exit non-zero`);
}

const dispatch = { taskId: 't-envelope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
  expectedRevision: BASE, baselineHeadSha: BASE, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator' };

test('envelope: duplicate dispatch is rejected, identical payload replays idempotently', (t) => {
  const fx = fixture(t);
  const first = envelope(fx.root, createArgs());
  assert.ok(first.body.status === 'PASS', JSON.stringify(first.body));
  assert.equal(first.body.attempt, 1);
  const replay = envelope(fx.root, createArgs());
  assert.ok(replay.body.status === 'PASS', JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  rejected('duplicate-dispatch', envelope(fx.root, createArgs({ 'expected-revision': TREE_A })), 'duplicate-dispatch');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.json')).length, 2, 'task.json + one dispatched event');
});

test('envelope: create validates inputs (scope whitespace, trailing dot) and usage exits 2', (t) => {
  const fx = fixture(t);
  rejected('bad-task-id', envelope(fx.root, ['create', '.', '--task-id', '.hidden']), 'invalid-task-id');
  rejected('trailing-dot-task-id', envelope(fx.root, createArgs({ 'task-id': 'win32.' })), 'invalid-task-id');
  rejected('bad-sha', envelope(fx.root, createArgs({ 'expected-revision': 'tooshort' })), 'invalid-expected-revision');
  rejected('no-authorization', envelope(fx.root, ['create', '.', '--task-id', 't2', '--authority-kind', 'goal',
    '--authority-ref', '.deepstack/goal.md', '--authority-revision', 'r1', '--expected-revision', BASE,
    '--baseline-head', BASE, '--dispatched-by', 'c']), 'invalid-authorization');
  const usage = run(fx.root, ['create', '.', '--task-id', 't3', '--bogus', 'x']);
  assert.equal(usage.status, 2);
});

test('envelope: claim fences attempt, revision, expiry, and duplicate owners', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  const claimed = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(claimed.status, 'PASS');
  const replay = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('missing-token-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: lease.id }) }, 'writer-token-required');
  rejected('second-owner', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: lease.id, writerToken: lease.token }) }, 'already-claimed', { owner: 'w1' });
  rejected('claim-revision-conflict', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: TREE_A, owner: 'w1', leaseId: lease.id, writerToken: lease.token }) }, 'revision-conflict');
  rejected('claim-zero-attempt', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 0, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }) }, 'invalid-attempt');
  rejected('claim-future-attempt', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }) }, 'unknown-attempt');
});

test('envelope: claim with expired authorization is rejected', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-expired', authorityKind: 'issue', authorityRef: '98', authorityRevision: 'i-1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    authorizationExpiresAt: '2020-01-01T00:00:00.000Z', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  rejected('authorization-expired', { body: envelopeLib.claimTask(fx.root, 't-expired', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }) }, 'authorization-expired');
});

test('envelope: receipt requires claim, live lease, evidence bound to the candidate tree, and CAS', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  const complete = (overrides = {}) => envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:reports/r1.json@' + TREE_B], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token, ...overrides,
  });
  rejected('complete-before-claim', { body: complete() }, 'illegal-transition', { state: 'dispatched' });
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  rejected('receipt-wrong-lease', { body: complete({ leaseId: '00000000-0000-4000-8000-000000000009' }) }, 'writer-lease-not-current');
  rejected('receipt-bad-lease-format', { body: complete({ leaseId: 'not-a-lease' }) }, 'invalid-lease-id');
  rejected('evidence-required', { body: complete({ evidenceRefs: [] }) }, 'evidence-required');
  rejected('evidence-format', { body: complete({ evidenceRefs: ['just-a-path'] }) }, 'invalid-evidence-ref');
  rejected('stale-evidence-at-receipt', { body: complete({ evidenceRefs: ['review:old.json@' + TREE_A] }) }, 'evidence-tree-mismatch');
  rejected('receipt-revision-conflict', { body: complete({ expectedRevision: TREE_A }) }, 'revision-conflict');
  rejected('completed-with-stop-reason', { body: complete({ stopReason: 'a note attached' }) }, 'stop-reason-only-for-stopped');
  const done = complete({ leaseId: lease.id });
  assert.equal(done.status, 'PASS');
  assert.equal(done.state, 'executed');
  rejected('handoff-after-receipt', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'changed my mind', workspaceClean: true, leaseReleased: true, leaseId: lease.id, writerToken: lease.token }) }, 'illegal-transition', { state: 'executed' });
  const replay = complete();
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('receipt-conflict', { body: complete({ nextStep: 'a different claim' }) }, 'receipt-conflict');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('terminal.json')).length, 1, 'replay must not duplicate the terminal event');
});

test('envelope: takeover after handoff fences the old attempt and lease identity reuse', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const first = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id, writerToken: first.token }).status, 'PASS');
  rejected('handoff-dirty-no-ref', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false, leaseReleased: true, leaseId: first.id, writerToken: first.token }) }, 'reconciliation-incomplete');
  const handoff = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id, writerToken: first.token,
  });
  assert.equal(handoff.status, 'PASS');
  assert.equal(handoff.state, 'handed-off');
  const handoffReplay = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id, writerToken: first.token,
  });
  assert.equal(handoffReplay.status, 'PASS');
  assert.equal(handoffReplay.replayed, true);
  rejected('handoff-conflict', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'a different stop story', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id, writerToken: first.token }) }, 'handoff-conflict');
  // The lease layer enforces the declared release: the takeover lease cannot even be acquired while
  // the old writer still holds the only lease slot.
  assert.equal(releaseWriter(fx.root, first.token).status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
  }).status, 'PASS');
  rejected('released-writer-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id, writerToken: first.token }) }, 'writer-lease-not-held');
  rejected('released-writer-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: first.id, writerToken: first.token }) }, 'writer-lease-not-held');
  const takeover = acquireWriter(fx.root, 'w2');
  assert.equal(takeover.status, 'PASS');
  assert.notEqual(takeover.id, first.id, 're-acquired lease must be a fresh identity');
  rejected('old-attempt-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: takeover.id, writerToken: takeover.token }) }, 'stale-attempt');
  rejected('old-attempt-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: takeover.id, writerToken: takeover.token }) }, 'stale-attempt');
  rejected('stale-lease-id-with-live-token', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w1', leaseId: first.id, writerToken: takeover.token }) }, 'writer-lease-not-current');
  rejected('takeover-receipt-at-unclaimed-attempt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 2, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: takeover.id, writerToken: takeover.token }) }, 'illegal-transition', { state: 'dispatched' });
  const claimed = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w2', leaseId: takeover.id, writerToken: takeover.token });
  assert.equal(claimed.status, 'PASS');
  assert.equal(claimed.attempt, 2);
  // Even a live writer cannot reuse its own lease identity across attempts on the same task.
  assert.equal(envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 2, stopReason: 'testing single-use lease fence', workspaceClean: true,
    leaseReleased: false, leaseId: takeover.id, writerToken: takeover.token }).status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }).status, 'PASS');
  rejected('lease-reused', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 3, expectedRevision: BASE, owner: 'w2', leaseId: takeover.id, writerToken: takeover.token }) }, 'lease-reused');
});

test('envelope: redispatch requires a terminal previous attempt', async (t) => {
  const fx = fixture(t);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-live', authorityKind: 'external', authorityRef: 'ticket-42', authorityRevision: 'x-1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  // An identical re-send while the target attempt is dispatched is the documented retry contract.
  const retry = envelopeLib.redispatchTask(fx.root, 't-live', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' });
  assert.equal(retry.status, 'PASS', `identical retry must replay: ${JSON.stringify(retry)}`);
  assert.equal(retry.replayed, true);
  assert.equal(retry.attempt, 1, 'retry must not open a new attempt');
  rejected('redispatch-different-payload', { body: envelopeLib.redispatchTask(fx.root, 't-live', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', scopeRef: 'other-scope' }) }, 'dispatch-conflict');
  rejected('create-bad-scope', { body: envelopeLib.createTask(fx.root, {
    taskId: 't-scope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', scopeRef: '   ' }) }, 'invalid-scope');
});

test('envelope: verify detects stale candidate binding and forged create digests', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['ci:runs/1.json@' + TREE_B], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token,
  }).status, 'PASS');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-envelope').status, 'PASS');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-envelope', { expectedTreeSha: TREE_B }).status, 'PASS');
  rejected('stale-candidate', { body: envelopeLib.verifyTask(fx.root, 't-envelope', { expectedTreeSha: TREE_A }) }, 'stale-candidate');
  // Defense in depth: even a hand-edited receipt that stays schema-valid cannot pass verify with
  // evidence bound to another tree than the recorded candidate.
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  const terminalPath = path.join(dir, '1.terminal.json');
  const forged = JSON.parse(fs.readFileSync(terminalPath, 'utf8'));
  forged.candidateTreeSha = TREE_A;
  fs.writeFileSync(terminalPath, JSON.stringify(forged));
  rejected('stale-evidence', { body: envelopeLib.verifyTask(fx.root, 't-envelope') }, 'stale-evidence');
  const headerPath = path.join(dir, 'task.json');
  const forgedHeader = JSON.parse(fs.readFileSync(headerPath, 'utf8'));
  forgedHeader.createPayloadDigest = 'f'.repeat(64);
  fs.writeFileSync(headerPath, JSON.stringify(forgedHeader));
  rejected('create-mismatch', { body: envelopeLib.verifyTask(fx.root, 't-envelope') }, 'create-mismatch');
});

test('envelope: a digest-forged header is not accepted as a replay identity', async (t) => {
  const fx = fixture(t);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  const headerPath = path.join(dir, 'task.json');
  const broken = JSON.parse(fs.readFileSync(headerPath, 'utf8'));
  broken.authority.ref = '   ';
  fs.writeFileSync(headerPath, JSON.stringify(broken));
  const replay = envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head });
  assert.equal(replay.status, 'UNKNOWN', 'digest equality alone must not validate a replay');
  assert.equal(replay.reason, 'task-header-invalid');
});

test('envelope: foreign corruption under exclusive names fails closed for mutations and humans clean up', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-crash', authorityKind: 'goal', authorityRef: '.deepstack/goal.md', authorityRevision: 'g-3',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-crash');
  fs.writeFileSync(path.join(dir, '1.claimed.json'), '{"schema":1,"attempt":1,"class":"clai');
  const shown = envelope(fx.root, ['show', '.', '--task-id', 't-crash']);
  assert.equal(shown.body.view.state, 'dispatched', 'corrupt content must be invisible to the fold');
  assert.ok(shown.body.view.notes.some((note) => note.startsWith('corrupt-event:')), 'corruption must be reported');
  const lease = acquireWriter(fx.root, 'w1');
  const blocked = envelopeLib.claimTask(fx.root, 't-crash', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(blocked.status, 'UNKNOWN', 'mutation must fail closed on a polluted name');
  // The guard fires at READ time now and names the polluted file, instead of the append path's
  // generic event-corrupt: both are UNKNOWN, the new reason is diagnosable.
  assert.equal(blocked.reason, 'envelope-corrupt:corrupt-event:1');
  // verify now FAILS on the structural violation instead of UNKNOWN-with-notes: a tampered event
  // is a broken envelope, not merely an unusual one (docs: structural violations make verify FAIL).
  const verified = envelopeLib.verifyTask(fx.root, 't-crash');
  assert.equal(verified.status, 'FAIL');
  assert.ok(verified.problems.some((problem) => problem.startsWith('corrupt-event:')), JSON.stringify(verified));
  // Human cleanup (simulated: only a person may remove envelope state) restores the flow.
  fs.unlinkSync(path.join(dir, '1.claimed.json'));
  const claimed = envelopeLib.claimTask(fx.root, 't-crash', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(claimed.status, 'PASS');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-crash').status, 'PASS');
});

test('envelope: structural forgery (unterminal redispatch) fails closed for mutations', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-forged', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-forged');
  // A schema-valid but protocol-illegal event: attempt 2 dispatched while attempt 1 never finished.
  fs.writeFileSync(path.join(dir, '2.dispatched.json'), JSON.stringify({
    schema: 1, attempt: 2, class: 'dispatched', at: LATER,
    authority: { kind: 'current', ref: 'CURRENT.md', revision: 'r' },
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    authorizationExpiresAt: null, scopeRef: null, dispatchedBy: 'coordinator',
  }));
  const verdict = envelopeLib.verifyTask(fx.root, 't-forged');
  assert.equal(verdict.status, 'FAIL');
  assert.equal(verdict.reason, 'redispatch-without-terminal:1');
  const lease = acquireWriter(fx.root, 'w1');
  const mutation = envelopeLib.claimTask(fx.root, 't-forged', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(mutation.status, 'UNKNOWN', 'mutations refuse a corrupt envelope');
  assert.match(mutation.reason, /^envelope-corrupt:/);
});

test('envelope: real concurrent claims and receipts elect exactly one winner per name', async (t) => {
  const fx = fixture(t);
  const envelopeLib = await import(LIB_URL);
  const { acquireWriter } = await import(LEASE_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-race', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const driver = path.join(fx.root, `driver-${process.pid}.mjs`);
  fs.writeFileSync(driver, `
    import { claimTask, completeTask, handoffTask } from ${JSON.stringify(LIB_URL)};
    const [repo, taskId, op, leaseId, arg] = process.argv.slice(2);
    const writerToken = process.env.DEEPSTACK_WRITER_TOKEN;
    const base = { attempt: 1, expectedRevision: ${JSON.stringify(BASE)}, writerToken };
    const result = op === 'claim'
      ? await claimTask(repo, taskId, { ...base, owner: 'w', leaseId })
      : op === 'complete'
        ? await completeTask(repo, taskId, { ...base, leaseId, candidateHeadSha: ${JSON.stringify(HEAD_B)},
            candidateTreeSha: arg, evidenceRefs: ['review:r@' + arg], resultStatus: 'completed' })
        : await handoffTask(repo, taskId, { ...base, leaseId, stopReason: 'handing off mid-flight',
            workspaceClean: true, leaseReleased: false });
    console.log(JSON.stringify(result));
  `);
  t.after(() => { try { fs.unlinkSync(driver); } catch { /* already gone */ } });
  // True contention: all six children run at the same time (spawn, not sequential spawnSync).
  // A watchdog kill keeps a wedged driver from stalling the whole suite until its job timeout.
  const lease = acquireWriter(fx.root, 'w');
  assert.equal(lease.status, 'PASS');
  const concurrent = (ops) => Promise.all(ops.map(([op, leaseId, arg]) => new Promise((resolve, rejectTimer) => {
    const child = spawn(process.execPath, [driver, '.', 't-race', op, leaseId, arg],
      { cwd: fx.root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DEEPSTACK_WRITER_TOKEN: lease.token } });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectTimer(new Error(`driver ${op} exceeded 30s`)); }, 30_000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out)); } catch (error) { rejectTimer(error); }
    });
  })));
  // All contenders present the SAME live lease and owner (a retrying client): the exclusive claim
  // NAME arbitrates, and identical retries are idempotent replays — exactly one of them writes.
  const claims = await concurrent(Array.from({ length: 6 }, () => ['claim', lease.id, TREE_A]));
  const writers = claims.filter((result) => result.status === 'PASS' && result.replayed !== true);
  const replays = claims.filter((result) => result.status === 'PASS' && result.replayed === true);
  assert.equal(writers.length, 1, 'exactly one contender writes the claim event');
  assert.equal(replays.length, 5, 'identical retries are idempotent replays');
  assert.equal(fs.readdirSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-race')).filter((name) => name.endsWith('claimed.json')).length, 1,
    'a replay must not duplicate the claim event');
  // A contender with a DIFFERENT payload for the same name loses outright.
  const conflicting = await concurrent([['claim', lease.id, TREE_A]]);
  assert.equal(conflicting[0].status, 'PASS');
  assert.equal(conflicting[0].replayed, true);
  // The winner of the claim race is nondeterministic; terminal contenders must present ITS lease id.
  const winnerLease = JSON.parse(spawnSync(process.execPath, [SCRIPT, 'show', '.', '--task-id', 't-race'], {
    cwd: fx.root, encoding: 'utf8', shell: false, timeout: 30_000 }).stdout).view.leaseId;
  // The claim winner and the handoff claimant contend for the same single terminal name.
  const terminals = await concurrent([
    ...[0, 1, 2].map(() => ['complete', winnerLease, TREE_B]),
    ...[0, 1].map(() => ['handoff', winnerLease, TREE_A]),
  ]);
  // Identical losers legitimately replay (PASS + replayed). A loser of the contending kind either
  // lost the link race while the state was still claimed (terminal-conflict) or read the view after
  // the winner published (illegal-transition) — both are honest protocol outcomes.
  const terminalPasses = terminals.filter((result) => result.status === 'PASS');
  const terminalKind = terminalPasses[0]?.state === 'executed' ? 'executed' : 'handoff';
  assert.ok(terminalPasses.length >= 2 && terminalPasses.length <= 3,
    `one winner plus identical replays: ${JSON.stringify(terminals)}`);
  const terminalLosers = terminals.filter((result) => result.status === 'FAIL');
  assert.equal(terminalPasses.length + terminalLosers.length, terminals.length, 'every contender resolved');
  assert.ok(terminalLosers.every((result) => ['terminal-conflict', 'illegal-transition'].includes(result.reason)),
    `loser reasons: ${JSON.stringify(terminalLosers.map((result) => result.reason))}`);
  const shown = envelope(fx.root, ['show', '.', '--task-id', 't-race']);
  assert.equal(shown.body.view.state, terminalKind === 'executed' ? 'executed' : 'handed-off',
    `terminal state recorded: ${shown.body.view.state}`);
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-race');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.claimed.json')).length, 1);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.terminal.json')).length, 1);
});

test('envelope: the writer token is never written into the envelope', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-secret', baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-secret', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-secret', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token,
  }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-secret');
  for (const name of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.ok(!text.includes(lease.token), `${name} must not contain the writer token`);
    assert.ok(!text.includes(lease.token.slice(0, 8)), `${name} must not contain a token prefix`);
  }
});

test('envelope: state is shared across linked worktrees via the git common dir', (t) => {
  const fx = fixture(t);
  const worktree = path.join(fx.root, `wt-${process.pid}`);
  const added = fx.git(['worktree', 'add', worktree, 'HEAD']);
  assert.equal(added.status, 0, added.stderr);
  try {
    const created = run(worktree, createArgs());
    assert.equal(JSON.parse(created.stdout).status, 'PASS', 'create from the worktree must land in the common dir');
    const shown = envelope(fx.root, ['show', '.', '--task-id', 't-envelope']);
    assert.equal(shown.body.status, 'PASS');
    assert.equal(shown.body.view.attempt, 1);
    assert.equal(shown.body.view.state, 'dispatched');
  } finally {
    fx.git(['worktree', 'remove', '--force', worktree]);
  }
});

test('envelope: executor CLI commands require the live lease via the environment token', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  assert.equal(JSON.parse(run(fx.root, createArgs()).stdout).status, 'PASS');
  const claimArgs = ['claim', '.', '--task-id', 't-envelope', '--attempt', '1', '--expected-revision', BASE, '--owner', 'w1'];
  rejected('cli-claim-without-lease', envelope(fx.root, claimArgs, { DEEPSTACK_WRITER_TOKEN: '00000000-0000-4000-8000-000000000009' }), 'writer-lease-not-held');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, claimArgs, { DEEPSTACK_WRITER_TOKEN: lease.token }).stdout).status, 'PASS');
  // A receipt without a live lease must be rejected at the CLI layer too (revoked writer scenario).
  const completeArgs = ['complete', '.', '--task-id', 't-envelope', '--attempt', '1', '--expected-revision', BASE,
    '--candidate-head', HEAD_B, '--candidate-tree', TREE_B, '--evidence-ref', `review:r@${TREE_B}`];
  rejected('cli-complete-without-token', envelope(fx.root, completeArgs, {}), 'writer-lease-not-held');
  assert.equal(JSON.parse(run(fx.root, completeArgs, { DEEPSTACK_WRITER_TOKEN: lease.token }).stdout).status, 'PASS');
});

test('envelope: full dispatch→handoff→redispatch→receipt flow through the script verifies clean', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const first = acquireWriter(fx.root, 'w1');
  assert.equal(first.status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, createArgs()).stdout).status, 'PASS');
  const claimed = run(fx.root, ['claim', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--owner', 'w1'], { DEEPSTACK_WRITER_TOKEN: first.token });
  assert.equal(JSON.parse(claimed.stdout).status, 'PASS');
  const handed = run(fx.root, ['handoff', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--stop-reason', 'context budget exhausted', '--workspace-clean', 'true', '--lease-released', 'false'],
  { DEEPSTACK_WRITER_TOKEN: first.token });
  assert.equal(JSON.parse(handed.stdout).status, 'PASS');
  assert.equal(releaseWriter(fx.root, first.token).status, 'PASS');
  const redispatched = run(fx.root, ['redispatch', '.', '--task-id', 't-envelope',
    '--expected-revision', BASE, '--baseline-head', fx.head, '--dispatched-by', 'coordinator']);
  assert.equal(JSON.parse(redispatched.stdout).status, 'PASS');
  assert.equal(JSON.parse(redispatched.stdout).attempt, 2);
  const second = acquireWriter(fx.root, 'w2');
  const claimed2 = run(fx.root, ['claim', '.', '--task-id', 't-envelope', '--attempt', '2',
    '--expected-revision', BASE, '--owner', 'w2'], { DEEPSTACK_WRITER_TOKEN: second.token });
  assert.equal(JSON.parse(claimed2.stdout).status, 'PASS');
  const done = run(fx.root, ['complete', '.', '--task-id', 't-envelope', '--attempt', '2',
    '--expected-revision', BASE, '--candidate-head', fx.head, '--candidate-tree', fx.tree,
    '--evidence-ref', `check:local/verify.out@${fx.tree}`, '--next-step', 'independent review'],
  { DEEPSTACK_WRITER_TOKEN: second.token });
  assert.equal(JSON.parse(done.stdout).status, 'PASS');
  const verdict = run(fx.root, ['verify', '.', '--task-id', 't-envelope', '--expected-tree', fx.tree]);
  assert.equal(JSON.parse(verdict.stdout).status, 'PASS');
  assert.equal(verdict.status, 0);
});

// -- DS-03: EXECUTED → VERIFIED → REVIEWED (ACCEPTED stays a human decision) ------------------

test('evidence: verification requires a receipt bound to the candidate tree', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  rejected('verify-before-receipt', { body: envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`], verifiedBy: 'verifier' }) }, 'receipt-required', { state: 'claimed' });
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  rejected('verification-wrong-tree', { body: envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:old@${TREE_A}`], verifiedBy: 'verifier' }) }, 'evidence-tree-mismatch');
  rejected('verification-no-evidence', { body: envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [], verifiedBy: 'verifier' }) }, 'evidence-required');
  const verified = envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`, `check:verify.out@${TREE_B}`], verifiedBy: 'verifier' });
  assert.equal(verified.status, 'PASS');
  assert.equal(verified.state, 'verified');
  const replay = envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`, `check:verify.out@${TREE_B}`], verifiedBy: 'verifier' });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
});

test('evidence: self-review and unknown identity never reach REVIEWED, separate sessions do', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  // An attempt carries exactly one review slot: each independence scenario gets its own task.
  const ladder = async (taskId) => {
    assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId, baselineHeadSha: fx.head }).status, 'PASS');
    const lease = acquireWriter(fx.root, `w-${taskId}`);
    assert.equal(lease.status, 'PASS');
    assert.equal(envelopeLib.claimTask(fx.root, taskId, { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, taskId, {
      attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
      evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.recordVerification(fx.root, taskId, {
      attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
    assert.equal((await import(LEASE_URL)).releaseWriter(fx.root, lease.token).status, 'PASS');
    return envelopeLib;
  };
  rejected('review-before-verification', { body: envelopeLib.recordReview(fx.root, 't-missing', {
    attempt: 1, reviewRef: `review:r@${TREE_B}`, independence: 'unknown', adjudication: 'no-blockers', recordedBy: 'c' }) }, 'task-not-found');
  await ladder('t-same');
  const sameSession = envelopeLib.recordReview(fx.root, 't-same', {
    attempt: 1, reviewRef: `review:report@${TREE_B}`, independence: 'same-session',
    adjudication: 'no-blockers', recordedBy: 'coordinator',
    reviewer: { sessionId: 'sess-1', model: 'model-a' }, executor: { sessionId: 'sess-1', model: 'model-a' } });
  assert.equal(sameSession.status, 'PASS');
  assert.equal(sameSession.state, 'verified', 'same-session review is recorded but does not advance');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-same').view.state, 'verified');
  await ladder('t-unknown');
  const unknownIdentity = envelopeLib.recordReview(fx.root, 't-unknown', {
    attempt: 1, reviewRef: `review:report@${TREE_B}`, independence: 'unknown', adjudication: 'no-blockers',
    recordedBy: 'coordinator', reviewer: {}, executor: {} });
  assert.equal(unknownIdentity.status, 'PASS');
  assert.equal(unknownIdentity.state, 'verified', 'unknown identity is honest and stays at VERIFIED');
  await ladder('t-sep');
  const review = (overrides = {}) => envelopeLib.recordReview(fx.root, 't-sep', {
    attempt: 1, reviewRef: `review:report@${TREE_B}`, independence: 'separate-session',
    adjudication: 'no-blockers', recordedBy: 'coordinator', ...overrides });
  // A model-name difference alone is NOT independence: without attested distinct session ids the
  // protocol refuses to claim a separate session.
  rejected('independence-unsupported', { body: review({
    reviewer: { sessionId: null, model: 'model-a' }, executor: { sessionId: null, model: 'model-b' } }) }, 'independence-unsupported');
  rejected('stale-review-ref', { body: review({
    reviewer: { sessionId: 'sess-r' }, executor: { sessionId: 'sess-e' }, reviewRef: `review:r@${TREE_A}` }) }, 'evidence-tree-mismatch');
  const independent = review({ reviewer: { sessionId: 'sess-r', model: 'model-a' }, executor: { sessionId: 'sess-e', model: 'model-a' } });
  assert.equal(independent.status, 'PASS');
  assert.equal(independent.state, 'reviewed');
  assert.equal(independent.evidenceState, 'REVIEWED');
  const shown = envelopeLib.showEnvelope(fx.root, 't-sep');
  assert.equal(shown.view.state, 'reviewed');
  assert.equal(shown.view.evidenceState, 'REVIEWED');
  assert.equal(shown.view.review.independence, 'separate-session');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-sep').status, 'PASS');
});

test('evidence: a forged verified event with a foreign tree is flagged by verify', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  const forged = JSON.parse(fs.readFileSync(path.join(dir, '1.verified.json'), 'utf8'));
  forged.evidenceRefs = [`ci:run1@${TREE_A}`];
  fs.writeFileSync(path.join(dir, '1.verified.json'), JSON.stringify(forged));
  rejected('stale-verification', { body: envelopeLib.verifyTask(fx.root, 't-envelope') }, 'stale-verification');
});

// -- DS-04: bounded execution — suspend, escalate, circuit breakers ----------------------------

test('bounded: suspend waits without polling and resume restores the claim', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  rejected('suspend-bad-wait-on', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, waitOn: 'model-quota', waitRef: 'x', leaseId: lease.id, writerToken: lease.token }) }, 'invalid-wait-on');
  rejected('suspend-wrong-lease', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, waitOn: 'ci', waitRef: 'run-9', leaseId: 'ffffffff-ffff-4fff-8fff-000000000001', writerToken: lease.token }) }, 'writer-lease-not-current');
  const suspended = envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, waitOn: 'ci', waitRef: 'run-9', leaseId: lease.id, writerToken: lease.token });
  assert.equal(suspended.status, 'PASS');
  assert.equal(suspended.state, 'suspended');
  rejected('complete-while-suspended', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }) }, 'illegal-transition', { state: 'suspended' });
  const resumed = envelopeLib.resumeTask(fx.root, 't-envelope', { attempt: 1, leaseId: lease.id, writerToken: lease.token });
  assert.equal(resumed.status, 'PASS');
  assert.equal(resumed.state, 'claimed');
  const done = envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token });
  assert.equal(done.status, 'PASS');
  // A resume that already happened replays idempotently (the response may have been lost).
  const resumeReplay = envelopeLib.resumeTask(fx.root, 't-envelope', { attempt: 1, leaseId: lease.id, writerToken: lease.token });
  assert.equal(resumeReplay.status, 'PASS');
  assert.equal(resumeReplay.replayed, true);
  // A task that was never suspended cannot be resumed.
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-never', baselineHeadSha: fx.head }).status, 'PASS');
  rejected('resume-never-suspended', { body: envelopeLib.resumeTask(fx.root, 't-never', { attempt: 1, leaseId: lease.id, writerToken: lease.token }) }, 'not-suspended');
});

test('bounded: the same root cause hitting the rework cap stops the task', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-cap', authorityKind: 'issue', authorityRef: '98', authorityRevision: 'i1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: 2 }).status, 'PASS');
  const attempt = async (n, tree, cause) => {
    const lease = acquireWriter(fx.root, `w${n}`);
    assert.equal(lease.status, 'PASS', `attempt ${n} must acquire the lease slot`);
    assert.equal(envelopeLib.claimTask(fx.root, 't-cap', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-cap', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    // The executor gives the write slot back before the coordinator may hand the task to the next attempt.
    assert.equal((await import(LEASE_URL)).releaseWriter(fx.root, lease.token).status, 'PASS');
    if (!cause) return { status: 'PASS' };
    return envelopeLib.redispatchTask(fx.root, 't-cap', {
      expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: cause });
  };
  assert.equal((await attempt(1, TREE_A, 'flaky-e2e-suite')).status, 'PASS', 'first rework of the cause');
  assert.equal((await attempt(2, TREE_B, 'flaky-e2e-suite')).status, 'PASS', 'second rework of the cause');
  const third = await attempt(3, HEAD_B, 'flaky-e2e-suite');
  rejected('rework-cap-reached', { body: third }, 'rework-cap-reached', { cap: 2, occurrences: 2 });
  rejected('bad-root-cause', { body: envelopeLib.redispatchTask(fx.root, 't-cap', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: '   ' }) }, 'invalid-root-cause');
  // A different cause label does not buy another attempt once the GLOBAL rework budget is spent:
  // labels are not a budget (the per-cause bucket is an extra, earlier brake).
  const differentCause = envelopeLib.redispatchTask(fx.root, 't-cap', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'different-root-cause' });
  rejected('global-cap-blocks-new-cause', { body: differentCause }, 'rework-cap-reached', { cap: 2 });
  rejected('invalid-rework-cap', { body: envelopeLib.createTask(fx.root, {
    taskId: 't-cap2', authorityKind: 'issue', authorityRef: '99', authorityRevision: 'i1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: 99 }) }, 'invalid-rework-cap');
});

test('bounded: an unchanged candidate tree across attempts stops without another try', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-noprog', baselineHeadSha: fx.head }).status, 'PASS');
  const attempt = async (n, tree) => {
    const lease = acquireWriter(fx.root, `w${n}`);
    assert.equal(lease.status, 'PASS', `attempt ${n} must acquire the lease slot`);
    assert.equal(envelopeLib.claimTask(fx.root, 't-noprog', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-noprog', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal((await import(LEASE_URL)).releaseWriter(fx.root, lease.token).status, 'PASS');
  };
  await attempt(1, TREE_A);
  const rd2 = envelopeLib.redispatchTask(fx.root, 't-noprog', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'cause-1' });
  assert.equal(rd2.status, 'PASS');
  await attempt(2, TREE_A);
  const shown = envelopeLib.showEnvelope(fx.root, 't-noprog');
  assert.equal(shown.view.noProgressStreak, 2, 'two attempts produced the identical candidate tree');
  rejected('no-progress-cap-reached', { body: envelopeLib.redispatchTask(fx.root, 't-noprog', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'cause-1' }) }, 'no-progress-cap-reached', { streak: 2, cap: 2 });
  assert.equal(envelopeLib.escalateTask(fx.root, 't-noprog', {
    reason: 'no candidate change after two attempts', escalatedBy: 'coordinator' }).status, 'PASS');
  const shown2 = envelopeLib.showEnvelope(fx.root, 't-noprog');
  assert.equal(shown2.view.state, 'escalated');
  rejected('redispatch-after-escalate', { body: envelopeLib.redispatchTask(fx.root, 't-noprog', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }) }, 'task-escalated');
  const escalateReplay = envelopeLib.escalateTask(fx.root, 't-noprog', {
    reason: 'no candidate change after two attempts', escalatedBy: 'coordinator' });
  assert.equal(escalateReplay.status, 'PASS');
  assert.equal(escalateReplay.replayed, true);
});

test('bounded: the CLI ladder reaches REVIEWED and the circuit breakers hold end to end', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(JSON.parse(run(fx.root, [...createArgs(), '--rework-cap', '2']).stdout).status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, ['claim', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--owner', 'w1'], { DEEPSTACK_WRITER_TOKEN: lease.token }).stdout).status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, ['complete', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--candidate-head', fx.head, '--candidate-tree', fx.tree,
    '--evidence-ref', `check:local@${fx.tree}`], { DEEPSTACK_WRITER_TOKEN: lease.token }).stdout).status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, ['record-verified', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--evidence-ref', `ci:run@${fx.tree}`, '--verified-by', 'verifier']).stdout).status, 'PASS');
  // Model names alone cannot claim a separate session through the CLI either.
  const unsupported = run(fx.root, ['record-review', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--review-ref', `review:rpt@${fx.tree}`, '--independence', 'separate-session', '--adjudication', 'no-blockers',
    '--recorded-by', 'coordinator', '--reviewer-model', 'm1', '--executor-model', 'm2']);
  rejected('cli-independence-unsupported', { body: JSON.parse(unsupported.stdout), child: unsupported }, 'independence-unsupported');
  const reviewed = run(fx.root, ['record-review', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--review-ref', `review:rpt@${fx.tree}`, '--independence', 'separate-session', '--adjudication', 'no-blockers',
    '--recorded-by', 'coordinator', '--reviewer-session-id', 'sr1', '--executor-session-id', 'se1']);
  assert.equal(JSON.parse(reviewed.stdout).evidenceState, 'REVIEWED');
  const verdict = run(fx.root, ['verify', '.', '--task-id', 't-envelope']);
  assert.equal(JSON.parse(verdict.stdout).status, 'PASS');
});

test('bounded: root-cause variants and cause-less reworks all count toward the cap', async (t) => {
  const fx = fixture(t);
  const leaseLib = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-variants', authorityKind: 'issue', authorityRef: '98', authorityRevision: 'i1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: 2 }).status, 'PASS');
  const attempt = async (n, tree, cause) => {
    const lease = leaseLib.acquireWriter(fx.root, `w${n}`);
    assert.equal(lease.status, 'PASS');
    assert.equal(envelopeLib.claimTask(fx.root, 't-variants', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-variants', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, lease.token).status, 'PASS');
    if (cause === undefined) return { status: 'PASS' };
    return envelopeLib.redispatchTask(fx.root, 't-variants', {
      expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: cause });
  };
  // Casing, spacing and punctuation drift is the same root cause.
  assert.equal((await attempt(1, TREE_A, 'Flaky E2E Suite!')).status, 'PASS');
  assert.equal((await attempt(2, TREE_B, 'flaky  e2e  suite.')).status, 'PASS');
  rejected('variant-cap-reached', { body: await attempt(3, HEAD_B, 'FLAKY-E2E-SUITE') }, 'rework-cap-reached');
  // A rephrased cause at the cap on a NEW dispatch target stays honestly blocked.
  rejected('rephrased-new-dispatch-blocked', { body: envelopeLib.redispatchTask(fx.root, 't-variants', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'flaky-e2e-suite' }) }, 'rework-cap-reached');
  // Omitting the reason is its own root-cause class and cannot dodge the cap either.
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-variants').view.rootCauses.filter((c) => c === 'flaky-e2e-suite').length, 2);
  const causeLessTask = 't-causeless';
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: causeLessTask, authorityKind: 'issue', authorityRef: '99', authorityRevision: 'i1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: 2 }).status, 'PASS');
  const causeless = async (n, tree) => {
    const lease = leaseLib.acquireWriter(fx.root, `c${n}`);
    assert.equal(lease.status, 'PASS');
    assert.equal(envelopeLib.claimTask(fx.root, causeLessTask, { attempt: n, expectedRevision: BASE, owner: `c${n}`, leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, causeLessTask, {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, lease.token).status, 'PASS');
    return envelopeLib.redispatchTask(fx.root, causeLessTask, {
      expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' });
  };
  const firstRd = await causeless(1, TREE_A);
  assert.equal(firstRd.status, 'PASS', 'first cause-less rework');
  // Lost-response retry while the target attempt sits unclaimed: exact same payload → replay.
  const retry = envelopeLib.redispatchTask(fx.root, causeLessTask, {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' });
  assert.equal(retry.status, 'PASS', `retry must replay: ${JSON.stringify(retry)}`);
  assert.equal(retry.replayed, true);
  assert.equal(retry.attempt, 2, 'retry must not open a new attempt');
  assert.equal((await causeless(2, TREE_B)).status, 'PASS', 'second cause-less rework');
  rejected('cause-less-cap-reached', { body: await causeless(3, HEAD_B) }, 'rework-cap-reached', { cap: 2 });
});

test('bounded: forged independence claims and orphan suspensions fail verification', async (t) => {
  const fx = fixture(t);
  const leaseLib = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-forge2', baselineHeadSha: fx.head }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-forge2');
  // Schema-valid but self-inconsistent: separate-session with identical session ids.
  fs.writeFileSync(path.join(dir, '1.claimed.json'), JSON.stringify({
    schema: 1, attempt: 1, class: 'claimed', at: LATER, owner: 'w1',
    leaseId: '00000000-0000-4000-8000-000000000001' }));
  fs.writeFileSync(path.join(dir, '1.terminal.json'), JSON.stringify({
    schema: 1, attempt: 1, class: 'terminal', at: LATER, terminal: 'executed',
    candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`review:r@${TREE_B}`], resultStatus: 'completed', nextStep: null, stopReason: null }));
  fs.writeFileSync(path.join(dir, '1.verified.json'), JSON.stringify({
    schema: 1, attempt: 1, class: 'verified', at: LATER, verifiedBy: 'verifier',
    evidenceRefs: [`ci:run@${TREE_B}`] }));
  fs.writeFileSync(path.join(dir, '1.reviewed.json'), JSON.stringify({
    schema: 1, attempt: 1, class: 'reviewed', at: LATER, reviewRef: `review:rpt@${TREE_B}`,
    independence: 'separate-session', adjudication: 'no-blockers', recordedBy: 'coordinator',
    reviewer: { sessionId: 'same', model: null, hostId: null },
    executor: { sessionId: 'same', model: null, hostId: null } }));
  const verdict = envelopeLib.verifyTask(fx.root, 't-forge2');
  assert.equal(verdict.status, 'FAIL');
  assert.equal(verdict.reason, 'independence-unattested:1');
  const shown = envelopeLib.showEnvelope(fx.root, 't-forge2');
  assert.equal(shown.view.state, 'verified', 'the fold must not grant REVIEWED from an unattested claim');
  // An orphan suspension on a dispatched attempt without any claim is structural too.
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-forge3', baselineHeadSha: fx.head }).status, 'PASS');
  fs.writeFileSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-forge3', '1.suspended.json'),
    JSON.stringify({ schema: 1, attempt: 1, class: 'suspended', at: LATER, waitOn: 'ci', waitRef: 'run-1' }));
  const verdict2 = envelopeLib.verifyTask(fx.root, 't-forge3');
  assert.equal(verdict2.status, 'FAIL');
  assert.equal(verdict2.reason, 'suspended-without-claim:1');
});

test('identity: caller-declared session ids are recorded as DECLARED, never as verified credentials', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
  // Before any review: a required reviewer is missing, so acceptance must NOT be ready.
  const before = envelopeLib.showEnvelope(fx.root, 't-envelope');
  assert.equal(before.view.evidenceState, 'VERIFIED');
  assert.equal(before.view.acceptance.requiresIndependentReview, true);
  assert.equal(before.view.acceptance.reviewRecorded, false, 'no review is recorded without an independent review');
  assert.match(before.view.acceptance.basis, /no independent review recorded/);

  const reviewed = envelopeLib.recordReview(fx.root, 't-envelope', {
    attempt: 1, reviewRef: `review:r@${TREE_B}`, independence: 'separate-session',
    adjudication: 'no-blockers', recordedBy: 'coordinator',
    reviewer: { sessionId: 'declared-r' }, executor: { sessionId: 'declared-e' } });
  assert.equal(reviewed.status, 'PASS');
  const after = envelopeLib.showEnvelope(fx.root, 't-envelope');
  assert.equal(after.view.state, 'reviewed');
  assert.equal(after.view.review.identityTrust, 'caller-declared',
    'a caller-supplied session pair must never read as a verified credential');
  assert.match(after.view.review.identityNote, /cannot attest/);
  assert.equal(after.view.acceptance.reviewRecorded, true);
  assert.equal(after.view.acceptance.identityTrust, 'caller-declared',
    'the trust level travels with the flag — a bare boolean could be read as verified independence');
  assert.match(after.view.acceptance.basis, /caller-declared, not attested/);

  // The verify projection must carry the same honesty markers.
  const verdict = envelopeLib.verifyTask(fx.root, 't-envelope');
  assert.equal(verdict.status, 'PASS');
  assert.equal(verdict.evidenceState, 'REVIEWED');
  assert.equal(verdict.identityTrust, 'caller-declared');
  assert.equal(verdict.acceptance.reviewRecorded, true);
  assert.equal(verdict.acceptance.identityTrust, 'caller-declared');
});


test('bounded: the global rework budget cannot be diluted by cause labels', async (t) => {
  const fx = fixture(t);
  const leaseLib = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  const create = (taskId, cap) => envelopeLib.createTask(fx.root, {
    taskId, authorityKind: 'issue', authorityRef: '98', authorityRevision: 'i1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: cap });
  const run = async (taskId, causes) => {
    for (const [index, cause] of causes.entries()) {
      const attempt = index + 1;
      const lease = leaseLib.acquireWriter(fx.root, `w-${taskId}-${attempt}`);
      assert.equal(lease.status, 'PASS');
      const claimed = envelopeLib.claimTask(fx.root, taskId, {
        attempt, expectedRevision: BASE, owner: `w-${attempt}`, leaseId: lease.id, writerToken: lease.token });
      assert.equal(claimed.status, 'PASS');
      // Distinct candidate trees per attempt: the no-progress brake must not preempt the
      // rework budget this test isolates.
      const tree = `${attempt}`.repeat(40);
      assert.equal(envelopeLib.completeTask(fx.root, taskId, {
        attempt, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
        evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
      assert.equal(leaseLib.releaseWriter(fx.root, lease.token).status, 'PASS');
      const next = envelopeLib.redispatchTask(fx.root, taskId, {
        expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
        failureRootCause: cause === null ? undefined : cause });
      if (next.status !== 'PASS') return next;
    }
    return { status: 'PASS' };
  };
  // Alternating a named cause and a cause-less rework must not double the budget.
  assert.equal(create('t-alt', 2).status, 'PASS');
  const alternating = await run('t-alt', ['cause-a', null, 'cause-a']);
  rejected('alternating-cap', { body: alternating }, 'rework-cap-reached');
  // Numbering the cause ("cause 1", "cause 2", ...) must not defeat the cap either.
  assert.equal(create('t-numbered', 2).status, 'PASS');
  const numbered = await run('t-numbered', ['cause 1', 'cause 2', 'cause 3']);
  rejected('numbered-cap', { body: numbered }, 'rework-cap-reached');
  // Non-ASCII causes keep their own identity and never collide with "no cause".
  assert.equal(create('t-cn', 2).status, 'PASS');
  const chinese = await run('t-cn', ['测试失败', '编译错误']);
  assert.equal(chinese.status, 'PASS', 'two distinct Chinese causes are two buckets');
  const view = envelopeLib.showEnvelope(fx.root, 't-cn').view;
  assert.deepEqual(view.rootCauses.sort(), ['测试失败'.toLowerCase(), '编译错误'.toLowerCase()].sort());
  assert.ok(view.rootCauses.every((cause) => cause.length > 0), 'a declared cause must not collapse to the empty bucket');
});

test('bounded: a takeover in the middle does not reset the no-progress streak', async (t) => {
  const fx = fixture(t);
  const leaseLib = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, taskId: 't-streak', baselineHeadSha: fx.head }).status, 'PASS');
  // attempt 1: a handoff (takeover) — not a progress event.
  const w1 = leaseLib.acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-streak', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: w1.id, writerToken: w1.token }).status, 'PASS');
  assert.equal(envelopeLib.handoffTask(fx.root, 't-streak', {
    attempt: 1, stopReason: 'takeover', workspaceClean: true, leaseReleased: true, leaseId: w1.id, writerToken: w1.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, w1.token).status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 't-streak', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'cause-1' }).status, 'PASS');
  // attempts 2 and 3 produce the IDENTICAL candidate tree (each attempt needs its own dispatch).
  for (const attempt of [2, 3]) {
    if (attempt > 2) {
      assert.equal(envelopeLib.redispatchTask(fx.root, 't-streak', {
        expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
        failureRootCause: `cause-${attempt}` }).status, 'PASS');
    }
    const lease = leaseLib.acquireWriter(fx.root, `w${attempt}`);
    assert.equal(lease.status, 'PASS');
    assert.equal(envelopeLib.claimTask(fx.root, 't-streak', { attempt, expectedRevision: BASE, owner: `w${attempt}`, leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-streak', {
      attempt, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_A,
      evidenceRefs: [`check:c@${TREE_A}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, lease.token).status, 'PASS');
  }
  const view = envelopeLib.showEnvelope(fx.root, 't-streak').view;
  assert.equal(view.noProgressStreak, 2, 'the takeover must not zero the streak of identical candidates');
  const blocked = envelopeLib.redispatchTask(fx.root, 't-streak', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'cause-2' });
  rejected('no-progress-cap-after-takeover', { body: blocked }, 'no-progress-cap-reached');
});


test('idempotency: suspend and escalate replays compare against the STORED event', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  const suspended = envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, waitOn: 'ci', waitRef: 'gh/run/1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(suspended.status, 'PASS');
  // The same request replays; a DIFFERENT wait reason must be a conflict, not a silent replay.
  const replay = envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, waitOn: 'ci', waitRef: 'gh/run/1', leaseId: lease.id, writerToken: lease.token });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('suspend-conflict', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, waitOn: 'ci', waitRef: 'gh/run/2', leaseId: lease.id, writerToken: lease.token }) }, 'suspend-conflict');
  // The stored wait reference must be unchanged.
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.suspension.waitRef, 'gh/run/1');

  const escalated = envelopeLib.escalateTask(fx.root, 't-envelope', { reason: 'stuck beyond the cap', escalatedBy: 'coordinator' });
  assert.equal(escalated.status, 'PASS');
  const escalateReplay = envelopeLib.escalateTask(fx.root, 't-envelope', { reason: 'stuck beyond the cap', escalatedBy: 'coordinator' });
  assert.equal(escalateReplay.status, 'PASS');
  assert.equal(escalateReplay.replayed, true);
  rejected('escalation-conflict', { body: envelopeLib.escalateTask(fx.root, 't-envelope', {
    reason: 'a different story', escalatedBy: 'coordinator' }) }, 'escalation-conflict');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.escalation.reason, 'stuck beyond the cap');
});

test('lease: a released or fabricated lease cannot drive an attempt through the lib', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  // Missing or forged credentials cannot claim.
  rejected('missing-token-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'attacker',
    leaseId: '11111111-2222-4333-8444-555555555555' }) }, 'writer-token-required');
  rejected('forged-token-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'attacker',
    leaseId: lease.id, writerToken: '11111111-2222-4333-8444-555555555555' }) }, 'writer-lease-not-held');
  rejected('mismatched-lease-id-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'attacker',
    leaseId: '11111111-2222-4333-8444-555555555555', writerToken: lease.token }) }, 'writer-lease-not-current');
  // A real claim, then the lease is released: the revoked writer must not be able to complete.
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  rejected('revoked-lease-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }) }, 'writer-lease-not-held');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.state, 'claimed',
    'no receipt may be recorded by a revoked writer');
});


test('review: a rework-required verdict opens the rework path instead of dead-ending', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
  const review = envelopeLib.recordReview(fx.root, 't-envelope', {
    attempt: 1, reviewRef: `review:r@${TREE_B}`, independence: 'separate-session',
    adjudication: 'rework-required', recordedBy: 'coordinator',
    reviewer: { sessionId: 'sr' }, executor: { sessionId: 'se' } });
  assert.equal(review.status, 'PASS');
  assert.equal(review.state, 'verified', 'a rework verdict does not advance to REVIEWED');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.acceptance.reviewRecorded, false,
    'a rework verdict is not an acceptance-ready review');
  // The verdict explicitly asks for rework, so the next attempt may be dispatched.
  const next = envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
    failureRootCause: 'review requested rework' });
  assert.equal(next.status, 'PASS', `the rework verdict must open a path: ${JSON.stringify(next)}`);
  assert.equal(next.attempt, 2);
});


test('lease: a forged lock file cannot impersonate a live lease', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  // Re-create the lock member with only an id (no schema/owner/token): the lease layer's own
  // validation must reject it, so the lib must not treat the revoked writer as live.
  const lockDir = path.join(fx.root, '.git', 'deepstack', 'writer.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, `${lease.id}.json`), JSON.stringify({ id: lease.id }));
  rejected('forged-lock-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }) }, 'writer-lease-not-held');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.state, 'claimed',
    'no receipt may be recorded against a forged lock');
});

test('lease: after the holder crashes, recovery is break + escalate — nothing claims, completes or redispatches over a dead attempt', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, breakWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  // The holder dies (token lost). A bystander without the secret token cannot enter; even with
  // a forged token the entry gate refuses before touching the attempt.
  rejected('bystander-claim-without-token', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'bystander', leaseId: lease.id }) }, 'writer-token-required');
  rejected('bystander-claim-forged-token', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'bystander', leaseId: '99999999-2222-4333-8444-555555555555',
    writerToken: '99999999-2222-4333-8444-555555555556' }) }, 'writer-lease-not-held');
  // Human recovery: break the dead holder's lease, a fresh writer acquires. The attempt still
  // belongs to the crashed w1: nobody may claim, complete or redispatch over it.
  const broken = breakWriter(fx.root, { force: true, reason: 'holder crashed; human confirmed the process is gone', expectId: lease.id });
  assert.equal(broken.status, 'PASS');
  const fresh = acquireWriter(fx.root, 'w2');
  assert.equal(fresh.status, 'PASS');
  rejected('fresh-writer-cannot-claim-crashed-attempt', { body: envelopeLib.claimTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: fresh.id, writerToken: fresh.token }) }, 'already-claimed', { owner: 'w1' });
  rejected('fresh-writer-cannot-complete-crashed-attempt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: fresh.id, writerToken: fresh.token }) }, 'writer-lease-not-current');
  // The crashed writer's old token fails authentication outright after break + fresh acquire;
  // passing the old leaseId even under the fresh token fails as not-current.
  rejected('crashed-writer-token-revoked', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }) }, 'writer-lease-not-held');
  rejected('crashed-writer-cannot-complete-after-losing-lease', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id, writerToken: fresh.token }) }, 'writer-lease-not-current');
  rejected('no-redispatch-while-attempt-active', { body: envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
    failureRootCause: 'holder crashed' }) }, 'previous-attempt-active');
  // The only exit: an explicit human escalation. Afterwards the task is terminal — no redispatch.
  const escalated = envelopeLib.escalateTask(fx.root, 't-envelope', { reason: 'holder crashed beyond recovery', escalatedBy: 'coordinator' });
  assert.equal(escalated.status, 'PASS', JSON.stringify(escalated));
  rejected('no-redispatch-after-escalation', { body: envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
    failureRootCause: 'retry after escalation' }) }, 'task-escalated');
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.state, 'escalated');
});

test('envelope: publishEvent sweeps only stale crash temp files, never a live publisher\'s fresh one', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  const stale = path.join(dir, '.tmp.987.stale-crash');
  const fresh = path.join(dir, '.tmp.988.live-publish');
  fs.writeFileSync(stale, '{"truncated":true}');
  fs.writeFileSync(fresh, '{"in-flight":true}');
  const old = new Date(Date.now() - 400_000);
  fs.utimesSync(stale, old, old);
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS',
    'a claim must succeed despite the stale temp file');
  assert.equal(fs.existsSync(stale), false, 'a crash temp older than 300s must be swept');
  assert.equal(fs.existsSync(fresh), true, 'a fresh (live publisher) temp file must survive the sweep');
});

test('suspend: the lease stays held (short waits only); a lost or replaced lease fails the resume; long waits hand off', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter, breakWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const leaseA = acquireWriter(fx.root, 'w1');
  assert.equal(leaseA.status, 'PASS');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: leaseA.id, writerToken: leaseA.token }).status, 'PASS');
  // Suspended waiting on CI: the lease is still A's, so a second writer for ANY task stays blocked.
  assert.equal(envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, leaseId: leaseA.id, writerToken: leaseA.token, waitOn: 'ci', waitRef: 'ci:run@123' }).status, 'PASS');
  assert.equal(acquireWriter(fx.root, 'w2').status, 'BLOCKED', 'suspend holds the lease; the repo-wide writer stays exclusive');
  // Duplicate wait signal: an exact replay passes, a changed waitRef is a conflict (a repeated
  // "CI is done" ping may not silently rewrite what this suspension waits for).
  const replayed = envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, leaseId: leaseA.id, writerToken: leaseA.token, waitOn: 'ci', waitRef: 'ci:run@123' });
  assert.equal(replayed.status, 'PASS');
  assert.equal(replayed.replayed, true);
  rejected('suspend-ref-rewrite', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, leaseId: leaseA.id, writerToken: leaseA.token, waitOn: 'ci', waitRef: 'ci:run@456' }) }, 'suspend-conflict');
  // Resume after the lease died during the wait fails closed: the suspender proves nothing, so it resumes nothing.
  const broken = breakWriter(fx.root, { force: true, reason: 'holder vanished during the CI wait', expectId: leaseA.id });
  assert.equal(broken.status, 'PASS');
  rejected('resume-after-lease-lost', { body: envelopeLib.resumeTask(fx.root, 't-envelope', {
    attempt: 1, leaseId: leaseA.id, writerToken: leaseA.token }) }, 'writer-lease-not-held');
  // If another writer holds the lease now, the old suspender is denied as not-current instead.
  const leaseB = acquireWriter(fx.root, 'w2');
  assert.equal(leaseB.status, 'PASS');
  rejected('resume-after-lease-replaced', { body: envelopeLib.resumeTask(fx.root, 't-envelope', {
    attempt: 1, leaseId: leaseA.id, writerToken: leaseB.token }) }, 'writer-lease-not-current');
  releaseWriter(fx.root, leaseB.token);
});

test('handoff: the long-wait relay — A hands off and releases, B redispatches attempt 2; A cannot override', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const leaseA = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: leaseA.id, writerToken: leaseA.token }).status, 'PASS');
  // The long-wait exit: hand off with a clean workspace and release the lease (not suspend forever).
  const handoff = envelopeLib.handoffTask(fx.root, 't-envelope', { attempt: 1, leaseId: leaseA.id, writerToken: leaseA.token,
    stopReason: 'waiting on external CI beyond the suspend horizon', workspaceClean: true, leaseReleased: true });
  assert.equal(handoff.status, 'PASS', JSON.stringify(handoff));
  assert.equal(handoff.state, 'handed-off');
  assert.equal(releaseWriter(fx.root, leaseA.token).released, true);
  // B takes the repo and the task over on a fresh attempt with a fresh lease.
  const leaseB = acquireWriter(fx.root, 'w2');
  assert.equal(leaseB.status, 'PASS');
  const next = envelopeLib.redispatchTask(fx.root, 't-envelope', { expectedRevision: BASE, baselineHeadSha: fx.head,
    dispatchedBy: 'coordinator', failureRootCause: 'executor handed off for a long external wait' });
  assert.equal(next.status, 'PASS', JSON.stringify(next));
  assert.equal(next.attempt, 2, 'the handoff relay must move to a new attempt, not reuse attempt 1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w2', leaseId: leaseB.id, writerToken: leaseB.token }).status, 'PASS');
  // The old executor cannot act on the task anymore: its lease token is revoked, and even the
  // live writer B is fenced from attempt 1 as stale-attempt.
  rejected('revoked-executor-complete', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: leaseA.id, writerToken: leaseA.token }) }, 'writer-lease-not-held');
  rejected('stale-executor-complete', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: leaseB.id, writerToken: leaseB.token }) }, 'stale-attempt');
  rejected('stale-executor-resume', { body: envelopeLib.resumeTask(fx.root, 't-envelope', {
    attempt: 1, leaseId: leaseB.id, writerToken: leaseB.token }) }, 'stale-attempt');
  // A suspend/resume cycle never consumed an attempt: only the explicit redispatch moved to 2.
  assert.equal(envelopeLib.showEnvelope(fx.root, 't-envelope').view.attempt, 2);
});


test('DS-0310-C: waiting slots, rework budget, authorization expiry and terminal interleaving boundaries', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);

  // One suspension SLOT per attempt: a second wait with a different payload must not silently
  // replace the recorded wait; the identical payload is an honest replay (view stays claimed).
  assert.equal(env.createTask(fx.root, { ...dispatch, taskId: 't-wait', baselineHeadSha: fx.head }).status, 'PASS');
  const l1 = acquireWriter(fx.root, 'w1');
  assert.equal(env.claimTask(fx.root, 't-wait', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l1.id, writerToken: l1.token }).status, 'PASS');
  assert.equal(env.suspendTask(fx.root, 't-wait', { attempt: 1, waitOn: 'ci', waitRef: 'run-1', leaseId: l1.id, writerToken: l1.token }).status, 'PASS');
  // Normal waiting must not spend the rework budget: no redispatch happened.
  assert.equal(env.showEnvelope(fx.root, 't-wait').view.reworkCount, 0, 'suspend must not consume the rework budget');
  assert.equal(env.resumeTask(fx.root, 't-wait', { attempt: 1, leaseId: l1.id, writerToken: l1.token }).status, 'PASS');
  rejected('second-distinct-wait-in-one-attempt', { body: env.suspendTask(fx.root, 't-wait', {
    attempt: 1, waitOn: 'approval', waitRef: 'mr-2', leaseId: l1.id, writerToken: l1.token }) }, 'suspend-conflict');
  const resuspendReplay = env.suspendTask(fx.root, 't-wait', { attempt: 1, waitOn: 'ci', waitRef: 'run-1', leaseId: l1.id, writerToken: l1.token });
  assert.equal(resuspendReplay.status, 'PASS');
  assert.equal(resuspendReplay.replayed, true, 'the same wait payload replays against the STORED event');
  assert.equal(env.showEnvelope(fx.root, 't-wait').view.state, 'claimed', 'a replayed suspend must not pretend to re-suspend a resumed attempt');
  assert.equal(env.showEnvelope(fx.root, 't-wait').view.reworkCount, 0, 'resume/replay loops must not consume the rework budget either');

  // C07: terminal wins structurally. A suspend arriving after the receipt is rejected; even a
  // strayed-in suspended event (lost-race interleaving) cannot flip the folded state or fail verify.
  const done = env.completeTask(fx.root, 't-wait', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: l1.id, writerToken: l1.token });
  assert.equal(done.status, 'PASS');
  rejected('suspend-after-terminal', { body: env.suspendTask(fx.root, 't-wait', {
    attempt: 1, waitOn: 'ci', waitRef: 'run-1', leaseId: l1.id, writerToken: l1.token }) }, 'illegal-transition', { state: 'executed' });
  assert.equal(releaseWriter(fx.root, l1.token).status, 'PASS');

  // C06: expiry gates ENTRY (claim); once claimed, the live lease governs the attempt. An
  // authorization expiring mid-attempt neither strands the receipt nor carries into attempt 2
  // without re-authorization.
  const expiresAtMs = Date.now() + 2500;
  assert.equal(env.createTask(fx.root, { ...dispatch, taskId: 't-expiry', baselineHeadSha: fx.head,
    authorizationExpiresAt: new Date(expiresAtMs).toISOString() }).status, 'PASS');
  const l2 = acquireWriter(fx.root, 'w2');
  assert.equal(env.claimTask(fx.root, 't-expiry', { attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: l2.id, writerToken: l2.token }).status, 'PASS');
  while (Date.now() <= expiresAtMs + 50) { /* deterministic wait so authorization expires mid-attempt */ }
  const midExpiry = env.completeTask(fx.root, 't-expiry', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: l2.id, writerToken: l2.token });
  assert.equal(midExpiry.status, 'PASS', 'an authorization that expired mid-attempt must not strand the receipt (the lease is the execution credential)');
  assert.equal(releaseWriter(fx.root, l2.token).status, 'PASS');
  assert.equal(env.redispatchTask(fx.root, 't-expiry', { expectedRevision: BASE, baselineHeadSha: HEAD_B, dispatchedBy: 'coordinator' }).status, 'PASS');
  const l3 = acquireWriter(fx.root, 'w3');
  rejected('claim-after-inherited-expiry', { body: env.claimTask(fx.root, 't-expiry', { attempt: 2, expectedRevision: BASE, owner: 'w3', leaseId: l3.id, writerToken: l3.token }) }, 'authorization-expired');
  assert.equal(releaseWriter(fx.root, l3.token).status, 'PASS');

  // The tolerated lost-race interleaving itself: a valid suspended event appearing under an
  // already-executed attempt keeps verify PASS and the fold on the terminal state.
  assert.equal(env.createTask(fx.root, { ...dispatch, taskId: 't-stray', baselineHeadSha: fx.head }).status, 'PASS');
  const l4 = acquireWriter(fx.root, 'w4');
  assert.equal(env.claimTask(fx.root, 't-stray', { attempt: 1, expectedRevision: BASE, owner: 'w4', leaseId: l4.id, writerToken: l4.token }).status, 'PASS');
  assert.equal(env.completeTask(fx.root, 't-stray', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: l4.id, writerToken: l4.token }).status, 'PASS');
  const strayDir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-stray');
  fs.writeFileSync(path.join(strayDir, '1.suspended.json'), JSON.stringify(
    { schema: 1, attempt: 1, class: 'suspended', waitOn: 'ci', waitRef: 'run-lost-race', at: new Date().toISOString() }));
  assert.equal(env.verifyTask(fx.root, 't-stray').status, 'PASS', 'a tolerated interleaving must not fail verify');
  assert.equal(env.showEnvelope(fx.root, 't-stray').view.state, 'executed', 'the terminal receipt wins the fold over a stray suspension');
  rejected('resume-over-terminal-stray', { body: env.resumeTask(fx.root, 't-stray', { attempt: 1, leaseId: l4.id, writerToken: l4.token }) }, 'not-suspended');
  assert.equal(releaseWriter(fx.root, l4.token).status, 'PASS');
});

test('P2: the per-operation git context ignores a hostile GIT_DIR and stays in the target repo', async (t) => {
  const env = await import(LIB_URL);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const fx = fixture(t);
  const decoy = fixture(t);
  assert.equal(env.createTask(fx.root, {
    taskId: 't-ctx', authorityKind: 'issue', authorityRef: '1', authorityRevision: 'r1',
    expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:t', dispatchedBy: 'c',
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w-ctx');
  process.env.GIT_DIR = path.join(decoy.root, '.git');
  try {
    const claim = env.claimTask(fx.root, 't-ctx', { attempt: 1, expectedRevision: fx.head, owner: 'w-ctx', writerToken: lease.token });
    assert.equal(claim.status, 'PASS', JSON.stringify(claim));
    assert.ok(fs.existsSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-ctx')));
    assert.equal(fs.existsSync(path.join(decoy.root, '.git', 'deepstack')), false, 'hostile GIT_DIR must not redirect the envelope root');
    assert.equal(env.verifyTask(fx.root, 't-ctx').status, 'PASS');
  } finally {
    delete process.env.GIT_DIR;
    releaseWriter(fx.root, lease.token);
  }
});
