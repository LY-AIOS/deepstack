import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/model-policy.mjs');

function runPolicy(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
}

test('default preset remains backwards compatible without extra preset keys', () => {
  const res = runPolicy(['增加一个跨 API 和前端的批量导出，并补测试。']);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.tier, 'L1');
  assert.equal(out.preset, undefined);
  assert.equal(out.stage, undefined);
  assert.equal(out.baseTier, undefined);
});

test('budget-sandwich respects explicit --stage plan, implement, and verify', () => {
  const planRes = runPolicy(['--preset', 'budget-sandwich', '--stage', 'plan', '解释这个缓存为什么保留']);
  assert.equal(planRes.status, 0, planRes.stderr);
  const planOut = JSON.parse(planRes.stdout);
  assert.equal(planOut.preset, 'budget-sandwich');
  assert.equal(planOut.stage, 'plan');
  assert.equal(planOut.baseTier, 'L0');
  assert.equal(planOut.tier, 'L0');
  assert.equal(planOut.reasoningBudget.suggestedTier, 'L1');

  const implRes = runPolicy(['--preset', 'budget-sandwich', '--stage', 'implement', '增加一个跨 API 和前端的批量导出']);
  assert.equal(implRes.status, 0, implRes.stderr);
  const implOut = JSON.parse(implRes.stdout);
  assert.equal(implOut.stage, 'implement');
  assert.equal(implOut.baseTier, 'L1');
  assert.equal(implOut.tier, 'L1');
  assert.equal(implOut.riskTier, 'L1');
  assert.equal(implOut.reasoningBudget.suggestedTier, 'L0');
  assert.equal(implOut.reasoningBudget.level, 'economy');
  assert.equal(implOut.reasoningBudget.riskDowngraded, false);
  assert.equal(implOut.reviewRequirement.level, 'structured-self-review');

  const verifyRes = runPolicy(['--preset', 'budget-sandwich', '--stage', 'verify', '检查改动结果']);
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  const verifyOut = JSON.parse(verifyRes.stdout);
  assert.equal(verifyOut.stage, 'verify');
  assert.equal(verifyOut.baseTier, 'L0');
  assert.equal(verifyOut.tier, 'L0');
  assert.equal(verifyOut.reasoningBudget.suggestedTier, 'L1');
  assert.equal(verifyOut.reasoningBudget.level, 'elevated');
});

test('budget-sandwich separates plan/verify budget elevation from L0 riskTier', () => {
  const planRes = runPolicy(['--preset', 'budget-sandwich', '--stage', 'plan', '解释这个缓存为什么保留']);
  assert.equal(planRes.status, 0, planRes.stderr);
  const planOut = JSON.parse(planRes.stdout);
  assert.equal(planOut.riskTier, 'L0');
  assert.equal(planOut.tier, 'L0');
  assert.equal(planOut.reasoningBudget.suggestedTier, 'L1');
  assert.equal(planOut.reasoningBudget.level, 'elevated');
});

test('budget-sandwich infers stage from prompt when --stage is omitted', () => {
  const planInferred = runPolicy(['--preset', 'budget-sandwich', '规划多租户权限拆分方案']);
  assert.equal(planInferred.status, 0);
  assert.equal(JSON.parse(planInferred.stdout).stage, 'plan');

  const verifyInferred = runPolicy(['--preset', 'budget-sandwich', '验收当前提交的测试结果']);
  assert.equal(verifyInferred.status, 0);
  assert.equal(JSON.parse(verifyInferred.stdout).stage, 'verify');

  const implInferred = runPolicy(['--preset', 'budget-sandwich', '给用户列表补一个分页参数']);
  assert.equal(implInferred.status, 0);
  const implOut = JSON.parse(implInferred.stdout);
  assert.equal(implOut.stage, 'implement');
  assert.equal(implOut.tier, 'L0');
});

test('budget-sandwich never downgrades L2 critical triggers on implement stage', () => {
  const res = runPolicy(['--preset', 'budget-sandwich', '--stage', 'implement', '把认证字段部署到生产环境']);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.baseTier, 'L2');
  assert.equal(out.tier, 'L2');
  assert.equal(out.fallback, '未确认');
});

test('model-policy rejects invalid --preset or --stage with exit code 2', () => {
  const badPreset = runPolicy(['--preset', 'turbo', 'test prompt']);
  assert.equal(badPreset.status, 2);

  const badStage = runPolicy(['--preset', 'budget-sandwich', '--stage', 'deploy', 'test prompt']);
  assert.equal(badStage.status, 2);

  const badRework = runPolicy(['--rework-count', '-1', 'test prompt']);
  assert.equal(badRework.status, 2);
});

test('failure, missing evidence, and rework escalate riskTier and enforce single-model L2 review fallback', () => {
  const l0Escalated = runPolicy(['--gate-failed', '给用户列表补一个分页参数']);
  assert.equal(l0Escalated.status, 0, l0Escalated.stderr);
  const l0Out = JSON.parse(l0Escalated.stdout);
  assert.equal(l0Out.baseRiskTier, 'L0');
  assert.equal(l0Out.riskTier, 'L1');
  assert.equal(l0Out.tier, 'L1');
  assert.equal(l0Out.escalation.escalated, true);
  assert.deepEqual(l0Out.escalation.reasons, ['gate-failed']);
  assert.equal(l0Out.reviewRequirement.level, 'structured-self-review');

  const l1Escalated = runPolicy([
    '--single-model',
    '--missing-evidence',
    '--rework-count',
    '2',
    '增加一个跨 API 和前端的批量导出',
  ]);
  assert.equal(l1Escalated.status, 0, l1Escalated.stderr);
  const l1Out = JSON.parse(l1Escalated.stdout);
  assert.equal(l1Out.baseRiskTier, 'L1');
  assert.equal(l1Out.riskTier, 'L2');
  assert.equal(l1Out.tier, 'L2');
  assert.equal(l1Out.fallback, 'SAME_MODEL_REVIEW');
  assert.equal(l1Out.reviewRequirement.independentReviewRequired, true);
  assert.equal(l1Out.reviewRequirement.pauseExternalWrite, true);
  assert.equal(l1Out.escalation.stopAndEscalate, true);

  const l2Ceiling = runPolicy(['--gate-failed', '把认证字段部署到生产环境']);
  assert.equal(l2Ceiling.status, 0, l2Ceiling.stderr);
  const l2Out = JSON.parse(l2Ceiling.stdout);
  assert.equal(l2Out.riskTier, 'L2');
  assert.equal(l2Out.escalation.atCeiling, true);
  assert.equal(l2Out.escalation.stopAndEscalate, true);
});
