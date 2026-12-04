import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// R01: a structurally valid envelope with REAL git objects can still cite GHOST evidence (a report
// that does not exist, a CI run that never ran, a reviewer identity the caller invented). verify
// must keep the three layers separate and offer a minimal consumption boundary: the envelope
// never fetches, but `resolveEvidence` lets the consumer's existence/outcome check decide.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-evconsume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'verify@local']);
  git(['config', 'user.name', 'verify']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim(), tree: git(['rev-parse', 'HEAD^{tree}']).stdout.trim() };
}

// A happy-path envelope whose receipt/verification/review cite reports under <root>/reports/;
// `opts.present` lists which report identifiers actually exist.
async function reviewedEnvelopeWithRefs(t, id, opts = {}) {
  const env = await import(LIB_URL);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const fx = fixture(t);
  const present = new Set(opts.present ?? []);
  for (const name of present) {
    const rel = `reports/${name}`;
    fs.mkdirSync(path.join(fx.root, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(fx.root, rel), `report ${name}\n`);
  }
  assert.equal(env.createTask(fx.root, {
    taskId: id, authorityKind: 'issue', authorityRef: '1', authorityRevision: 'rev-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head,
    authorizationRef: 'auth:test', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'executor');
  assert.equal(env.claimTask(fx.root, id, { attempt: 1, expectedRevision: fx.head, owner: 'executor', writerToken: lease.token }).status, 'PASS');
  assert.equal(env.completeTask(fx.root, id, {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`report:ghost-report.md@${fx.tree}`], resultStatus: 'completed', writerToken: lease.token,
  }).status, 'PASS');
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  assert.equal(env.recordVerification(fx.root, id, { attempt: 1, verifiedBy: 'verifier', evidenceRefs: [`ci:run-999@${fx.tree}`] }).status, 'PASS');
  assert.equal(env.recordReview(fx.root, id, {
    attempt: 1, reviewRef: `review:ghost-review.md@${fx.tree}`,
    independence: 'separate-session', adjudication: 'no-blockers', recordedBy: 'coord',
    reviewer: { sessionId: 'sess-a-self-declared' }, executor: { sessionId: 'sess-b-self-declared' },
  }).evidenceState, 'REVIEWED');
  // Filesystem resolver: report:/review: must exist under <root>/reports/; ci:/check: delegate to
  // the caller-provided map (a consumer would consult its CI system — the envelope never fetches).
  const resolver = (ref) => {
    const [kind, rest] = ref.split(':');
    const identifier = rest.split('@')[0];
    if (kind === 'report' || kind === 'review') {
      return fs.existsSync(path.join(fx.root, 'reports', identifier)) ? 'ok' : 'missing';
    }
    if (opts.ciState?.[identifier] !== undefined) return opts.ciState[identifier];
    return 'unknown';
  };
  return { fx, env, resolver, tree: fx.tree };
}

test('R01a: ghost report + ghost CI + self-declared reviewer: structural PASS is honestly labelled, not acceptance', async (t) => {
  const { env, fx } = await reviewedEnvelopeWithRefs(t, 'r01a');
  const v = env.verifyTask(fx.root, 'r01a', { verifyGitObjects: true });
  assert.equal(v.status, 'PASS'); // layers 1+2 genuinely hold
  assert.equal(v.evidenceBinding, 'git-objects-verified');
  assert.equal(v.evidenceConsumption.performed, false);
  assert.equal(v.evidenceConsumption.refs, 3); // receipt report, CI run, review ref
  assert.equal(v.acceptance.evidenceConsumed, false);
  assert.match(v.acceptance.basis, /evidence refs were not resolved by a consumer/);
  // A self-reported reviewer identity can never read as an attested credential.
  assert.equal(v.identityTrust, 'caller-declared');
  assert.equal(v.acceptance.identityTrust, 'caller-declared');
});

test('R01b: a consumer resolver marks the ghost refs missing => FAIL evidence-ref-missing', async (t) => {
  const { env, fx, resolver } = await reviewedEnvelopeWithRefs(t, 'r01b');
  const v = env.verifyTask(fx.root, 'r01b', { verifyGitObjects: true, resolveEvidence: resolver });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'evidence-ref-missing');
  assert.deepEqual(v.evidenceConsumption.missing.sort(), [
    `report:ghost-report.md@${fx.tree}`, `review:ghost-review.md@${fx.tree}`,
  ]);
  assert.equal(v.evidenceConsumption.unresolved.includes(`ci:run-999@${fx.tree}`), true);
});

test('R01c: ghost artifacts replaced by real ones and a passing CI => PASS with full consumption', async (t) => {
  const { env, fx, tree } = await reviewedEnvelopeWithRefs(t, 'r01c', {
    present: ['ghost-report.md', 'ghost-review.md'],
    ciState: { 'run-999': 'ok' },
  });
  const v = env.verifyTask(fx.root, 'r01c', { verifyGitObjects: true, resolveEvidence: (ref) => {
    const [kind, rest] = ref.split(':');
    const identifier = rest.split('@')[0];
    if (kind === 'report' || kind === 'review') {
      return fs.existsSync(path.join(fx.root, 'reports', identifier)) ? 'ok' : 'missing';
    }
    return 'ok';
  } });
  assert.equal(v.status, 'PASS');
  assert.equal(v.evidenceConsumption.performed, true);
  assert.equal(v.evidenceConsumption.checked, 3);
  assert.equal(v.evidenceConsumption.resolved, 3);
  assert.equal(v.acceptance.evidenceConsumed, true);
});

test('R01d: failed CI run, unexecuted checks and a wrong-SHA CI lookup all block delivery', async (t) => {
  // failed run + wrong SHA: consumer reports 'missing'; unexecuted: 'unknown'.
  const { env, fx } = await reviewedEnvelopeWithRefs(t, 'r01d');
  const mk = (state) => (ref) => {
    const [kind, rest] = ref.split(':');
    const identifier = rest.split('@')[0];
    if (kind === 'report' || kind === 'review') return 'ok';
    return state[identifier] ?? 'unknown';
  };
  const failed = env.verifyTask(fx.root, 'r01d', { verifyGitObjects: true, resolveEvidence: mk({ 'run-999': 'missing' }) });
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.reason, 'evidence-ref-missing');
  const unknown = env.verifyTask(fx.root, 'r01d', { verifyGitObjects: true, resolveEvidence: mk({ 'run-999': 'unknown' }) });
  assert.equal(unknown.status, 'UNKNOWN');
  assert.equal(unknown.reason, 'evidence-ref-unresolved');
  assert.deepEqual(unknown.unresolved, [`ci:run-999@${fx.tree}`]);
});

