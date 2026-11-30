import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeCiEvidence } from '../lib/ci-evidence.mjs';
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const jobs = [{ name: 'test', status: 'completed', conclusion: 'success' }];
const success = (workflowName, headSha = a) => ({ workflowName, headSha, status: 'completed', conclusion: 'success', jobs });
test('only exact SHA of every required workflow passes', () => {
  assert.equal(judgeCiEvidence(a, ['web', 'api'], [success('web'), success('api')]).status, 'PASS');
  assert.equal(judgeCiEvidence(a, ['web', 'api'], [success('web'), success('api', b)]).status, 'UNKNOWN');
});
test('missing workflow and pending are UNKNOWN, never PASS', () => {
  assert.equal(judgeCiEvidence(a, ['web'], []).status, 'UNKNOWN');
  assert.equal(judgeCiEvidence(a, ['web'], [{ ...success('web'), status: 'in_progress', conclusion: null }]).status, 'UNKNOWN');
  assert.equal(judgeCiEvidence(a, [], [success('web')]).status, 'UNKNOWN');
});
test('failed workflow or invalid SHA cannot be promoted', () => {
  assert.equal(judgeCiEvidence(a, ['web'], [{ ...success('web'), conclusion: 'failure' }]).status, 'FAIL');
  assert.equal(judgeCiEvidence('abc', ['web'], [success('web')]).status, 'FAIL');
});
test('re-run success after earlier failure yields PASS with historical warning', () => {
  const res = judgeCiEvidence(a, ['web'], [
    { ...success('web'), databaseId: 10, createdAt: '2026-11-27T10:00:00Z', conclusion: 'failure' },
    { ...success('web'), databaseId: 11, createdAt: '2026-11-27T10:05:00Z', conclusion: 'success' },
  ]);
  assert.equal(res.status, 'PASS');
  assert.deepEqual(res.warnings, ['web:previous-non-success(1)']);
});
test('newer failure after earlier pass yields FAIL', () => {
  const res = judgeCiEvidence(a, ['web'], [
    { ...success('web'), databaseId: 20, createdAt: '2026-11-27T10:00:00Z', conclusion: 'success' },
    { ...success('web'), databaseId: 21, createdAt: '2026-11-27T10:05:00Z', conclusion: 'failure' },
  ]);
  assert.equal(res.status, 'FAIL');
});
test('unordered runs without timestamps or databaseId fall back conservatively to FAIL', () => {
  const res = judgeCiEvidence(a, ['web'], [
    { ...success('web'), conclusion: 'failure' },
    { ...success('web'), conclusion: 'success' },
  ]);
  assert.equal(res.status, 'FAIL');
});

