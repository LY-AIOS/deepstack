import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeReviewEvidence, mergePolicies } from '../lib/review-evidence.mjs';
const parent = 'a'.repeat(40), tree = 'b'.repeat(40), commit = 'c'.repeat(40);
const ci = { status: 'PASS', sha: commit, workflows: { validate: 'PASS' }, reasons: [] };
const required = { requiredWorkflows: ['validate'], requiredLocalChecks: [{ component: 'backend', category: 'test' }] };
const evidence = { source: 'index-matched-worktree', status: 'PASS', checkStatus: 'PASS', headSha: parent,
  indexTreeSha: tree, check: { component: 'backend', category: 'test' } };
const input = { commitSha: commit, parentSha: parent, treeSha: tree, policy: required, ci, checks: [evidence] };
test('exact parent/tree + required local checks + CI only yields review readiness', () => {
  const result = judgeReviewEvidence(input);
  assert.equal(result.status, 'READY_FOR_HUMAN_REVIEW');
  assert.equal(result.ownerVerdict, 'WAIT_HUMAN');
  // Readiness never claims the local checks were verified: they are unsigned caller input.
  assert.equal(result.checksTrust, 'self-reported-unsigned');
  assert.ok(result.evidenceLimitations.some((line) => /not signed attestations/.test(line)));
  assert.equal(judgeReviewEvidence({ ...input, checks: [], policy: { ...required, requiredLocalChecks: [] } }).checksTrust, 'not-collected');
});
test('acceptance-defining artifacts are protected wherever they live', () => {
  const protectedFiles = [
    'scripts/verify.mjs',
    'lib/review-evidence.mjs',
    'tests/review-evidence.test.mjs',
    'evals/verification-suite.json',
    'fixtures/quality-gate/mixed/spawner.mjs',
    'skills/deepstack/SKILL.md',
    'templates/hooks/git-pre-push.sh',
    '.github/workflows/validate.yml',
    'deepstack.config.json',
    'package.json',
    'packages/foo/package.json',
    '.npmrc',
    'nested/.npmrc',
    '.gitattributes',
    '.gitmodules',
    'AGENTS.md',
  ];
  for (const file of protectedFiles) {
    const result = judgeReviewEvidence({ ...input, policy: required, baselinePolicy: required, changedFiles: [file], ci, checks: [evidence] });
    assert.equal(result.status, 'BLOCKED', file);
    assert.ok(result.reasons.includes('acceptance-criteria-modified'), file);
  }
  const unrelated = judgeReviewEvidence({ ...input, policy: required, baselinePolicy: required, changedFiles: ['docs/README-extra.md'], ci, checks: [evidence] });
  assert.equal(unrelated.status, 'READY_FOR_HUMAN_REVIEW');
});
test('merging policies keeps a path entry path-based', () => {
  const merged = mergePolicies(
    { requiredWorkflows: ['.github/workflows/validate.yml'], requiredLocalChecks: [] },
    { requiredWorkflows: [{ path: '.github/workflows/validate.yml', requiredJobs: ['validate-windows'] }], requiredLocalChecks: [] },
  );
  assert.deepEqual(merged.requiredWorkflows, [{ path: '.github/workflows/validate.yml', requiredJobs: ['validate-windows'] }]);
  assert.equal(merged.requiredWorkflows[0].name, undefined);
});
test('wrong tree or different parent cannot be promoted', () => {
  assert.notEqual(judgeReviewEvidence({ ...input, treeSha: 'd'.repeat(40) }).status, 'READY_FOR_HUMAN_REVIEW');
  assert.notEqual(judgeReviewEvidence({ ...input, parentSha: 'd'.repeat(40) }).status, 'READY_FOR_HUMAN_REVIEW');
});
test('missing local evidence or failed CI is not ready', () => {
  assert.equal(judgeReviewEvidence({ ...input, checks: [] }).status, 'INCOMPLETE');
  assert.equal(judgeReviewEvidence({ ...input, ci: { ...ci, status: 'UNKNOWN' } }).status, 'INCOMPLETE');
  assert.equal(judgeReviewEvidence({ ...input, ci: { ...ci, status: 'FAIL' } }).status, 'BLOCKED');
});
test('missing required policy cannot pass, even if CI happens to be green', () => {
  assert.equal(judgeReviewEvidence({ ...input, policy: {} }).status, 'INCOMPLETE');
});
test('checking some other category cannot satisfy required one', () => {
  assert.equal(judgeReviewEvidence({ ...input, checks: [{ ...evidence, check: { category: 'lint', component: 'backend' } }] }).status, 'INCOMPLETE');
});
test('local staged report can be omitted only by an explicit no-local-checks policy', () => {
  assert.equal(judgeReviewEvidence({ ...input, checks: [], policy: { ...required, requiredLocalChecks: [] } }).status, 'READY_FOR_HUMAN_REVIEW');
});
test('merge commit passes when requiredLocalChecks is empty and CI passes', () => {
  const mergeRes = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    parentShas: [parent, 'd'.repeat(40)],
    treeSha: tree,
    policy: { ...required, requiredLocalChecks: [] },
    ci,
    checks: [],
  });
  assert.equal(mergeRes.status, 'READY_FOR_HUMAN_REVIEW');
  assert.equal(mergeRes.isMergeCommit, true);
  assert.equal(mergeRes.parentShas.length, 2);
});
test('merge commit is INCOMPLETE when requiredLocalChecks is non-empty', () => {
  const mergeRes = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    parentShas: [parent, 'd'.repeat(40)],
    treeSha: tree,
    policy: required,
    ci,
    checks: [evidence],
  });
  assert.equal(mergeRes.status, 'INCOMPLETE');
  assert.ok(mergeRes.reasons.includes('merge-commit-not-supported-for-staged-binding'));
});
test('merge commit with failed CI is BLOCKED', () => {
  const mergeRes = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    parentShas: [parent, 'd'.repeat(40)],
    treeSha: tree,
    policy: { ...required, requiredLocalChecks: [] },
    ci: { ...ci, status: 'FAIL', workflows: { validate: 'FAIL' } },
    checks: [],
  });
  assert.equal(mergeRes.status, 'BLOCKED');
  assert.equal(mergeRes.isMergeCommit, true);
});

