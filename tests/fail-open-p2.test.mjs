import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Counterexamples for the second fail-open batch: a registry that contradicts itself, a timestamp
// parser that accepts anything, job evidence that can pass without its required jobs, and an
// evidence ladder that an escalation could retract.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENVELOPE_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const CI_URL = pathToFileURL(path.join(ROOT, 'lib', 'ci-evidence.mjs')).href;
const { createTask, escalateTask, showEnvelope } = await import(ENVELOPE_URL);
const { judgeCiEvidence } = await import(CI_URL);
const BASE = 'a'.repeat(40);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-failopen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim(), tree: git(['rev-parse', 'HEAD^{tree}']).stdout.trim() };
}

test('a non-ISO timestamp is refused instead of being reinterpreted', (t) => {
  const fx = fixture(t);
  for (const bad of ['Dec 4 2026', '0', '2026-02-30']) {
    const result = createTask(fx.root, {
      taskId: `t-iso-${bad.replace(/\W/g, '')}`, authorityKind: 'goal', authorityRef: '.deepstack/goal.md',
      authorityRevision: 'g-1', expectedRevision: BASE, baselineHeadSha: fx.head,
      authorizationRef: 'auth:manual', authorizationExpiresAt: bad, dispatchedBy: 'coordinator',
    });
    assert.equal(result.status, 'FAIL', `${bad} must be refused`);
    assert.equal(result.reason, 'invalid-authorization-expiry', bad);
  }
  const good = createTask(fx.root, {
    taskId: 't-iso-good', authorityKind: 'goal', authorityRef: '.deepstack/goal.md',
    authorityRevision: 'g-1', expectedRevision: BASE, baselineHeadSha: fx.head,
    authorizationRef: 'auth:manual', authorizationExpiresAt: '2037-01-01T00:00:00.000Z', dispatchedBy: 'coordinator',
  });
  assert.equal(good.status, 'PASS', JSON.stringify(good));
});

test('unordered CI runs still enforce their required jobs', () => {
  // A success run whose job list lacks the REQUIRED job: without the sort metadata the rerun
  // cannot be selected, but that must not waive the required-job check (it used to PASS).
  const result = judgeCiEvidence('a'.repeat(40), [{ name: 'web', requiredJobs: ['build-and-test'] }], [
    { workflowName: 'web', headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success',
      jobs: [{ name: 'other', status: 'completed', conclusion: 'success' }] },
  ]);
  assert.equal(result.status, 'FAIL');
  assert.ok(result.reasons.includes('web:missing-required-job:build-and-test'), JSON.stringify(result.reasons));
});

test('an escalation stops delivery but never retracts the achieved evidence rung', async (t) => {
  const fx = fixture(t);
  const taskId = 't-escalated-evidence';
  const run = (fn, params) => fn(fx.root, taskId, params);
  assert.equal(createTask(fx.root, {
    taskId, authorityKind: 'goal', authorityRef: '.deepstack/goal.md', authorityRevision: 'g-1',
    expectedRevision: BASE, baselineHeadSha: fx.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
  }).status, 'PASS');
  const { claimTask, completeTask, recordVerification, recordReview } = await import(ENVELOPE_URL);
  const { acquireWriter } = await import(pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href);
  const lease = acquireWriter(fx.root, 'executor');
  const rev = () => showEnvelope(fx.root, taskId).view.expectedRevision;
  assert.equal(run(claimTask, { attempt: 1, expectedRevision: rev(), owner: 'executor', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(run(completeTask, { attempt: 1, expectedRevision: rev(), candidateHeadSha: fx.head, candidateTreeSha: fx.tree, evidenceRefs: [`ci:1@${fx.tree}`], resultStatus: 'completed', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  assert.equal(run(recordVerification, { attempt: 1, evidenceRefs: [`ci:1@${fx.tree}`], verifiedBy: 'verifier' }).status, 'PASS');
  assert.equal(run(recordReview, { attempt: 1, reviewRef: `review:r@${fx.tree}`, independence: 'separate-session', adjudication: 'no-blockers', recordedBy: 'reviewer',
    reviewer: { sessionId: 's-r' }, executor: { sessionId: 's-e' } }).status, 'PASS');
  assert.equal(escalateTask(fx.root, taskId, { reason: 'human wants a look', escalatedBy: 'coordinator' }).status, 'PASS');
  const view = showEnvelope(fx.root, taskId).view;
  assert.equal(view.evidenceState, 'REVIEWED', 'the review happened; an escalation may not downgrade it');
  assert.equal(view.acceptance.deliveryEligible, false, 'the task is stopped; delivery waits on the human');
  assert.match(view.acceptance.basis, /escalat/i);
});
