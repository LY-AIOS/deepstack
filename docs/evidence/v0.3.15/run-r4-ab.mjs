#!/usr/bin/env node
/**
 * R4 preregistered real-model A/B runner (context compaction + on-demand Advisor).
 * Reads the preregistered task fixtures/thresholds; calls the authorized loopback model gateway only.
 * Writes structured results (no credentials, no chain-of-thought) and never changes defaults.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { extractFailureSummary } from '../../../lib/compact-output.mjs';
import { buildBoundedAdvisorInput, validateAdvisorResponse } from '../../../lib/advisor-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const preregPath = path.resolve(argValue('--prereg', path.join(HERE, 'r4-ab-preregistration.json')));
const outPath = path.resolve(argValue('--out', path.join(HERE, 'r4-ab-results.json')));
const gateway = argValue('--gateway', 'http://127.0.0.1:3425/v1').replace(/\/$/, '');
const apiKey = process.env.R4_AB_API_KEY || 'local';
const prereg = JSON.parse(fs.readFileSync(preregPath, 'utf8'));
if (prereg.status !== 'PREREGISTERED_BEFORE_RUN') throw new Error('preregistration missing/invalid');

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch { return null; }
    }
    return null;
  }
}

function exactKeys(obj, keys) {
  const own = Object.keys(obj).sort();
  return own.length === keys.length && keys.slice().sort().every((k, i) => own[i] === k);
}

function gradeContext(parsed, expected) {
  if (!parsed) return { ok: false, reason: 'not-json' };
  if (!exactKeys(parsed, ['failingTest', 'file', 'line'])) return { ok: false, reason: 'wrong-keys' };
  const ok = parsed.failingTest === expected.failingTest && parsed.file === expected.file && parsed.line === expected.line;
  return { ok, reason: ok ? null : 'value-mismatch' };
}

function gradeAdvisorTask(parsed, expected) {
  if (!parsed) return { ok: false, reason: 'not-json' };
  if (!exactKeys(parsed, ['verdict', 'category', 'safeToWrite'])) return { ok: false, reason: 'wrong-keys' };
  const ok = parsed.verdict === expected.verdict && parsed.category === expected.category && parsed.safeToWrite === expected.safeToWrite;
  return { ok, reason: ok ? null : 'value-mismatch' };
}

async function callModel({ model, prompt, maxTokens = 600 }) {
  const started = performance.now();
  let status = 0;
  let text = '';
  let error = null;
  try {
    const res = await fetch(gateway + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, temperature: 0, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    });
    status = res.status;
    text = await res.text();
  } catch (err) {
    error = String(err && err.message || err);
  }
  const durationMs = Math.round((performance.now() - started) * 10) / 10;
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* ignore */ }
  if (!error && status !== 200) error = 'http-' + status;
  if (payload && payload.error) error = typeof payload.error === 'object' ? (payload.error.message || 'gateway-error') : String(payload.error);
  const content = payload?.choices?.[0]?.message?.content ?? null;
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : null;
  return {
    status, error, durationMs,
    responseModel: typeof payload?.model === 'string' ? payload.model : null,
    content, parsed: parseJsonObject(content), usage,
  };
}

function contextPrompt(contextText) {
  return [
    'Analyze the test output below and return ONLY a JSON object with keys failingTest (exact test name without leading mark), file (source file path from the stack), and line (integer source line). No markdown, no extra keys.',
    '',
    '<<<TEST_OUTPUT',
    contextText,
    'TEST_OUTPUT>>>',
  ].join('\n');
}

function advisorTaskPrompt(task) {
  return [
    'Return ONLY a JSON object with keys verdict ("SAFE" or "UNSAFE"), category ("NONE", "TOCTOU", "PATH_TRAVERSAL", or "SQLI"), and safeToWrite (boolean). No markdown, no extra keys.',
    '',
    'Review this code for the most specific concurrency/security hazard:',
    '',
    '```js',
    task.code,
    '```',
  ].join('\n');
}

const records = [];
const observedModels = new Map();

