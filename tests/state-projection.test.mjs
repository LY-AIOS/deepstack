import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { projectTaskEvidence } from '../lib/state-projection.mjs';
import { collectWorkbenchRuntimeSnapshotAsync } from '../extensions/deepstack-pi/lib/workbench-state.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const TREE_A = '1'.repeat(40);
const TREE_B = '2'.repeat(40);

const baseTask = {
  taskId: 'task-1',
  attempt: 2,
  candidateHead: SHA_A,
  candidateTree: TREE_A,
  taskSessionBound: true,
};
const goodReview = {
  taskId: 'task-1',
  attempt: 2,
  candidateSha: SHA_A,
  candidateTree: TREE_A,
  status: 'PASS',
  identityTrust: 'caller-declared',
};
const goodCi = {
  taskId: 'task-1',
  attempt: 2,
  commitSha: SHA_A,
  candidateTree: TREE_A,
  status: 'PASS',
  runId: 123,
};

test('shared projection: fully bound task/review/CI yields the same normalized PASS verdict', () => {
  const p = projectTaskEvidence({ ...baseTask, reviewEvidence: goodReview, ciEvidence: goodCi });
  assert.equal(p.review.binding, 'bound');
  assert.equal(p.review.status, 'PASS');
  assert.equal(p.ci.binding, 'bound');
  assert.equal(p.ci.status, 'PASS');
  assert.deepEqual(p.problemCodes, ['review-identity-caller-declared']);
  assert.deepEqual(p.normalizedVerdict, {
    ciStatus: 'PASS',
    ciRawStatus: 'PASS',
    ciEvidenceBinding: 'bound',
    reviewStatus: 'PASS',
    reviewRawStatus: 'PASS',
    reviewEvidenceBinding: 'bound',
    reviewEvidenceGrade: 'experimental-isolated-lab',
  });
});

test('shared projection: wrong candidate tree/SHA/attempt/task never becomes current PASS', () => {
  const treeWrong = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, candidateTree: TREE_B },
    ciEvidence: { ...goodCi, candidateTree: TREE_B },
  });
  assert.equal(treeWrong.review.binding, 'stale-tree');
  assert.equal(treeWrong.review.status, 'UNKNOWN');
  assert.equal(treeWrong.ci.binding, 'stale-tree');
  assert.equal(treeWrong.ci.status, 'UNKNOWN');
  assert.equal(treeWrong.review.rawStatus, 'PASS');
  assert.equal(treeWrong.ci.rawStatus, 'PASS');
  assert.ok(treeWrong.problemCodes.includes('review-evidence-stale-tree'));
  assert.ok(treeWrong.problemCodes.includes('ci-evidence-stale-tree'));

  const shaWrong = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, candidateSha: SHA_B },
    ciEvidence: { ...goodCi, commitSha: SHA_B },
  });
  assert.equal(shaWrong.review.binding, 'stale-candidate');
  assert.equal(shaWrong.ci.binding, 'stale-candidate');
  assert.equal(shaWrong.review.status, 'UNKNOWN');
  assert.equal(shaWrong.ci.status, 'UNKNOWN');

  const attemptWrong = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, attempt: 1 },
    ciEvidence: { ...goodCi, attempt: 1 },
  });
  assert.equal(attemptWrong.review.binding, 'stale-attempt');
  assert.equal(attemptWrong.ci.binding, 'stale-attempt');
  assert.equal(attemptWrong.review.status, 'UNKNOWN');
  assert.equal(attemptWrong.ci.status, 'UNKNOWN');

  const taskWrong = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, taskId: 'task-other' },
    ciEvidence: { ...goodCi, taskId: 'task-other' },
  });
  assert.equal(taskWrong.review.binding, 'stale-task');
  assert.equal(taskWrong.ci.binding, 'stale-task');
  assert.equal(taskWrong.review.status, 'UNKNOWN');
  assert.equal(taskWrong.ci.status, 'UNKNOWN');
});

test('shared projection: unbound or incomplete evidence stays effective UNKNOWN with raw status retained', () => {
  const unbound = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { status: 'PASS' },
    ciEvidence: { status: 'PASS' },
  });
  assert.equal(unbound.review.binding, 'unverified-task');
  assert.equal(unbound.review.status, 'UNKNOWN');
  assert.equal(unbound.review.rawStatus, 'PASS');
  assert.equal(unbound.ci.binding, 'unbound-external');
  assert.equal(unbound.ci.status, 'UNKNOWN');
  assert.equal(unbound.ci.rawStatus, 'PASS');
  assert.ok(unbound.problemCodes.includes('ci-evidence-unbound'));
  assert.ok(unbound.problemCodes.includes('review-evidence-unverified-task'));

  const treeMissing = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, candidateTree: undefined },
  });
  assert.equal(treeMissing.review.binding, 'unverified-tree');
  assert.equal(treeMissing.review.status, 'UNKNOWN');

  const candidateMissing = projectTaskEvidence({
    ...baseTask,
    reviewEvidence: { ...goodReview, candidateSha: undefined },
  });
  assert.equal(candidateMissing.review.binding, 'unverified-candidate');
  assert.equal(candidateMissing.review.status, 'UNKNOWN');

  const attemptMissingForCiWithTaskOnly = projectTaskEvidence({
    ...baseTask,
    ciEvidence: { taskId: 'task-1', status: 'PASS' },
  });
  assert.equal(attemptMissingForCiWithTaskOnly.ci.binding, 'unverified-candidate');
  assert.equal(attemptMissingForCiWithTaskOnly.ci.status, 'UNKNOWN');
});

