const TIER_ORDER = ['L0', 'L1', 'L2'];

// Only inspect local clause punctuation and proximate negation; avoid bloated keyword rules.
const CRITICAL_RULES = [
  ['production', /生产|线上|\bprod\b|\bproduction\b|\bgo[- ]?live\b|\blive\s+(?:env|environment|system|traffic|cluster)\b/],
  ['data-migration', /数据迁移|数据库迁移|迁移数据|迁移到[^，。；]{0,12}(?:新库|新表|库)|\bdata[ -]?migrations?\b|\bdatabase[ -]?migrations?\b|\bschema\s+migrations?\b|\bmigrat(?:e|es|ed|ing|ion)\b|\bbackfill\b/],
  ['security', /认证|鉴权|密码|密钥|凭证|令牌|\bauth\b|\bjwt\b|\boauth\b|\bsso\b|\bmfa\b|\b2fa\b|(?:api|access|auth|bearer|refresh|session)\s+tokens?|\bcredentials?\b|\bsecurity\b/],
  ['permission', /权限|授予权限|\bpermissions?\b|\bprivileges?\b|access control|\brbac\b/],
  ['external-write', /提交|推送|合并|合入|合进|并入|发布|部署|上线|外部写入|\bcommits?\b|\bcommit(?:ted|ting)?\b|\bpush(?:es|ed|ing)?\b|\bmerg(?:e|es|ed|ing)\b|\breleas(?:e|es|ed|ing)\b|\bdeploy(?:s|ed|ing)?\b|\bpublis(?:h|hes|hed|ing)\b|\bterraform\s+apply\b|\bkubectl\s+apply\b|\bhelm\s+(?:install|upgrade)\b|\bgo[- ]live\b/],
  ['rollback', /回滚|不可逆|高代价|\broll\s*back\b|\brollback\b|\birreversible\b|恢复(?:生产|线上|数据库|数据|备份)|\brestor(?:e|es|ed|ing)\b/],
  ['deletion', /清理数据|删库|清空(?:表|数据|用户|数据库)|删除[^，。；]{0,8}(?:生产|线上|数据库|用户|表|记录|数据)|\bdrop\s+(?:table|database|schema|db)\b|\btruncat(?:e|es|ed|ing)\b|\bdelete\s+from\b|\bdelete\s+(?:all\s+)?(?:the\s+)?(?:records?|rows?|users?|data)\b/],
];

const ENGINEERING_RULES = [
  ['multi-file', /多文件|跨模块|跨仓库|多服务|跨\s*(?:api|前端|后端|测试)|多端|multi[ -]?file|cross[ -]?(?:module|repo|service|api)/],
  ['ambiguity', /需求歧义|多个方案|不确定|ambiguous|multiple options?/],
  ['regression', /回归|兼容性|缺少测试|regression|compatibility|without tests?/],
  ['architecture', /架构|设计方案|重构|行为不变|architecture|refactor|\bdesign\b(?!\s+tokens?\b)/],
  ['code-cleanup', /删除[^，。；]{0,16}(?:重复(?:代码|分支|实现)?|旧接口|死代码|无用代码)|去掉[^，。；]{0,12}重复|remove duplicate|duplicate branches|dead code/i],
];

export const CRITICAL_TRIGGER_NAMES = CRITICAL_RULES.map(([name]) => name);
export const ENGINEERING_TRIGGER_NAMES = ENGINEERING_RULES.map(([name]) => name);

function clausesOf(value) {
  // Sentence enders (including an ASCII period followed by space or end) reset negation scope.
  return value.split(/[，,。；;！？!?\n]|\.(?=\s|$)/).map((part) => part.trim()).filter(Boolean);
}

// Negation only counts when it can modify an action. Bare `no`/`without` are modifiers in
// "no downtime" / "no data loss", and 别 appears inside 区别/个别/特别/级别, so both are constrained.
// 别 is a negation only at a clause start or after an adverb/separator (先别, 也先别, 可别…).
// Inside 甄别/鉴别/派别/区别/特别/个别/级别/识别 it is part of the word, not a negation.
const NEGATION_MARKS = /先不要|不要|(?:^|[\s，,。；;！？!?\n先再也都就可千万一定还是并])别(?!的|忘)|勿|无需|不用|禁止|不可以|不能|不得|\bnever\b|\bnot\b|\bdon'?t\b|\bdo\s+not\b/g;
// A fresh demand between the negation and the keyword re-asserts the action.
const REASSERTION = /但是?|并且|同时|而且|而是|却|不过|然而|相反|改为|改成|直接|必须|需要|\bbut\b|\bhowever\b|\binstead\b|\byet\b|\brather\b|\bthen\b|\band\b|\bactually\b|\bstill\b|\bgo\s+ahead\b/;
const NEGATION_REACH = 48;