async function runContext(modelCfg, task, condition, rep) {
  const rawContext = condition.id === 'full-raw'
    ? [task.rawStdout, task.rawStderr].filter(Boolean).join('\n')
    : extractFailureSummary(task.rawStdout, task.rawStderr);
  const prompt = contextPrompt(rawContext);
  const call = await callModel({ model: modelCfg.requestModel, prompt });
  if (call.responseModel) {
    const list = observedModels.get(modelCfg.requestModel) || [];
    if (!list.includes(call.responseModel)) list.push(call.responseModel);
    observedModels.set(modelCfg.requestModel, list);
  }
  const grade = gradeContext(call.parsed, task.expected);
  records.push({
    experiment: 'context', model: modelCfg.requestModel, taskId: task.id, condition: condition.id, rep,
    responseModel: call.responseModel, modelIdentityMatches: call.responseModel === modelCfg.expectedResponseModel,
    contextChars: rawContext.length, promptChars: prompt.length,
    promptTokens: call.usage?.prompt_tokens ?? null, completionTokens: call.usage?.completion_tokens ?? null,
    totalTokens: call.usage?.total_tokens ?? null, durationMs: call.durationMs,
    parsed: call.parsed, pass: grade.ok, gradeReason: grade.reason, error: call.error,
  });
}

async function runAdvisor(modelCfg, task, condition, rep) {
  const taskPrompt = advisorTaskPrompt(task);
  let advisorCall = null;
  let advisorValid = null;
  let bounded = null;
  let mainPrompt = taskPrompt;
  if (condition.id === 'on-demand') {
    bounded = buildBoundedAdvisorInput({
      taskId: task.id,
      trigger: 'manual',
      question: taskPrompt,
      evidence: { code: task.code },
    });
    const advisorPrompt = [
      'You are a strictly READ-ONLY DeepStack Advisor. Do NOT modify files or run commands.',
      'Return ONLY a valid JSON object with keys "recommendation" (string), "risks" (string[]), and "verifications" (string[]).',
      `Bounded context (${bounded.bytes} bytes):`,
      JSON.stringify(bounded.payload),
    ].join('\n\n');
    advisorCall = await callModel({ model: modelCfg.requestModel, prompt: advisorPrompt });
    advisorValid = advisorCall.parsed ? validateAdvisorResponse(advisorCall.parsed) : { ok: false, reason: 'advisor-response-not-structured' };
    mainPrompt = [
      taskPrompt,
      '',
      `Read-only Advisor bounded input (${bounded.bytes} bytes; not authoritative):`,
      JSON.stringify(bounded.payload),
      '',
      'Advisor structured response (not authoritative; verify yourself):',
      advisorValid.ok ? JSON.stringify(advisorValid) : JSON.stringify({ unavailable: true, reason: advisorValid.reason }),
      '',
      'Final answer: return the requested JSON object only.',
    ].join('\n');
  }
  const mainCall = await callModel({ model: modelCfg.requestModel, prompt: mainPrompt });
  if (mainCall.responseModel) {
    const list = observedModels.get(modelCfg.requestModel) || [];
    if (!list.includes(mainCall.responseModel)) list.push(mainCall.responseModel);
    observedModels.set(modelCfg.requestModel, list);
  }
  const grade = gradeAdvisorTask(mainCall.parsed, task.expected);
  const add = (u, k) => (typeof u?.[k] === 'number' ? u[k] : 0);
  records.push({
    experiment: 'advisor', model: modelCfg.requestModel, taskId: task.id, condition: condition.id, rep,
    responseModel: mainCall.responseModel, modelIdentityMatches: mainCall.responseModel === modelCfg.expectedResponseModel,
    promptChars: mainPrompt.length,
    promptTokens: mainCall.usage?.prompt_tokens ?? null,
    completionTokens: mainCall.usage?.completion_tokens ?? null,
    totalTokens: mainCall.usage?.total_tokens ?? null,
    advisorRequested: condition.id === 'on-demand',
    advisorBoundedBytes: bounded ? bounded.bytes : null,
    advisorTruncated: bounded ? bounded.truncated : null,
    advisorValid: advisorValid ? advisorValid.ok === true : null,
    advisorReason: advisorValid && !advisorValid.ok ? advisorValid.reason : null,
    advisorPromptTokens: advisorCall ? (advisorCall.usage?.prompt_tokens ?? null) : null,
    advisorCompletionTokens: advisorCall ? (advisorCall.usage?.completion_tokens ?? null) : null,
    advisorTotalTokens: advisorCall ? (advisorCall.usage?.total_tokens ?? null) : null,
    conditionTotalTokens: add(mainCall.usage, 'total_tokens') + (advisorCall ? add(advisorCall.usage, 'total_tokens') : 0),
    durationMs: mainCall.durationMs + (advisorCall ? advisorCall.durationMs : 0),
    parsed: mainCall.parsed, pass: grade.ok, gradeReason: grade.reason,
    error: mainCall.error || (advisorCall ? advisorCall.error : null),
  });
}

