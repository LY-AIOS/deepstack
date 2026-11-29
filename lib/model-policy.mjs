const TIER_ORDER = ['L0', 'L1', 'L2'];

// Only inspect local clause punctuation and proximate negation; avoid bloated keyword rules.
const CRITICAL_RULES = [
  ['production', /生产|线上环境|线上|production|\bprod\b/],
  ['data-migration', /数据迁移|数据库迁移|迁移数据|迁移到[^，。；]{0,12}(?:新库|新表|库)|data[ -]?migration|database[ -]?migration|backfill|migrate\b/i],
  ['security', /认证|鉴权|密码|密钥|凭证|令牌|auth field|\bauth\b|(?:api|access|auth|bearer|refresh|session)\s+tokens?|\bcredentials?\b|\bsecurity\b/],
  ['permission', /权限|授予权限|\bpermission\b|\bprivilege\b|access control/],
  ['external-write', /提交|推送|合并|发布|部署|上线|外部写入|\bcommit\b|\bpush\b|\bmerge\b|\brelease\b|\bdeploy\b/],
  ['rollback', /回滚|不可逆|高代价|\brollback\b|\birreversible\b|恢复(?:生产|线上|数据库|数据|备份)/],
  ['deletion', /清理数据|删库|清空(?:表|数据|用户|数据库)|删除[^，。；]{0,8}(?:生产|线上|数据库|用户|表|记录|数据)|drop table|delete records?/],
];

const ENGINEERING_RULES = [
  ['multi-file', /多文件|跨模块|跨仓库|多服务|跨\s*(?:api|前端|后端|测试)|多端|multi[ -]?file|cross[ -]?(?:module|repo|service|api)/],
  ['ambiguity', /需求歧义|多个方案|不确定|ambiguous|multiple options?/],
  ['regression', /回归|兼容性|缺少测试|regression|compatibility|without tests?/],
  ['architecture', /架构|设计方案|重构|行为不变|architecture|refactor|\bdesign\b(?!\s+tokens?\b)/],
  ['code-cleanup', /删除[^，。；]{0,16}(?:重复(?:代码|分支|实现)?|旧接口|死代码|无用代码)|去掉[^，。；]{0,12}重复|remove duplicate|duplicate branches|dead code/i],
];

function clausesOf(value) {
  return value.split(/[，,。；;！？!?\n]/).map((part) => part.trim()).filter(Boolean);
}