test('R01e: a changed candidate tree fails before any consumption is trusted', async (t) => {
  const { env, fx, tree } = await reviewedEnvelopeWithRefs(t, 'r01e');
  fs.writeFileSync(path.join(fx.root, 'new.md'), 'change\n');
  fx.git(['add', '.']);
  fx.git(['commit', '-m', 'drift']);
  const newTree = fx.git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const v = env.verifyTask(fx.root, 'r01e', { verifyGitObjects: true, expectedTreeSha: newTree, resolveEvidence: () => 'ok' });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'stale-candidate');
  assert.notEqual(v.reason, 'evidence-ref-missing'); // tree drift wins over ref resolution
  void tree;
});

// R02: a relay (transfer) is an entity claim about git objects in the same object store, just
// like a receipt. Strict verification must check the WHOLE trail — the outgoing relay before
// redispatch, and a consumed inbound relay even after the receiving attempt has its own receipt.
const GHOST_HEAD = 'b'.repeat(40);
const GHOST_TREE = 'c'.repeat(40);

// Attempt 1: dispatch -> claim -> handoff -> relay out citing (head, tree); lease released after.
async function relayedTask(t, id, relay) {
  const env = await import(LIB_URL);
  const lease = await import(LEASE_URL);
  const fx = fixture(t);
  assert.equal(env.createTask(fx.root, {
    taskId: id, authorityKind: 'issue', authorityRef: '1', authorityRevision: 'rev-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head,
    authorizationRef: 'auth:test', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const l1 = lease.acquireWriter(fx.root, 'executor-a');
  assert.equal(env.claimTask(fx.root, id, { attempt: 1, expectedRevision: fx.head, owner: 'executor-a', writerToken: l1.token }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, id, {
    attempt: 1, stopReason: 'relay to package b', workspaceClean: true, leaseReleased: true, writerToken: l1.token,
  }).status, 'PASS');
  const relayTree = relay.tree ?? fx.tree;
  assert.equal(env.recordTransfer(fx.root, id, {
    attempt: 1, toPackageId: 'pkg-b',
    candidateHeadSha: relay.head ?? fx.head, candidateTreeSha: relayTree,
    evidenceRefs: [`report:relay@${relayTree}`],
    transferRef: 'relay-1', transferredBy: 'relay-owner', writerToken: l1.token,
  }).status, 'PASS');
  lease.releaseWriter(fx.root, l1.token);
  return { fx, env, lease };
}

// Attempt 2: redispatch -> claim (package b) -> complete with a real second commit.
function receiveAndComplete(env, lease, fx, id) {
  assert.equal(env.redispatchTask(fx.root, id, { attempt: 2, expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }).status, 'PASS');
  const l2 = lease.acquireWriter(fx.root, 'executor-b', { packageId: 'pkg-b' });
  assert.equal(env.claimTask(fx.root, id, { attempt: 2, expectedRevision: fx.head, owner: 'executor-b', writerToken: l2.token }).status, 'PASS');
  fs.writeFileSync(path.join(fx.root, 'done.md'), 'attempt two\n');
  fx.git(['add', '.']);
  fx.git(['commit', '-m', 'attempt two']);
  const head2 = fx.git(['rev-parse', 'HEAD']).stdout.trim();
  const tree2 = fx.git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  assert.equal(env.completeTask(fx.root, id, {
    attempt: 2, expectedRevision: fx.head, candidateHeadSha: head2, candidateTreeSha: tree2,
    evidenceRefs: [`report:done@${tree2}`], resultStatus: 'completed', writerToken: l2.token,
  }).status, 'PASS');
  lease.releaseWriter(fx.root, l2.token);
  return { head2, tree2 };
}

test('R02a: an outgoing relay citing nonexistent commits fails strict git-object verification', async (t) => {
  const { env, fx } = await relayedTask(t, 'r02a', { head: GHOST_HEAD, tree: GHOST_TREE });
  const v = env.verifyTask(fx.root, 'r02a', { verifyGitObjects: true });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'transfer-commit-missing');
});

test('R02b: a consumed ghost relay still fails after attempt 2 completes with real objects', async (t) => {
  const { env, fx, lease } = await relayedTask(t, 'r02b', { head: GHOST_HEAD, tree: GHOST_TREE });
  receiveAndComplete(env, lease, fx, 'r02b');
  const v = env.verifyTask(fx.root, 'r02b', { verifyGitObjects: true });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'transfer-commit-missing');
});

test('R02c: a relay citing a real commit with the wrong tree fails transfer-tree-mismatch', async (t) => {
  const { env, fx } = await relayedTask(t, 'r02c', { tree: GHOST_TREE });
  const v = env.verifyTask(fx.root, 'r02c', { verifyGitObjects: true });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'transfer-tree-mismatch');
});