test('workflow identity collision, path matching, zero-job, all-skipped, missing required job, and rerun attempts', () => {
  // Two distinct workflows sharing the same display name -> FAIL on ambiguous identity
  const collision = judgeCiEvidence(a, ['validate'], [
    { ...success('validate'), databaseId: 100, workflowDatabaseId: 1, workflowPath: '.github/workflows/validate.yml' },
    { ...success('validate'), databaseId: 101, workflowDatabaseId: 2, workflowPath: '.github/workflows/fake.yml' },
  ]);
  assert.equal(collision.status, 'FAIL');
  assert.ok(collision.reasons.includes('validate:ambiguous-workflow-identity'), JSON.stringify(collision));

  // Matching by exact workflow path resolves collision cleanly
  const byPath = judgeCiEvidence(a, [{ name: 'validate', path: '.github/workflows/validate.yml', requiredJobs: ['validate (ubuntu-latest, 20)', 'validate-windows'] }], [
    {
      ...success('validate'),
      databaseId: 100,
      workflowDatabaseId: 1,
      workflowPath: '.github/workflows/validate.yml',
      jobs: [
        { name: 'validate (ubuntu-latest, 20)', status: 'completed', conclusion: 'success' },
        { name: 'validate-windows', status: 'completed', conclusion: 'success' },
      ],
    },
    {
      ...success('validate'),
      databaseId: 101,
      workflowDatabaseId: 2,
      workflowPath: '.github/workflows/fake.yml',
      jobs: [],
    },
  ]);
  assert.equal(byPath.status, 'PASS', JSON.stringify(byPath));

  // Zero executed jobs cannot claim PASS even if run conclusion is success
  const zeroJobs = judgeCiEvidence(a, ['validate'], [
    { ...success('validate'), databaseId: 102, workflowDatabaseId: 1, jobs: [] },
  ]);
  assert.equal(zeroJobs.status, 'FAIL');
  assert.ok(zeroJobs.reasons.includes('validate:no-jobs-executed'));

  // All-skipped jobs cannot claim PASS
  const allSkipped = judgeCiEvidence(a, ['validate'], [
    {
      ...success('validate'),
      databaseId: 103,
      workflowDatabaseId: 1,
      jobs: [{ name: 'validate (ubuntu-latest, 20)', status: 'completed', conclusion: 'skipped' }],
    },
  ]);
  assert.equal(allSkipped.status, 'FAIL');
  assert.ok(allSkipped.reasons.includes('validate:all-jobs-skipped'));

  // Skipped run conclusion is explicitly flagged
  const skippedRun = judgeCiEvidence(a, ['validate'], [
    { ...success('validate'), databaseId: 104, conclusion: 'skipped' },
  ]);
  assert.equal(skippedRun.status, 'FAIL');
  assert.ok(skippedRun.reasons.includes('validate:skipped'));

  // Missing or skipped required job fails even when another job passes
  const missingReqJob = judgeCiEvidence(a, [{ name: 'validate', requiredJobs: ['validate-windows'] }], [
    {
      ...success('validate'),
      databaseId: 105,
      jobs: [{ name: 'validate (ubuntu-latest, 20)', status: 'completed', conclusion: 'success' }],
    },
  ]);
  assert.equal(missingReqJob.status, 'FAIL');
  assert.ok(missingReqJob.reasons.includes('validate:missing-required-job:validate-windows'));

  // Required job present in runs without jobs array -> UNKNOWN (unverified)
  const noJobsRun = { ...success('validate'), databaseId: 106 };
  delete noJobsRun.jobs;
  const unverifiedJobs = judgeCiEvidence(a, [{ name: 'validate', requiredJobs: ['validate-windows'] }], [noJobsRun]);
  assert.equal(unverifiedJobs.status, 'UNKNOWN');
  assert.ok(unverifiedJobs.reasons.includes('validate:jobs-unverified'));

  // Rerun attempt > 1 on same databaseId takes latest attempt and emits warning
  const rerun = judgeCiEvidence(a, ['validate'], [
    { ...success('validate'), databaseId: 200, attempt: 1, conclusion: 'failure' },
    { ...success('validate'), databaseId: 200, attempt: 2, conclusion: 'success', jobs: [{ name: 'test', status: 'completed', conclusion: 'success' }] },
  ]);
  assert.equal(rerun.status, 'PASS');
  assert.ok(rerun.warnings.some((w) => w.includes('rerun-attempt(2)')), JSON.stringify(rerun));
});

test('a successful run whose jobs could not be read is UNKNOWN, never PASS', () => {
  const unhydrated = { workflowName: 'web', headSha: a, status: 'completed', conclusion: 'success' };
  const res = judgeCiEvidence(a, ['web'], [unhydrated]);
  assert.equal(res.status, 'UNKNOWN');
  assert.ok(res.reasons.includes('web:jobs-unverified'), JSON.stringify(res));
  // Explicit required jobs must not change the outcome either.
  const withRequired = judgeCiEvidence(a, [{ name: 'web', requiredJobs: ['test'] }], [unhydrated]);
  assert.equal(withRequired.status, 'UNKNOWN');
});
