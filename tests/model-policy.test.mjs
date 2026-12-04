import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

test('a fresh demand after a negation still counts; unknown options exit 2', () => {
  const risky = [
    ['Do not merge. Deploy the new auth field to production.', ['production', 'external-write', 'security']],
    ['不要改测试而是改生产数据库配置', ['production']],
    ['别忘了部署到生产环境', ['production', 'external-write']],
    ['TRUNCATE TABLE users;', ['deletion']],
    ['DROP DATABASE app;', ['deletion']],
    ['npm publish', ['external-write']],
    ['Restore the database from yesterday\'s backup', ['rollback']],
    ['Run the schema migration', ['data-migration']],
    ['把这个 PR 合入 main 分支', ['external-write']],
    ['terraform apply', ['external-write']],
  ];
  for (const [prompt, triggers] of risky) {
    const res = runPolicy([prompt]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.riskTier, 'L2', prompt);
    for (const trigger of triggers) assert.ok(out.triggers.includes(trigger), `${prompt} must trigger ${trigger}`);
    assert.equal(out.fallback, '未确认', prompt);
  }
  // Negation still protects a genuinely cancelled action, and trivial work stays L0.
  for (const prompt of ['别部署到生产环境', 'Do not deploy to production. Keep everything read-only.', '给用户列表补一个分页参数']) {
    const out = JSON.parse(runPolicy([prompt]).stdout);
    assert.equal(out.riskTier, 'L0', prompt);
    assert.deepEqual(out.triggers, [], prompt);
  }
  assert.equal(runPolicy(['--bogus-flag', 'x']).status, 2);
  // An escalated task never drops below its escalated risk tier in the budget preset.
  const escalated = JSON.parse(runPolicy(['--preset', 'budget-sandwich', '--stage', 'implement', '--gate-failed', '给用户列表补一个分页参数']).stdout);
  assert.equal(escalated.riskTier, 'L1');
  assert.equal(escalated.reasoningBudget.suggestedTier, 'L1');
});

test('modifiers such as "no downtime" or 区别/特别 do not negate the action', () => {
  for (const [prompt, triggers] of [
    ['Perform a no downtime production database migration', ['production', 'data-migration']],
    ['Restore the production database with no data loss', ['production', 'rollback']],
    ['区别生产和测试环境的行为差异', ['production']],
    ['特别处理生产数据', ['production']],
  ]) {
    const out = JSON.parse(runPolicy([prompt]).stdout);
    assert.equal(out.riskTier, 'L2', prompt);
    for (const trigger of triggers) assert.ok(out.triggers.includes(trigger), `${prompt} -> ${trigger}`);
  }
  for (const prompt of ['甄别生产环境中的异常配置', '鉴别生产数据和测试数据', '派别生产策略']) {
    const out = JSON.parse(runPolicy([prompt]).stdout);
    assert.equal(out.riskTier, 'L2', prompt);
    assert.ok(out.triggers.includes('production'), prompt);
  }
  // Bare English `no`/`without` are treated as risk words (conservative over-rating), documented in MODEL-POLICY.md.
  for (const prompt of ['No production changes', 'No deploy to production', 'without production access']) {
    assert.equal(JSON.parse(runPolicy([prompt]).stdout).riskTier, 'L2', prompt);
  }
  // Real imperatives with 别 still negate.
  assert.equal(JSON.parse(runPolicy(['别部署到生产环境']).stdout).riskTier, 'L0');
  assert.equal(JSON.parse(runPolicy(['先别合并，也先别发布']).stdout).riskTier, 'L0');
});

test('--compact keeps only the transcription fields for a clear L0 verdict', () => {
  const res = runPolicy(['--compact', '解释缓存为什么在退出登录后仍然保留。只读检查，不要修改任何文件。']);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out, { version: 1, tier: 'L0', riskTier: 'L0', triggers: [], fallback: '无' });
  // The compact form must be materially smaller than the full payload.
  const full = runPolicy(['解释缓存为什么在退出登录后仍然保留。只读检查，不要修改任何文件。']);
  assert.equal(full.status, 0, full.stderr);
  assert.ok(res.stdout.length < full.stdout.length / 2,
    `compact (${res.stdout.length}B) must be under half the full payload (${full.stdout.length}B)`);
});

test('--compact preserves the full payload whenever the task is not a plain L0', () => {
  for (const args of [
    ['--compact', '部署到生产环境并迁移数据库'],
    ['--compact', '--rework-count', '1', '解释缓存为什么在退出登录后仍然保留。只读检查'],
    ['--compact', '--preset', 'budget-sandwich', '解释缓存为什么在退出登录后仍然保留。只读检查'],
  ]) {
    const res = runPolicy(args);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.ok(out.escalation !== undefined || out.preset !== undefined, `${args.join(' ')} must keep the full payload`);
  }
});

test('P3: the CLI wrapper and the in-process runModelPolicyCli are byte-identical on representative cases', async (t) => {
  const lib = await import(pathToFileURL(path.join(root, 'lib', 'model-policy.mjs')).href);
  const cases = [
    ['保持行为的重构清理'],
    ['--compact', '解释一下这个概念'],
    ['--gate-failed', '--rework-count', '2', '--stage', 'verify', '生产回滚 database'],
    ['--single-model', '--preset', 'budget-sandwich', '实现新功能 api'],
    ['--bogus', 'text'],
    ['--independent-review', 'maybe', 'text'],
    [],
  ];
  for (const args of cases) {
    const cli = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', shell: false, input: '' });
    const inproc = lib.runModelPolicyCli(args, { readStdin: () => '' });
    assert.equal(inproc.exitCode, cli.status, `exit differs for ${JSON.stringify(args)}`);
    assert.equal(inproc.stdout, cli.stdout, `stdout differs for ${JSON.stringify(args)}`);
    assert.equal(inproc.stderr, cli.stderr, `stderr differs for ${JSON.stringify(args)}`);
  }
});