function negated(clause, matchIndex) {
  const before = clause.slice(0, matchIndex);
  const marks = [...before.matchAll(NEGATION_MARKS)];
  const last = marks.at(-1);
  if (!last) return false;
  const between = before.slice(last.index + last[0].length);
  // A negation far away from the keyword says nothing about it: fail closed and count the keyword.
  if (between.length > NEGATION_REACH) return false;
  return !REASSERTION.test(between);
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

function buildReasoningBudget(riskTier, preset, explicitStage, text, escalated) {
  if (preset === 'budget-sandwich') {
    const stage = explicitStage || inferStage(text);
    // An escalated task never drops below its escalated risk tier.
    const suggestedTier = riskTier === 'L2' || escalated ? riskTier : stage === 'plan' || stage === 'verify' ? 'L1' : 'L0';
    const level = riskTier === 'L2' ? 'high' : stage === 'implement' && !escalated ? 'economy' : 'elevated';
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

  const reasoningBudget = buildReasoningBudget(riskTier, preset, stage, text, shouldBump);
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

/**
 * P3: the model-policy CLI as a pure in-process runner. `scripts/model-policy.mjs` is a thin
 * wrapper over this (argv in, exitCode/stdout/stderr out); the plugin contract checker evaluates
 * every executable case through it WITHOUT spawning a Node process (~49 starts per run, ~700 per
 * full suite). tests/model-policy.test.mjs keeps a CLI-vs-lib differential assertion so the
 * wrapper and the parser can never drift apart silently. `readStdin` (CLI only) supplies the
 * fallback task text when argv carries none.
 */
export function runModelPolicyCli(rawArgs, { readStdin } = {}) {
  let independentReview = 'unknown';
  let preset = 'default';
  let stage = null;
  let gateFailed = false;
  let missingEvidence = false;
  let reworkCount = 0;
  let compact = false;
  const textParts = [];
  const bail = (message) => ({ exitCode: 2, stdout: '', stderr: `model-policy: ${message}\n` });

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--single-model') { independentReview = 'absent'; continue; }
    if (arg === '--independent-review') {
      const value = rawArgs[index + 1];
      if (!['unknown', 'absent', 'present'].includes(value)) return bail('--independent-review 只能是 unknown、absent 或 present');
      independentReview = value;
      index += 1;
      continue;
    }
    if (arg === '--preset') {
      const value = rawArgs[index + 1];
      if (!['default', 'budget-sandwich'].includes(value)) return bail('--preset 只能是 default 或 budget-sandwich');
      preset = value;
      index += 1;
      continue;
    }
    if (arg === '--stage') {
      const value = rawArgs[index + 1];
      if (!['plan', 'implement', 'verify'].includes(value)) return bail('--stage 只能是 plan、implement 或 verify');
      stage = value;
      index += 1;
      continue;
    }
    if (arg === '--gate-failed') { gateFailed = true; continue; }
    if (arg === '--compact') { compact = true; continue; }
    if (arg === '--missing-evidence') { missingEvidence = true; continue; }
    if (arg === '--rework-count') {
      const rawCount = rawArgs[index + 1];
      const parsed = Number(rawCount);
      if (!/^\d+$/.test(String(rawCount ?? '')) || !Number.isSafeInteger(parsed) || parsed < 0) {
        return bail('--rework-count 必须是非负整数');
      }
      reworkCount = parsed;
      index += 1;
      continue;
    }
    // An unknown option is a typo, never a silent no-op.
    if (arg.startsWith('--')) return bail(`unknown option ${arg}`);
    textParts.push(arg);
  }

  const input = textParts.join(' ').trim() || (readStdin ? String(readStdin()).trim() : '');
  if (!input) return bail('task text is required');

  const payload = evaluateModelPolicy(input, { independentReview, preset, stage, gateFailed, missingEvidence, reworkCount });
  // A clear L0 verdict carries no decision value in its constant fields: no escalation, fixed
  // review fallback, boilerplate budget. The compact form keeps exactly what the router must
  // transcribe (tier, triggers, fallback); anything that escalated or left L0 keeps the full payload.
  const compactable = compact && preset === 'default'
    && payload.tier === 'L0' && payload.baseRiskTier === 'L0' && payload.escalation.reasons.length === 0;
  const output = compactable
    ? { version: 1, tier: payload.tier, riskTier: payload.riskTier, triggers: payload.triggers, fallback: payload.fallback }
    : payload;
  return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: '' };
}