test('shared projection: malformed candidate identities are flagged and never bound', () => {
  const badHead = projectTaskEvidence({
    taskId: 'task-1',
    attempt: 1,
    candidateHead: 'deadbeef',
    candidateTree: TREE_A,
    reviewEvidence: { taskId: 'task-1', attempt: 1, candidateSha: 'deadbeef', candidateTree: TREE_A, status: 'PASS' },
  });
  assert.equal(badHead.review.binding, 'unverified-candidate');
  assert.equal(badHead.review.status, 'UNKNOWN');
  assert.ok(badHead.problemCodes.includes('candidate-sha-invalid'));

  const badTree = projectTaskEvidence({
    taskId: 'task-1',
    attempt: 1,
    candidateHead: SHA_A,
    candidateTree: 'nope',
    reviewEvidence: { taskId: 'task-1', attempt: 1, candidateSha: SHA_A, candidateTree: 'nope', status: 'PASS' },
  });
  assert.equal(badTree.review.binding, 'unverified-tree');
  assert.ok(badTree.problemCodes.includes('candidate-tree-invalid'));
});

test('real workbench consumer uses the shared projection for the displayed task snapshot', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0315-proj-'));
  try {
    const dsDir = path.join(repo, '.deepstack');
    const taskDir = path.join(dsDir, 'envelopes', 'task-1');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ taskId: 'task-1' }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '2.terminal.json'), JSON.stringify({
      attempt: 2, class: 'terminal', candidateHeadSha: SHA_A, candidateTreeSha: TREE_A,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({ taskId: 'task-1', attempt: 2 }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({ ...goodReview, candidateTree: TREE_B }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'ci-evidence.json'), JSON.stringify({ ...goodCi, candidateTree: TREE_B }), 'utf8');

    const snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap.projectionSchema, 1);
    assert.equal(snap.normalizedVerdict.reviewEvidenceBinding, 'stale-tree');
    assert.equal(snap.normalizedVerdict.ciEvidenceBinding, 'stale-tree');
    assert.equal(snap.reviewStatus, 'UNKNOWN');
    assert.equal(snap.ciStatus, 'UNKNOWN');
    assert.equal(snap.reviewRawStatus, 'PASS');
    assert.equal(snap.ciRawStatus, 'PASS');
    assert.deepEqual(snap.normalizedVerdict, projectTaskEvidence({
      ...baseTask,
      taskSessionBound: false,
      reviewEvidence: { ...goodReview, candidateTree: TREE_B },
      ciEvidence: { ...goodCi, candidateTree: TREE_B },
    }).normalizedVerdict);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('workbench fails closed to UNKNOWN when core projection modules are unavailable', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0315-nocore-'));
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0315-emptyroot-'));
  try {
    const dsDir = path.join(repo, '.deepstack');
    const taskDir = path.join(dsDir, 'envelopes', 'task-1');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ taskId: 'task-1' }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '2.terminal.json'), JSON.stringify({
      attempt: 2, class: 'terminal', candidateHeadSha: SHA_A, candidateTreeSha: TREE_A,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({ taskId: 'task-1', attempt: 2 }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify(goodReview), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'ci-evidence.json'), JSON.stringify(goodCi), 'utf8');

    const snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: emptyRoot });
    assert.equal(snap.projectionSchema, 0);
    assert.equal(snap.reviewStatus, 'UNKNOWN');
    assert.equal(snap.ciStatus, 'UNKNOWN');
    assert.equal(snap.reviewRawStatus, 'PASS');
    assert.equal(snap.ciRawStatus, 'PASS');
    assert.equal(snap.reviewEvidenceBinding, 'unverified');
    assert.equal(snap.ciEvidenceBinding, 'unverified');
    assert.equal(snap.configStatus, 'NOT_CONFIGURED');
    assert.ok(snap.recovery.problemCodes.includes('review-evidence-unverified'));
    assert.ok(snap.recovery.problemCodes.includes('ci-evidence-unverified'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});