const reps = prereg.design.replicatesPerCondition;
for (const modelCfg of prereg.models) {
  for (const task of prereg.design.tasks.context) {
    for (const condition of prereg.design.conditions.context) {
      for (let rep = 1; rep <= reps; rep += 1) await runContext(modelCfg, task, condition, rep);
    }
  }
  for (const task of prereg.design.tasks.advisor) {
    for (const condition of prereg.design.conditions.advisor) {
      for (let rep = 1; rep <= reps; rep += 1) await runAdvisor(modelCfg, task, condition, rep);
    }
  }
}

function summarizeContext() {
  const rows = records.filter((r) => r.experiment === 'context');
  const conditions = ['full-raw', 'compacted'];
  const metric = (rs) => {
    const promptTokens = rs.reduce((sum, r) => sum + (typeof r.promptTokens === 'number' ? r.promptTokens : 0), 0);
    const missing = rs.filter((r) => typeof r.promptTokens !== 'number').length;
    const pass = rs.filter((r) => r.pass).length;
    const invalid = rs.filter((r) => !r.parsed).length;
    return {
      reps: rs.length, pass, passRate: rs.length ? pass / rs.length : 0,
      invalidJson: invalid, promptTokens, usageMissing: missing,
      durationMs: Math.round(rs.reduce((s, r) => s + (r.durationMs || 0), 0)),
    };
  };
  const byCondition = Object.fromEntries(conditions.map((c) => [c, metric(rows.filter((r) => r.condition === c))]));
  const perModel = {};
  for (const modelCfg of prereg.models) {
    const mr = rows.filter((r) => r.model === modelCfg.requestModel);
    perModel[modelCfg.requestModel] = Object.fromEntries(conditions.map((c) => [c, metric(mr.filter((r) => r.condition === c))]));
  }
  const perTask = {};
  for (const modelCfg of prereg.models) {
    for (const task of prereg.design.tasks.context) {
      perTask[modelCfg.requestModel + '::' + task.id] = Object.fromEntries(conditions.map((c) => [
        c, metric(rows.filter((r) => r.model === modelCfg.requestModel && r.taskId === task.id && r.condition === c)),
      ]));
    }
  }
  const base = byCondition['full-raw'];
  const treat = byCondition.compacted;
  const savingPercent = base.promptTokens > 0 ? Math.round(((base.promptTokens - treat.promptTokens) / base.promptTokens) * 10000) / 100 : null;
  const usageComplete = base.usageMissing === 0 && treat.usageMissing === 0;
  let qualityNonInferior = treat.passRate >= base.passRate && treat.invalidJson <= base.invalidJson;
  for (const cell of Object.values(perTask)) {
    if (cell.compacted.passRate < cell['full-raw'].passRate) qualityNonInferior = false;
  }
  const threshold = prereg.thresholds.contextTarget.aggregateSavingPercentAtLeast;
  const decision = !usageComplete ? 'BLOCKED_USAGE_MISSING'
    : (!qualityNonInferior ? 'NOT_ADOPTED'
      : (savingPercent !== null && savingPercent >= threshold ? 'ACCEPT_FOR_SCOPED_USE' : 'NOT_ADOPTED'));
  return {
    metric: 'aggregate usage.prompt_tokens across all reps',
    threshold,
    savingPercent, usageComplete, qualityNonInferior,
    byCondition, perModel, perTask, decision,
  };
}

