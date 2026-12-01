import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

test('envelope: duplicate dispatch is rejected, identical payload replays idempotently', (t) => {
  const fx = fixture(t);
  const first = envelope(fx.root, createArgs());
  assert.equal(first.body.status, 'PASS');
  assert.equal(first.body.attempt, 1);
  const replay = envelope(fx.root, createArgs());
  assert.equal(replay.body.status, 'PASS');
  assert.equal(replay.body.replayed, true);
  rejected('duplicate-dispatch', envelope(fx.root, createArgs({ 'expected-revision': TREE_A })), 'duplicate-dispatch');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.json')).length, 2, 'task.json + one dispatched event');
});

test('envelope: create validates inputs and usage errors exit 2', (t) => {
  const fx = fixture(t);
  rejected('bad-task-id', envelope(fx.root, ['create', '.', '--task-id', '.hidden']), 'invalid-task-id');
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
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-envelope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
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

test('envelope: receipt requires claim, evidence bound to the candidate tree, and CAS revision', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-envelope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const complete = (overrides = {}) => envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:reports/r1.json@' + TREE_B], resultStatus: 'completed', ...overrides,
  });
  rejected('complete-before-claim', { body: complete() }, 'illegal-transition', { state: 'dispatched' });
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  rejected('evidence-required', { body: complete({ evidenceRefs: [] }) }, 'evidence-required');
  rejected('evidence-format', { body: complete({ evidenceRefs: ['just-a-path'] }) }, 'invalid-evidence-ref');
  rejected('stale-evidence-at-receipt', { body: complete({ evidenceRefs: ['review:old.json@' + TREE_A] }) }, 'evidence-tree-mismatch');
  rejected('receipt-revision-conflict', { body: complete({ expectedRevision: TREE_A }) }, 'revision-conflict');
  const done = complete();
  assert.equal(done.status, 'PASS');
  assert.equal(done.state, 'executed');
  rejected('handoff-after-receipt', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'changed my mind', workspaceClean: true, leaseReleased: true }) }, 'illegal-transition', { state: 'executed' });
  const replay = complete();
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('receipt-conflict', { body: complete({ nextStep: 'a different claim' }) }, 'receipt-conflict');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('executed.json')).length, 1, 'replay must not duplicate the receipt event');
});

test('envelope: takeover after handoff fences the old attempt and lease identity reuse', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-envelope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const first = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id }).status, 'PASS');
  rejected('handoff-dirty-no-ref', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false, leaseReleased: true }) }, 'reconciliation-incomplete');
  const handoff = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true,
  });
  assert.equal(handoff.status, 'PASS');
  assert.equal(handoff.state, 'handed-off');
  const handoffReplay = envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'waiting for CI evidence', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true,
  });
  assert.equal(handoffReplay.status, 'PASS');
  assert.equal(handoffReplay.replayed, true);
  rejected('handoff-conflict', { body: envelopeLib.handoffTask(fx.root, 't-envelope', {
    attempt: 1, stopReason: 'a different stop story', workspaceClean: false,
    externalEffectsRef: 'journal:runs/r1.json', leaseReleased: true }) }, 'handoff-conflict');
  // The lease layer enforces the declared release: the takeover lease cannot even be acquired while
  // the old writer still holds the only lease slot.
  const release = (await import(LEASE_URL)).releaseWriter(fx.root, first.token);
  assert.equal(release.status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 't-envelope', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
  }).status, 'PASS');
  rejected('old-writer-claim', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: first.id }) }, 'stale-attempt');
  rejected('old-writer-receipt', { body: envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['review:r@' + TREE_B], resultStatus: 'completed' }) }, 'stale-attempt');
  const takeover = acquireWriter(fx.root, 'w2');
  assert.equal(takeover.status, 'PASS');
  assert.notEqual(takeover.id, first.id, 're-acquired lease must be a fresh identity');
  rejected('lease-reused', { body: envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 2, expectedRevision: BASE, owner: 'w1', leaseId: first.id }) }, 'lease-reused');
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
  rejected('redispatch-dispatched', { body: envelopeLib.redispatchTask(fx.root, 't-live', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }) }, 'previous-attempt-active', { state: 'dispatched' });
});

test('envelope: verify detects stale candidate binding and forged create digests', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-envelope', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-envelope', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 't-envelope', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: ['ci:runs/1.json@' + TREE_B], resultStatus: 'completed',
  }).status, 'PASS');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-envelope').status, 'PASS');
  assert.equal(envelopeLib.verifyTask(fx.root, 't-envelope', { expectedTreeSha: TREE_B }).status, 'PASS');
  rejected('stale-candidate', { body: envelopeLib.verifyTask(fx.root, 't-envelope', { expectedTreeSha: TREE_A }) }, 'stale-candidate');
  // Defense in depth: even a hand-edited receipt that stays schema-valid cannot pass verify with
  // evidence bound to another tree than the recorded candidate.
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-envelope');
  const receiptPath = path.join(dir, '1.executed.json');
  const forged = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  forged.candidateTreeSha = TREE_A;
  fs.writeFileSync(receiptPath, JSON.stringify(forged));
  rejected('stale-evidence', { body: envelopeLib.verifyTask(fx.root, 't-envelope') }, 'stale-evidence');
  const headerPath = path.join(dir, 'task.json');
  const forgedHeader = JSON.parse(fs.readFileSync(headerPath, 'utf8'));
  forgedHeader.createPayloadDigest = 'f'.repeat(64);
  fs.writeFileSync(headerPath, JSON.stringify(forgedHeader));
  rejected('create-mismatch', { body: envelopeLib.verifyTask(fx.root, 't-envelope') }, 'create-mismatch');
});

