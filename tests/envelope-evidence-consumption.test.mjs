import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// R01: a structurally valid envelope with REAL git objects can still cite GHOST evidence (a report
// that does not exist, a CI run that never ran, a reviewer identity the caller invented). verify
// must keep the three layers separate and offer a minimal consumption boundary: the envelope
// never fetches, but `resolveEvidence` lets the consumer's existence/outcome check decide.
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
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
