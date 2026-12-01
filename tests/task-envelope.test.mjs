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
  const claimed = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
  assert.equal(claimed.status, 'PASS');
  const replay = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('second-owner', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w2', leaseId: '00000000-0000-4000-8000-000000000002' }) }, 'already-claimed', { owner: 'w1' });
  rejected('claim-revision-conflict', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: TREE_A, owner: 'w1', leaseId: lease.id }) }, 'revision-conflict');
  rejected('claim-zero-attempt', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 0, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }) }, 'invalid-attempt');
  rejected('claim-future-attempt', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }) }, 'unknown-attempt');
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
  rejected('authorization-expired', { body: envelopeLib.claimTask(fx.root, 't-expired', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }) }, 'authorization-expired');
});

test('envelope: receipt requires claim, live lease, evidence bound to the candidate tree, and CAS', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, { ...dispatch, baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  const complete = (overrides = {}) => envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:reports/r1.json@' + TREE_B], resultStatus: 'completed', leaseId: lease.id, ...overrides,
  });
  rejected('complete-before-claim', { body: complete() }, 'illegal-transition', { state: 'dispatched' });
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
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
    attempt: 1, stopReason: 'changed my mind', workspaceClean: true, leaseReleased: true, leaseId: lease.id }) }, 'illegal-transition', { state: 'executed' });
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id }).status, 'PASS');
  rejected('handoff-dirty-no-ref', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false, leaseReleased: true, leaseId: first.id }) }, 'reconciliation-incomplete');
  const handoff = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id,
  });
  assert.equal(handoff.status, 'PASS');
  assert.equal(handoff.state, 'handed-off');
  const handoffReplay = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id,
  });
  assert.equal(handoffReplay.status, 'PASS');
  assert.equal(handoffReplay.replayed, true);
  rejected('handoff-conflict', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'a different stop story', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true, leaseId: first.id }) }, 'handoff-conflict');
  // The lease layer enforces the declared release: the takeover lease cannot even be acquired while
  // the old writer still holds the only lease slot.
  assert.equal(releaseWriter(fx.root, first.token).status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
  }).status, 'PASS');
  rejected('old-writer-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id }) }, 'stale-attempt');
  rejected('old-writer-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: first.id }) }, 'stale-attempt');
  const takeover = acquireWriter(fx.root, 'w2');
  assert.equal(takeover.status, 'PASS');
  assert.notEqual(takeover.id, first.id, 're-acquired lease must be a fresh identity');
  rejected('lease-reused', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w1', leaseId: first.id }) }, 'lease-reused');
  rejected('takeover-receipt-at-unclaimed-attempt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 2, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: first.id }) }, 'illegal-transition', { state: 'dispatched' });
  const claimed = envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w2', leaseId: takeover.id });
  assert.equal(claimed.status, 'PASS');
  assert.equal(claimed.attempt, 2);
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['ci:runs/1.json@' + TREE_B], resultStatus: 'completed', leaseId: lease.id,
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
  const blocked = envelopeLib.claimTask(fx.root, 't-crash', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
  assert.equal(blocked.status, 'UNKNOWN', 'mutation must fail closed on a polluted name');
  assert.equal(blocked.reason, 'event-corrupt');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-crash').status, 'UNKNOWN');
  // Human cleanup (simulated: only a person may remove envelope state) restores the flow.
  fs.unlinkSync(path.join(dir, '1.claimed.json'));
  const claimed = envelopeLib.claimTask(fx.root, 't-crash', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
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
  const mutation = envelopeLib.claimTask(fx.root, 't-forged', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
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
    const base = { attempt: 1, expectedRevision: ${JSON.stringify(BASE)} };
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
  const concurrent = (ops) => Promise.all(ops.map(([op, leaseId, arg]) => new Promise((resolve, rejectTimer) => {
    const child = spawn(process.execPath, [driver, '.', 't-race', op, leaseId, arg],
      { cwd: fx.root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectTimer(new Error(`driver ${op} exceeded 30s`)); }, 30_000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out)); } catch (error) { rejectTimer(error); }
    });
  })));
  const lease = acquireWriter(fx.root, 'w');
  assert.equal(lease.status, 'PASS');
  const fakeIds = [1, 2, 3, 4, 5].map((index) => `ffffffff-ffff-4fff-8fff-${String(index).padStart(12, '0')}`);
  const claims = await concurrent([['claim', lease.id, TREE_A],
    ...fakeIds.map((id) => ['claim', id, TREE_A])]);
  assert.equal(claims.filter((result) => result.status === 'PASS').length, 1, 'exactly one claim wins');
  assert.equal(claims.filter((result) => result.status === 'FAIL' && result.reason === 'already-claimed').length, 5);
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-secret', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-secret', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed', leaseId: lease.id,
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  rejected('verify-before-receipt', { body: envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run1@${TREE_B}`], verifiedBy: 'verifier' }) }, 'receipt-required', { state: 'claimed' });
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
    assert.equal(envelopeLib.claimTask(fx.root, taskId, { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, taskId, {
      attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
      evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  rejected('suspend-bad-wait-on', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, waitOn: 'model-quota', waitRef: 'x', leaseId: lease.id }) }, 'invalid-wait-on');
  rejected('suspend-wrong-lease', { body: envelopeLib.suspendTask(fx.root, 't-envelope', {
    attempt: 1, waitOn: 'ci', waitRef: 'run-9', leaseId: 'ffffffff-ffff-4fff-8fff-000000000001' }) }, 'writer-lease-not-current');
  const suspended = envelopeLib.suspendTask(fx.root, 't-envelope', { attempt: 1, waitOn: 'ci', waitRef: 'run-9', leaseId: lease.id });
  assert.equal(suspended.status, 'PASS');
  assert.equal(suspended.state, 'suspended');
  rejected('complete-while-suspended', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }) }, 'illegal-transition', { state: 'suspended' });
  const resumed = envelopeLib.resumeTask(fx.root, 't-envelope', { attempt: 1, leaseId: lease.id });
  assert.equal(resumed.status, 'PASS');
  assert.equal(resumed.state, 'claimed');
  const done = envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id });
  assert.equal(done.status, 'PASS');
  rejected('resume-not-suspended', { body: envelopeLib.resumeTask(fx.root, 't-envelope', { attempt: 1, leaseId: lease.id }) }, 'not-suspended');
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
    assert.equal(envelopeLib.claimTask(fx.root, 't-cap', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-cap', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
  const differentCause = envelopeLib.redispatchTask(fx.root, 't-cap', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'different-root-cause' });
  assert.equal(differentCause.status, 'PASS', 'a new root cause still gets an attempt');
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
    assert.equal(envelopeLib.claimTask(fx.root, 't-noprog', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-noprog', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
    assert.equal(envelopeLib.claimTask(fx.root, 't-variants', { attempt: n, expectedRevision: BASE, owner: `w${n}`, leaseId: lease.id }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, 't-variants', {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
    assert.equal(envelopeLib.claimTask(fx.root, causeLessTask, { attempt: n, expectedRevision: BASE, owner: `c${n}`, leaseId: lease.id }).status, 'PASS');
    assert.equal(envelopeLib.completeTask(fx.root, causeLessTask, {
      attempt: n, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: tree,
      evidenceRefs: [`check:c@${tree}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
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
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.recordVerification(fx.root, 't-envelope', {
    attempt: 1, evidenceRefs: [`ci:run@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
  // Before any review: a required reviewer is missing, so acceptance must NOT be ready.
  const before = envelopeLib.showEnvelope(fx.root, 't-envelope');
  assert.equal(before.view.evidenceState, 'VERIFIED');
  assert.equal(before.view.acceptance.requiresIndependentReview, true);
  assert.equal(before.view.acceptance.ready, false, 'acceptance must not be ready without an independent review');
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
  assert.equal(after.view.acceptance.ready, true);
  assert.match(after.view.acceptance.basis, /caller-declared session ids/);

  // The verify projection must carry the same honesty markers.
  const verdict = envelopeLib.verifyTask(fx.root, 't-envelope');
  assert.equal(verdict.status, 'PASS');
  assert.equal(verdict.evidenceState, 'REVIEWED');
  assert.equal(verdict.identityTrust, 'caller-declared');
  assert.equal(verdict.acceptance.ready, true);
});