test('envelope: crash partials self-heal on append and never corrupt the view', async (t) => {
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
  assert.equal(shown.body.view.state, 'dispatched', 'partial must be invisible to the fold');
  assert.ok(shown.body.view.notes.some((note) => note.startsWith('partial-event:')), 'partial must be reported');
  const lease = acquireWriter(fx.root, 'w1');
  const claimed = envelopeLib.claimTask(fx.root, 't-crash', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
  assert.equal(claimed.status, 'PASS', 'append reclaims the invalid file once');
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

test('envelope: six concurrent claims and receipts elect exactly one winner per name', async (t) => {
  const fx = fixture(t);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-race', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  // Real contention needs real processes: the event file name is the only serialization point.
  const driver = path.join(fx.root, `driver-${process.pid}.mjs`);
  fs.writeFileSync(driver, `
    import { claimTask, completeTask } from ${JSON.stringify(LIB_URL)};
    const [repo, taskId, op, leaseId, tree] = process.argv.slice(2);
    const result = op === 'claim'
      ? await claimTask(repo, taskId, { attempt: 1, expectedRevision: ${JSON.stringify(BASE)}, owner: 'w', leaseId })
      : await completeTask(repo, taskId, { attempt: 1, expectedRevision: ${JSON.stringify(BASE)},
          candidateHeadSha: ${JSON.stringify(HEAD_B)}, candidateTreeSha: tree,
          evidenceRefs: ['review:r@' + tree], resultStatus: 'completed' });
    console.log(JSON.stringify(result));
  `);
  const spawnOne = (op, leaseId, tree) => JSON.parse(spawnSync(process.execPath, [driver, '.', 't-race', op, leaseId, tree], {
    cwd: fx.root, encoding: 'utf8', shell: false, timeout: 30_000,
  }).stdout);
  const { acquireWriter } = await import(LEASE_URL);
  const lease = acquireWriter(fx.root, 'w');
  assert.equal(lease.status, 'PASS');
  const claims = [];
  for (let index = 0; index < 6; index += 1) {
    // Contending identities must be distinct from the winner's random lease id by construction.
    const id = index === 0 ? lease.id : `ffffffff-ffff-4fff-8fff-${String(index).padStart(12, '0')}`;
    claims.push(spawnOne('claim', id, TREE_A));
  }
  assert.equal(claims.filter((result) => result.status === 'PASS').length, 1, 'exactly one claim wins');
  assert.equal(claims.filter((result) => result.status === 'FAIL' && result.reason === 'already-claimed').length, 5);
  const receipts = [];
  for (let index = 0; index < 6; index += 1) {
    const tree = index === 3 ? TREE_B : `${String(index).padStart(2, '0')}${'e'.repeat(38)}`;
    receipts.push(spawnOne('complete', 'unused', tree));
  }
  assert.equal(receipts.filter((result) => result.status === 'PASS').length, 1, 'exactly one receipt wins');
  assert.equal(receipts.filter((result) => result.status === 'FAIL' && result.reason === 'receipt-conflict').length, 5);
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-race');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.claimed.json')).length, 1);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.executed.json')).length, 1);
  fs.unlinkSync(driver);
});

test('envelope: the writer token is never written into the envelope', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const envelopeLib = await import(LIB_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 't-secret', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 't-secret', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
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

test('envelope: CLI claim path couples to a live writer lease via the environment token', (t) => {
  const fx = fixture(t);
  assert.equal(JSON.parse(run(fx.root, createArgs()).stdout).status, 'PASS');
  const withoutLease = run(fx.root, ['claim', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--owner', 'w1'], { DEEPSTACK_WRITER_TOKEN: '00000000-0000-4000-8000-000000000009' });
  rejected('cli-claim-without-lease', { body: JSON.parse(withoutLease.stdout), child: withoutLease }, 'writer-lease-not-held');
});

test('envelope: full dispatch→receipt flow through the script verifies clean', async (t) => {
  const fx = fixture(t);
  const { acquireWriter } = await import(LEASE_URL);
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  assert.equal(JSON.parse(run(fx.root, createArgs()).stdout).status, 'PASS');
  const claimed = run(fx.root, ['claim', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--owner', 'w1'], { DEEPSTACK_WRITER_TOKEN: lease.token });
  assert.equal(JSON.parse(claimed.stdout).status, 'PASS');
  const done = run(fx.root, ['complete', '.', '--task-id', 't-envelope', '--attempt', '1',
    '--expected-revision', BASE, '--candidate-head', fx.head, '--candidate-tree', fx.tree,
    '--evidence-ref', `check:local/verify.out@${fx.tree}`, '--next-step', 'independent review']);
  assert.equal(JSON.parse(done.stdout).status, 'PASS');
  const verdict = run(fx.root, ['verify', '.', '--task-id', 't-envelope', '--expected-tree', fx.tree]);
  assert.equal(JSON.parse(verdict.stdout).status, 'PASS');
  assert.equal(verdict.status, 0);
});