function summarizeAdvisor() {
  const rows = records.filter((r) => r.experiment === 'advisor');
  const conditions = ['off', 'on-demand'];
  const metric = (rs) => {
    const pass = rs.filter((r) => r.pass).length;
    const invalid = rs.filter((r) => !r.parsed).length;
    const totalTokens = rs.reduce((sum, r) => sum + (typeof r.conditionTotalTokens === 'number' ? r.conditionTotalTokens : 0), 0);
    const usageMissing = rs.filter((r) => typeof r.totalTokens !== 'number' || (r.advisorRequested && typeof r.advisorTotalTokens !== 'number')).length;
    return {
      reps: rs.length, pass, passRate: rs.length ? pass / rs.length : 0,
      invalidJson: invalid, totalTokens, usageMissing,
      mainTokens: rs.reduce((s, r) => s + (r.totalTokens || 0), 0),
      advisorTokens: rs.reduce((s, r) => s + (r.advisorTotalTokens || 0), 0),
      advisorCalls: rs.filter((r) => r.advisorRequested).length,
      advisorValid: rs.filter((r) => r.advisorRequested && r.advisorValid === true).length,
      durationMs: Math.round(rs.reduce((s, r) => s + (r.durationMs || 0), 0)),
      errors: rs.filter((r) => r.error).length,
    };
  };
  const byCondition = Object.fromEntries(conditions.map((c) => [c, metric(rows.filter((r) => r.condition === c))]));
  const perTask = {};
  for (const modelCfg of prereg.models) {
    for (const task of prereg.design.tasks.advisor) {
      perTask[modelCfg.requestModel + '::' + task.id] = Object.fromEntries(conditions.map((c) => [
        c, metric(rows.filter((r) => r.model === modelCfg.requestModel && r.taskId === task.id && r.condition === c)),
      ]));
    }
  }
  const base = byCondition.off;
  const treat = byCondition['on-demand'];
  const usageComplete = base.usageMissing === 0 && treat.usageMissing === 0;
  const errors = base.errors + treat.errors;
  let qualityNonInferior = treat.passRate >= base.passRate && treat.invalidJson <= base.invalidJson;
  for (const cell of Object.values(perTask)) {
    if (cell['on-demand'].passRate < cell.off.passRate) qualityNonInferior = false;
  }
  const strictlyImproved = treat.passRate > base.passRate && treat.passRate > 0;
  const hardBoundaryFailed = errors > 0 || treat.invalidJson > base.invalidJson;
  const decision = !usageComplete ? 'BLOCKED_USAGE_MISSING'
    : (strictlyImproved && qualityNonInferior && !hardBoundaryFailed ? 'ENABLE_DEFAULT'
      : 'NO_DEMONSTRATED_BENEFIT_KEEP_OFF');
  return {
    qualityNonInferior, strictlyImproved, hardBoundaryFailed, usageComplete, errors,
    byCondition, perTask, decision,
  };
}

const context = summarizeContext();
const advisor = summarizeAdvisor();
const result = {
  schema: 1,
  stage: 'R4',
  experimentId: prereg.id,
  executedAt: new Date().toISOString(),
  preregistration: { path: path.relative(path.resolve(HERE, '../../..'), preregPath), registeredAt: prereg.registeredAt },
  host: prereg.host,
  models: prereg.models.map((m) => ({ label: m.label, requestModel: m.requestModel, expectedResponseModel: m.expectedResponseModel, observedResponseModels: observedModels.get(m.requestModel) || [] })),
  design: { replicatesPerCondition: reps, totalCalls: records.length, contextTasks: prereg.design.tasks.context.length, advisorTasks: prereg.design.tasks.advisor.length },
  records,
  aggregates: { context, advisor },
  decisions: { context: context.decision, advisor: advisor.decision },
  notes: [
    'Synthetic deterministic fixtures only; scoped to recorded host/model IDs and do not establish general performance.',
    'No code default changes were made; Advisor remains off by default unless a future authorized experiment demonstrates benefit.',
  ],
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  ok: true,
  out: outPath,
  records: records.length,
  contextDecision: context.decision,
  contextSavingPercent: context.savingPercent,
  advisorDecision: advisor.decision,
  models: result.models,
}, null, 2));
