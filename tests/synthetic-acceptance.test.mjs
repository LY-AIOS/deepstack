import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// v0.3.8 generalization acceptance (brief §四): three mutually independent synthetic project
// archetypes exercise the full protocol and each of the nine mandatory outcomes is asserted in at
// least one archetype. Everything is offline; "no GitHub" is a first-class archetype (restricted
// local mode), not a limitation.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'task-envelope.mjs');
const REVIEW = path.join(ROOT, 'scripts', 'review-evidence.mjs');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const A40 = (ch) => ch.repeat(40);

function git(cwd, args, quiet = false) {
  const child = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, timeout: 15_000 });
  if (!quiet) assert.equal(child.status, 0, `git ${args.join(' ')}: ${child.stderr}`);
  return child.stdout.trim();
}

function baseRepo(t, name, { config = null, current = false, bare = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `deepstack-accept-${name}-`));
  const extra = bare ? path.join(path.dirname(root), `${path.basename(root)}-remote.git`) : null;
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    if (extra) fs.rmSync(extra, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  if (current) fs.writeFileSync(path.join(root, 'CURRENT.md'), '# 当前任务\n\n唯一 Writer；范围红线见本文。\n');
  if (config) fs.writeFileSync(path.join(root, 'deepstack.config.json'), `${JSON.stringify(config, null, 2)}\n`);
  git(root, ['-c', 'init.defaultBranch=main', 'init']);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'base']);
  if (extra) {
    spawnSync('git', ['init', '-q', '--bare', extra], { encoding: 'utf8', shell: false, timeout: 15_000 });
    git(root, ['remote', 'add', 'origin', extra]);
    git(root, ['push', '-q', 'origin', 'main']);
  }
  return { root, extra, head: git(root, ['rev-parse', 'HEAD']), tree: git(root, ['rev-parse', 'HEAD^{tree}']) };
}

function run(root, args, env = {}) {
  const child = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 30_000, env: { ...process.env, ...env },
  });
  return { child, body: JSON.parse(child.stdout || '{}') };
}

const DISPATCH = { 'authority-kind': 'current', 'authority-ref': 'CURRENT.md', 'authority-revision': 'r1',
  'authorization-ref': 'auth:manual-2026-12-01', 'authorization-expires-at': '2037-01-01T00:00:00.000Z',
  'dispatched-by': 'coordinator' };

function createArgs(taskId, base, overrides = {}) {
  const values = { 'task-id': taskId, 'expected-revision': base, 'baseline-head': base, ...DISPATCH, ...overrides };
  const args = ['create', '.'];
  for (const [key, value] of Object.entries(values)) args.push(`--${key}`, value);
  return args;
}

const MANDATORY = {
  staleReceipt: '旧回执被拒绝',
  duplicateClaim: '重复领取不产生重复副作用',
  oldWriterLease: '旧 Writer 不破坏接管者租约',
  noEvidence: '无证据完成被拒绝',
  unauthorized: '未授权任务不进入执行',
  selfReview: '同会话自审不冒充独立验收',
  parallelDecline: '不支持并行的宿主安全降级',
  ciUnknown: 'CI 未取得证据时返回 UNKNOWN',
  reworkCap: '返工达到上限后安全停止',
};
const covered = new Map();

/** A rejected outcome must carry the SPECIFIC reason: a non-zero exit alone would also pass on
 * any unrelated error. */
function rejected(name, outcome, reason) {
  assert.equal(outcome.body?.status, 'FAIL', `${name}: expected FAIL, got ${JSON.stringify(outcome.body)}`);
  assert.equal(outcome.body.reason, reason, `${name}: wrong reason`);
  if (outcome.child) assert.notEqual(outcome.child.status, 0, `${name}: FAIL must exit non-zero`);
}

/** Coverage is recorded BY the assertion, never beside it: deleting the check deletes the
 * coverage site too, so the matrix test below fails instead of silently losing an outcome. */