test('R02d: a relay whose objects really exist verifies PASS across the whole trail', async (t) => {
  const { env, fx, lease } = await relayedTask(t, 'r02d', {});
  const { tree2 } = receiveAndComplete(env, lease, fx, 'r02d');
  const v = env.verifyTask(fx.root, 'r02d', { verifyGitObjects: true, expectedTreeSha: tree2 });
  assert.equal(v.status, 'PASS');
  assert.equal(v.evidenceBinding, 'git-objects-verified');
});

test('R02e: a relay object that was real at write time but later garbage-collected fails closed', async (t) => {
  const env = await import(LIB_URL);
  const lease = await import(LEASE_URL);
  const fx = fixture(t);
  const id = 'r02e';
  assert.equal(env.createTask(fx.root, {
    taskId: id, authorityKind: 'issue', authorityRef: '1', authorityRevision: 'rev-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head,
    authorizationRef: 'auth:test', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  fs.writeFileSync(path.join(fx.root, 'ephemeral.md'), 'gone soon\n');
  fx.git(['add', '.']);
  fx.git(['commit', '-m', 'ephemeral']);
  const ephHead = fx.git(['rev-parse', 'HEAD']).stdout.trim();
  const ephTree = fx.git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const l1 = lease.acquireWriter(fx.root, 'executor-a');
  assert.equal(env.claimTask(fx.root, id, { attempt: 1, expectedRevision: fx.head, owner: 'executor-a', writerToken: l1.token }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, id, {
    attempt: 1, stopReason: 'relay to package b', workspaceClean: true, leaseReleased: true, writerToken: l1.token,
  }).status, 'PASS');
  assert.equal(env.recordTransfer(fx.root, id, {
    attempt: 1, toPackageId: 'pkg-b', candidateHeadSha: ephHead, candidateTreeSha: ephTree,
    evidenceRefs: [`report:relay@${ephTree}`],
    transferRef: 'relay-1', transferredBy: 'relay-owner', writerToken: l1.token,
  }).status, 'PASS');
  lease.releaseWriter(fx.root, l1.token);
  // The cited commit becomes unreachable and is pruned.
  fx.git(['reset', '--hard', fx.head]);
  fx.git(['reflog', 'expire', '--expire=now', '--all']);
  const gc = fx.git(['gc', '--prune=now', '--quiet']);
  assert.equal(gc.status, 0, `gc failed: ${gc.stderr}`);
  const v = env.verifyTask(fx.root, id, { verifyGitObjects: true });
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'transfer-commit-missing');
});

test('R01f: a malformed resolver is refused, and expired/stale refs never reach PASS', async (t) => {
  const { env, fx } = await reviewedEnvelopeWithRefs(t, 'r01f');
  assert.equal(env.verifyTask(fx.root, 'r01f', { resolveEvidence: 'yes' }).reason, 'invalid-evidence-resolver');
  // an evidence ref bound to a foreign tree is stale (shape layer) and FAILs even with an all-ok resolver
  const badId = 'r01f-staleref';
  assert.equal(env.createTask(fx.root, {
    taskId: badId, authorityKind: 'issue', authorityRef: '1', authorityRevision: 'rev-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:test', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const { acquireWriter } = await import(LEASE_URL);
  const lease = acquireWriter(fx.root, 'w');
  assert.equal(env.claimTask(fx.root, badId, { attempt: 1, expectedRevision: fx.head, owner: 'w', writerToken: lease.token }).status, 'PASS');
  const foreignTree = 'f'.repeat(40);
  const res = env.completeTask(fx.root, badId, {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`report:x@${foreignTree}`], resultStatus: 'completed', writerToken: lease.token,
  });
  assert.equal(res.status, 'FAIL');
  assert.equal(res.reason, 'evidence-tree-mismatch');
});