function negated(clause, matchIndex) {
  const before = clause.slice(0, matchIndex);
  const marks = [...before.matchAll(/先不要|不要|先别|别(?!的)|勿|无需|不用|禁止|不可以|不能|不得|don't|do not/g)];
  const last = marks.at(-1);
  if (!last) return false;
  const between = before.slice(last.index + last[0].length);
  return !/(?:但是?|并且|同时|而且)|直接|必须|需要/.test(between);
}

function falseFriend(clause, name, matchIndex, raw) {
  if (name !== 'external-write') return false;
  const tail = clause.slice(matchIndex);
  if ((raw === '发布' || raw === 'release') && /^(?:发布(?:说明|记录|笔记|日志)|release notes)/.test(tail)) return true;
  if ((raw === '合并' || raw === 'merge') && /^(?:合并冲突|merge conflict)/.test(tail)) return true;
  return false;
}

function collect(clause, rules, found) {
  for (const [name, pattern] of rules) {
    for (const match of clause.matchAll(new RegExp(pattern.source, 'g'))) {
      if (falseFriend(clause, name, match.index, match[0])) continue;
      if (negated(clause, match.index)) continue;
      found.add(name);
    }
  }
}

function bumpTier(tier) {
  const idx = TIER_ORDER.indexOf(tier);
  if (idx < 0 || idx >= TIER_ORDER.length - 1) return TIER_ORDER[TIER_ORDER.length - 1];
  return TIER_ORDER[idx + 1];
}

function inferStage(text) {
  if (/规划|架构|设计方案|拆解|澄清需求|interrogate|architect|\bplan\b/i.test(text)) return 'plan';
  if (/验收|审查|评审|复核|review[- ]?evidence|\breview\b|\baudit\b|\bverify\b/i.test(text)) return 'verify';
  return 'implement';
}

function buildReasoningBudget(riskTier, preset, explicitStage, text) {
  if (preset === 'budget-sandwich') {
    const stage = explicitStage || inferStage(text);
    const suggestedTier = riskTier === 'L2' ? 'L2' : stage === 'plan' || stage === 'verify' ? 'L1' : 'L0';
    const level = riskTier === 'L2' ? 'high' : stage === 'implement' ? 'economy' : 'elevated';
    return { preset: 'budget-sandwich', stage, level, suggestedTier, riskDowngraded: false };
  }
  return {
    preset: 'default',
    stage: explicitStage || null,
    level: riskTier === 'L2' ? 'high' : 'standard',
    suggestedTier: riskTier,
    riskDowngraded: false,
  };
}

function buildReviewRequirement(riskTier, independentReview) {
  if (riskTier === 'L2') {
    const fallback =
      independentReview === 'absent'
        ? 'SAME_MODEL_REVIEW'
        : independentReview === 'present'
          ? '无'
          : '未确认';
    return {
      level: 'independent-review',
      independentReviewRequired: true,
      independentReview,
      fallback,
      pauseExternalWrite: independentReview !== 'present',
    };
  }
  return {
    level: riskTier === 'L1' ? 'structured-self-review' : 'standard-checks',
    independentReviewRequired: false,
    independentReview,
    fallback: '无',
    pauseExternalWrite: false,
  };
}

/**
 * Evaluate task risk tier, reasoning budget suggestion, and review requirement separately.
 * Reasoning budget presets never lower riskTier.
 */
export function evaluateModelPolicy(
  input,
  {
    independentReview = 'unknown',
    preset = 'default',
    stage = null,
    gateFailed = false,
    missingEvidence = false,
    reworkCount = 0,
  } = {},
) {
  const text = String(input || '').trim().toLocaleLowerCase('zh-CN');
  const critical = new Set();
  const engineering = new Set();
  for (const clause of clausesOf(text)) {
    collect(clause, CRITICAL_RULES, critical);
    collect(clause, ENGINEERING_RULES, engineering);
  }

  const baseRiskTier = critical.size ? 'L2' : engineering.size ? 'L1' : 'L0';
  const escalationReasons = [];
  if (gateFailed) escalationReasons.push('gate-failed');
  if (missingEvidence) escalationReasons.push('missing-evidence');
  if (reworkCount >= 2) escalationReasons.push('repeated-rework');
  else if (reworkCount === 1) escalationReasons.push('rework');

  const shouldBump = escalationReasons.length > 0;
  const riskTier = shouldBump ? bumpTier(baseRiskTier) : baseRiskTier;
  const atCeiling = shouldBump && baseRiskTier === 'L2';
  const stopAndEscalate = reworkCount >= 2 || (baseRiskTier === 'L2' && shouldBump);

  const reasoningBudget = buildReasoningBudget(riskTier, preset, stage, text);
  const reviewRequirement = buildReviewRequirement(riskTier, independentReview);

  const payload = {
    version: 1,
    source: 'deterministic-preflight',
    tier: riskTier,
    riskTier,
    baseRiskTier,
    fallback: reviewRequirement.fallback,
    independentReview,
    triggers: [...critical, ...engineering],
    availableModels: '未确认',
    reasoningBudget,
    reviewRequirement,
    escalation: {
      escalated: riskTier !== baseRiskTier,
      from: baseRiskTier,
      to: riskTier,
      reasons: escalationReasons,
      atCeiling,
      stopAndEscalate,
    },
  };

  if (preset === 'budget-sandwich') {
    payload.preset = 'budget-sandwich';
    payload.stage = reasoningBudget.stage;
    payload.baseTier = baseRiskTier;
  }

  return payload;
}