function coveredOutcome(key, actual, expected, note) {
  assert.deepEqual(actual, expected, `outcome ${key} mismatch`);
  covered.set(MANDATORY[key], note);
}
function coveredRejection(key, outcome, reason, note) {
  rejected(note, outcome, reason);
  covered.set(MANDATORY[key], note);
}
// Node's test runner may execute top-level tests concurrently, so the matrix test joins on an
// explicit barrier: every archetype signals completion (pass or fail) and the matrix then judges
// the coverage map. A failing archetype therefore leaves its outcome uncovered — and the matrix
// fails, which is exactly the signal we want.
const ARCHETYPE_COUNT = 3;
let finishedArchetypes = 0;
let releaseBarrier = () => {};
const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
// The barrier must never hang: running this file by test name alone leaves the archetypes
// unstarted, and an unbounded wait would stall until the runner's global timeout.
const BARRIER_TIMEOUT_MS = 60_000;
const timeoutTimer = setTimeout(() => releaseBarrier('timeout'), BARRIER_TIMEOUT_MS);
if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
const allArchetypesDone = barrier;
const markArchetypeDone = () => {
  finishedArchetypes += 1;
  if (finishedArchetypes >= ARCHETYPE_COUNT) releaseBarrier('done');
};

// ---- Archetype ①: CURRENT 权威 + main-only + 单 Writer ------------------------------------

test('archetype ① CURRENT + main-only: evidence ladder with lease discipline and unknown CI', async (t) => {
  t.after(markArchetypeDone);
  const fx = baseRepo(t, 'a-current', { current: true, config: { git: { workflow: 'main-only', baseBranch: 'main', remote: 'origin' }, verification: { requiredWorkflows: ['conformance'], requiredLocalChecks: [{ component: 'v', category: 'all' }] } }, bare: true });
  const envelopeLib = await import(LIB_URL);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);

  // 未授权任务不进入执行: create without an authorization reference is rejected, so nothing exists to claim.
  const noAuth = run(fx.root, ['create', '.', '--task-id', 't-noauth', '--authority-kind', 'current',
    '--authority-ref', 'CURRENT.md', '--authority-revision', 'r1', '--expected-revision', fx.head,
    '--baseline-head', fx.head, '--dispatched-by', 'coordinator']);
  coveredRejection('unauthorized', { body: noAuth.body, child: noAuth.child }, 'invalid-authorization', 'archetype ①');

  assert.equal(JSON.parse(run(fx.root, createArgs('t1', fx.head)).child.stdout).status, 'PASS');
  const lease = acquireWriter(fx.root, 'writer-1');
  assert.equal(lease.status, 'PASS');

  // 重复领取: a second owner loses; the same owner/lease replays idempotently.
  const claim1 = run(fx.root, ['claim', '.', '--task-id', 't1', '--attempt', '1', '--expected-revision', fx.head, '--owner', 'writer-1'], { DEEPSTACK_WRITER_TOKEN: lease.token });
  assert.equal(claim1.body.status, 'PASS');
  const secondOwner = run(fx.root, ['claim', '.', '--task-id', 't1', '--attempt', '1', '--expected-revision', fx.head, '--owner', 'writer-2'], { DEEPSTACK_WRITER_TOKEN: lease.token });
  assert.equal(secondOwner.body.status, 'FAIL');
  assert.equal(secondOwner.body.reason, 'already-claimed');
  coveredOutcome('duplicateClaim',
    fs.readdirSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 't1')).filter((n) => n.endsWith('claimed.json')).length,
    1, 'archetype ①');

  // 无证据完成被拒绝.
  const noEvidence = run(fx.root, ['complete', '.', '--task-id', 't1', '--attempt', '1', '--expected-revision', fx.head,
    '--candidate-head', fx.head, '--candidate-tree', fx.tree, '--result-status', 'completed'], { DEEPSTACK_WRITER_TOKEN: lease.token });
  assert.equal(noEvidence.body.status, 'FAIL');
  coveredRejection('noEvidence', { body: noEvidence.body, child: noEvidence.child }, 'evidence-required', 'archetype ①');

  const done = run(fx.root, ['complete', '.', '--task-id', 't1', '--attempt', '1', '--expected-revision', fx.head,
    '--candidate-head', fx.head, '--candidate-tree', fx.tree, '--evidence-ref', `check:local@${fx.tree}`], { DEEPSTACK_WRITER_TOKEN: lease.token });
  assert.equal(done.body.status, 'PASS');
  assert.equal(run(fx.root, ['record-verified', '.', '--task-id', 't1', '--attempt', '1', '--evidence-ref', `ci:run@${fx.tree}`, '--verified-by', 'verifier']).body.status, 'PASS');

  // 同会话自审不冒充独立验收: recorded honestly, REVIEWED unreachable, state stays verified.
  const selfReview = run(fx.root, ['record-review', '.', '--task-id', 't1', '--attempt', '1',
    '--review-ref', `review:self@${fx.tree}`, '--independence', 'same-session', '--adjudication', 'no-blockers',
    '--recorded-by', 'coordinator', '--reviewer-session-id', 'sess-1', '--executor-session-id', 'sess-1']);
  assert.equal(selfReview.body.status, 'PASS');
  coveredOutcome('selfReview', selfReview.body.state, 'verified', 'archetype ①');

  // CI 未取得证据时返回 UNKNOWN (restricted-local mode keeps adjudication but marks ci UNKNOWN).
  const reviewRun = spawnSync(process.execPath, [REVIEW, fx.root, fx.head], { cwd: fx.root, encoding: 'utf8', shell: false, timeout: 60_000 });
  const reviewBody = JSON.parse(reviewRun.stdout || '{}');
  assert.equal(reviewBody.status, 'INCOMPLETE');
  coveredOutcome('ciUnknown', reviewBody.ci.status, 'UNKNOWN', 'archetype ①');
  assert.equal(reviewBody.restrictedLocalMode, true);

  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  // 不支持并行的宿主安全降级: the deterministic gate DECLINEs every host without the confirmed pair.
  const gate = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'host-acceptance.mjs'), 'skill-gate', 'pi-web', '--compact'], { encoding: 'utf8', shell: false, timeout: 30_000 });
  const gateBody = JSON.parse(gate.stdout);
  assert.equal(gateBody.status, 'PASS', 'a DECLINE is a correct adjudication');
  coveredOutcome('parallelDecline', gateBody.parallelAllowed, false, 'archetype ①');
});