test('pending commit cannot weaken baseline verification policy or silently modify acceptance files', () => {
  const baselinePolicy = {
    requiredWorkflows: ['validate'],
    requiredLocalChecks: [{ component: 'backend', category: 'test' }],
  };
  const weakenedPolicy = {
    requiredWorkflows: ['validate'],
    requiredLocalChecks: [],
  };

  const weakened = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    treeSha: tree,
    policy: weakenedPolicy,
    baselinePolicy,
    ci,
    checks: [],
  });
  assert.equal(weakened.status, 'BLOCKED');
  assert.ok(weakened.reasons.includes('verification-policy-weakened'), JSON.stringify(weakened));
  assert.equal(weakened.policyAudit.weakened, true);
  assert.equal(weakened.trustBoundaries.localChecks, 'caller-self-reported-unsigned');

  const editedWorkflow = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    treeSha: tree,
    policy: required,
    baselinePolicy: required,
    changedFiles: ['src/app.mjs', '.github/workflows/validate.yml'],
    ci,
    checks: [evidence],
  });
  assert.equal(editedWorkflow.status, 'BLOCKED');
  assert.ok(editedWorkflow.reasons.includes('acceptance-criteria-modified'), JSON.stringify(editedWorkflow));
  assert.deepEqual(editedWorkflow.policyAudit.modifiedAcceptanceFiles, ['.github/workflows/validate.yml']);

  // Explicit --allow-policy-change lifts the block ONLY when baseline + new requirements are both satisfied
  const authorizedChange = judgeReviewEvidence({
    commitSha: commit,
    parentSha: parent,
    treeSha: tree,
    policy: required,
    baselinePolicy: required,
    changedFiles: ['.github/workflows/validate.yml'],
    allowPolicyChange: true,
    ci,
    checks: [evidence],
  });
  assert.equal(authorizedChange.status, 'READY_FOR_HUMAN_REVIEW');
  assert.equal(authorizedChange.ownerVerdict, 'WAIT_HUMAN');

  const merged = mergePolicies(
    { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
    { requiredWorkflows: [{ name: 'validate', requiredJobs: ['validate-windows'] }], requiredLocalChecks: [] },
  );
  assert.deepEqual(merged.requiredWorkflows, [{ name: 'validate', requiredJobs: ['validate-windows'] }]);
});