// ---- Archetype ②: Issue 权威 + branch-pr + 接管与熔断 --------------------------------------

test('archetype ② issue-primary + branch-pr: takeover fencing and rework-cap stop', async (t) => {
  t.after(markArchetypeDone);
  const fx = baseRepo(t, 'b-issue', { config: { git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin' }, verification: { requiredWorkflows: ['conformance'], requiredLocalChecks: [{ component: 'v', category: 'all' }] } }, bare: true });
  const envelopeLib = await import(LIB_URL);
  const leaseLib = await import(LEASE_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 'issue-98', authorityKind: 'issue', authorityRef: '98', authorityRevision: 'i-1',
    expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator', reworkCap: 2 }).status, 'PASS');

  const w1 = leaseLib.acquireWriter(fx.root, 'w1');
  assert.equal(envelopeLib.claimTask(fx.root, 'issue-98', { attempt: 1, expectedRevision: fx.head, owner: 'w1', leaseId: w1.id, writerToken: w1.token }).status, 'PASS');
  // 旧回执被拒绝: an attempt-1 receipt after the task moved to attempt 2 is fenced out.
  assert.equal(envelopeLib.handoffTask(fx.root, 'issue-98', {
    attempt: 1, stopReason: 'context budget exhausted', workspaceClean: true, leaseReleased: true, leaseId: w1.id, writerToken: w1.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, w1.token).status, 'PASS');
  assert.equal(envelopeLib.redispatchTask(fx.root, 'issue-98', {
    expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'flaky suite' }).status, 'PASS');
  // Released token is refused at the credential boundary; the new live writer is still fenced on attempt 1.
  rejected('revokedTokenReceipt', { body: envelopeLib.completeTask(fx.root, 'issue-98', {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:c@${fx.tree}`], resultStatus: 'completed', leaseId: w1.id, writerToken: w1.token }) }, 'writer-lease-not-held');

  // 旧 Writer 不破坏接管者租约: the takeover claim needs a freshly acquired lease; even a live
  // writer cannot submit a stale receipt on attempt 1 or spoof the old leaseId.
  const w2 = leaseLib.acquireWriter(fx.root, 'w2');
  assert.equal(w2.status, 'PASS');
  assert.notEqual(w2.id, w1.id);
  const staleReceipt = envelopeLib.completeTask(fx.root, 'issue-98', {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:c@${fx.tree}`], resultStatus: 'completed', leaseId: w2.id, writerToken: w2.token });
  assert.equal(staleReceipt.status, 'FAIL');
  coveredRejection('staleReceipt', { body: staleReceipt }, 'stale-attempt', 'archetype ②');
  const oldLeaseReplay = envelopeLib.claimTask(fx.root, 'issue-98', { attempt: 2, expectedRevision: fx.head, owner: 'w1', leaseId: w1.id, writerToken: w2.token });
  assert.equal(oldLeaseReplay.status, 'FAIL');
  assert.equal(oldLeaseReplay.reason, 'writer-lease-not-current');
  assert.equal(envelopeLib.claimTask(fx.root, 'issue-98', { attempt: 2, expectedRevision: fx.head, owner: 'w2', leaseId: w2.id, writerToken: w2.token }).status, 'PASS');
  coveredOutcome('oldWriterLease', envelopeLib.completeTask(fx.root, 'issue-98', {
    attempt: 2, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:c@${fx.tree}`], resultStatus: 'completed', leaseId: w2.id, writerToken: w2.token }).status, 'PASS', 'archetype ②');
  assert.equal(leaseLib.releaseWriter(fx.root, w2.token).status, 'PASS');

  // 返工达到上限后安全停止: attempt 1 was a handoff relay (not a failure rework under H07);
  // two failure reworks with distinct candidate trees for the same canonical cause hit the cap; escalate terminates.
  const rd2 = envelopeLib.redispatchTask(fx.root, 'issue-98', {
    expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'Flaky Suite!' });
  assert.equal(rd2.status, 'PASS', 'first failure rework opens attempt 3');
  const w3 = leaseLib.acquireWriter(fx.root, 'w3');
  assert.equal(w3.status, 'PASS');
  assert.equal(envelopeLib.claimTask(fx.root, 'issue-98', { attempt: 3, expectedRevision: fx.head, owner: 'w3', leaseId: w3.id, writerToken: w3.token }).status, 'PASS');
  const tree3 = '3'.repeat(40);
  assert.equal(envelopeLib.completeTask(fx.root, 'issue-98', {
    attempt: 3, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: tree3,
    evidenceRefs: [`check:c@${tree3}`], resultStatus: 'completed', leaseId: w3.id, writerToken: w3.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, w3.token).status, 'PASS');

  const rd3 = envelopeLib.redispatchTask(fx.root, 'issue-98', {
    expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'flaky  suite' });
  assert.equal(rd3.status, 'PASS', 'second failure rework opens attempt 4');
  const w4 = leaseLib.acquireWriter(fx.root, 'w4');
  assert.equal(w4.status, 'PASS');
  assert.equal(envelopeLib.claimTask(fx.root, 'issue-98', { attempt: 4, expectedRevision: fx.head, owner: 'w4', leaseId: w4.id, writerToken: w4.token }).status, 'PASS');
  const tree4 = '4'.repeat(40);
  assert.equal(envelopeLib.completeTask(fx.root, 'issue-98', {
    attempt: 4, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: tree4,
    evidenceRefs: [`check:c@${tree4}`], resultStatus: 'completed', leaseId: w4.id, writerToken: w4.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, w4.token).status, 'PASS');

  const rd4 = envelopeLib.redispatchTask(fx.root, 'issue-98', {
    expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator', failureRootCause: 'FLAKY SUITE' });
  assert.equal(rd4.status, 'FAIL');
  coveredOutcome('reworkCap', rd4.reason, 'rework-cap-reached', 'archetype ②');
  assert.equal(envelopeLib.escalateTask(fx.root, 'issue-98', {
    reason: 'same root cause reworked to cap', escalatedBy: 'coordinator' }).status, 'PASS');
  const afterEscalate = envelopeLib.redispatchTask(fx.root, 'issue-98', {
    expectedRevision: fx.head, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' });
  assert.equal(afterEscalate.status, 'FAIL');
  assert.equal(afterEscalate.reason, 'task-escalated');
});

// ---- Archetype ③: 不使用 GitHub 的本地 Git 项目 ---------------------------------------------

test('archetype ③ local git without GitHub: full ladder runs offline with honest UNKNOWN CI', async (t) => {
  t.after(markArchetypeDone);
  // "No GitHub" means no GitHub CI; the project still commits its own verification policy.
  const fx = baseRepo(t, 'c-local', { current: true, bare: true, config: { git: { workflow: 'main-only', baseBranch: 'main', remote: 'origin' }, verification: { requiredWorkflows: ['conformance'], requiredLocalChecks: [{ component: 'v', category: 'all' }] } } });
  const envelopeLib = await import(LIB_URL);
  const leaseLib = await import(LEASE_URL);
  assert.equal(envelopeLib.createTask(fx.root, {
    taskId: 'local-1', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'r1',
    expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:manual',
    dispatchedBy: 'coordinator' }).status, 'PASS');
  const lease = leaseLib.acquireWriter(fx.root, 'w1');
  assert.equal(lease.status, 'PASS');
  assert.equal(envelopeLib.claimTask(fx.root, 'local-1', { attempt: 1, expectedRevision: fx.head, owner: 'w1', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.completeTask(fx.root, 'local-1', {
    attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
    evidenceRefs: [`check:offline@${fx.tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(envelopeLib.recordVerification(fx.root, 'local-1', {
    attempt: 1, evidenceRefs: [`check:offline@${fx.tree}`], verifiedBy: 'verifier' }).status, 'PASS');
  const independent = envelopeLib.recordReview(fx.root, 'local-1', {
    attempt: 1, reviewRef: `review:offline@${fx.tree}`, independence: 'separate-session',
    adjudication: 'no-blockers', recordedBy: 'coordinator',
    reviewer: { sessionId: 'rev-1' }, executor: { sessionId: 'exe-1' } });
  assert.equal(independent.status, 'PASS');
  assert.equal(independent.state, 'reviewed');
  assert.equal(envelopeLib.verifyTask(fx.root, 'local-1').status, 'PASS');
  // Review evidence without GitHub: restricted-local adjudication, CI honestly UNKNOWN. The
  // reviewed commit is a child of the pushed base, so the merge-base baseline exists.
  fs.writeFileSync(path.join(fx.root, 'feature.txt'), 'offline work\n');
  git(fx.root, ['add', 'feature.txt']);
  git(fx.root, ['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'offline candidate']);
  const candidate = git(fx.root, ['rev-parse', 'HEAD']);
  const reviewRun = spawnSync(process.execPath, [REVIEW, fx.root, candidate], { cwd: fx.root, encoding: 'utf8', shell: false, timeout: 60_000 });
  const reviewBody = JSON.parse(reviewRun.stdout || '{}');
  assert.equal(reviewBody.status, 'INCOMPLETE');
  assert.equal(reviewBody.policyAudit.baselineChecked, true);
  assert.equal(reviewBody.ci.status, 'UNKNOWN');
  assert.equal(reviewBody.restrictedLocalMode, true);
});

test('acceptance matrix: all nine mandatory outcomes are asserted by a passing behavioral check', async () => {
  // Runtime coverage, not a source scan: each archetype reaches its covered.set line only AFTER its
  // behavioral assertions pass, so a removed or failing assertion leaves the map incomplete and this
  // test fails. The barrier makes that deterministic regardless of test execution order.
  const outcome = await allArchetypesDone;
  assert.notEqual(outcome, 'timeout',
    `archetypes did not finish within ${BARRIER_TIMEOUT_MS / 1000}s — run the whole file, not a single test name`);
  for (const [key, label] of Object.entries(MANDATORY)) {
    // covered is keyed by the MANDATORY VALUE (the outcome label), not by the property name.
    assert.ok(covered.has(MANDATORY[key]), `mandatory outcome not asserted by a passing check: ${label}`);
  }
  assert.equal(covered.size, Object.keys(MANDATORY).length);
  // The registry must still name every outcome: a deleted coverage site is a protocol regression.
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
  for (const key of Object.keys(MANDATORY)) {
    assert.ok(source.includes(`'${key}'`), `coverage site removed: ${key}`);
  }
  // The coverage helpers must still assert inside: without that, a coverage site could be reached
  // without any check (the helper is shared, so this guards the single point of that risk).
  const helperBody = source.slice(source.indexOf('function rejected'), source.indexOf('test('));
  assert.match(helperBody, /assert\.deepEqual\(/, 'coveredOutcome must assert inside');
  assert.match(helperBody, /assert\.equal\(/, 'the rejection helper must assert inside');
  assert.match(helperBody, /rejected\(note, outcome, reason\)/, 'coveredRejection must go through the asserting helper');
});
