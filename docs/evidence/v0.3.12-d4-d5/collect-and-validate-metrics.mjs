#!/usr/bin/env node
/**
 * D4/D5 Real-Agent Joint Acceptance Metrics Collector & Anti-Fabrication Validator.
 *
 * Pure Node.js ESM with zero external dependencies.
 * - Parses Pi CLI / Pi-Web session JSONL transcripts for real token & tool/git usage.
 * - Validates run records against metrics-schema.json AND honesty invariants:
 *   PASS requires real LLM tokens (> 0) and full acceptance/review/CI PASS;
 *   TIMEOUT / INCOMPLETE runs are rejected from passing medians.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const VALID_CATEGORIES = new Set(['T1-small-bugfix', 'T2-cross-file-feature', 'T3-fault-recovery-review']);
const VALID_MODES = new Set(['traditional-full-governance', 'native-managed']);
const VALID_TIERS = new Set(['local', 'strong-coding']);
const VALID_STATUSES = new Set(['PASS', 'FAIL', 'INCOMPLETE', 'TIMEOUT']);

export function extractPiTranscriptMetrics(jsonlText) {
  const lines = String(jsonlText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let llmTurns = 0;
  let toolCalls = 0;
  let gitCalls = 0;
  let abortedTurns = 0;
  let parseErrors = 0;

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      parseErrors += 1;
      continue;
    }
    const msg = ev?.message || ev;
    if (msg?.role === 'assistant' || ev?.type === 'message_end') {
      const usage = msg?.usage || ev?.usage;
      if (usage && typeof usage === 'object') {
        const inp = Number(usage.input ?? usage.inputTokens ?? usage.prompt_tokens ?? 0);
        const out = Number(usage.output ?? usage.outputTokens ?? usage.completion_tokens ?? 0);
        const tot = Number(usage.totalTokens ?? usage.total_tokens ?? (inp + out));
        if (Number.isFinite(inp) && inp >= 0) inputTokens += Math.trunc(inp);
        if (Number.isFinite(out) && out >= 0) outputTokens += Math.trunc(out);
        if (Number.isFinite(tot) && tot >= 0) totalTokens += Math.trunc(tot);
        llmTurns += 1;
      }
      if (msg?.stopReason === 'aborted' || ev?.aborted === true) {
        abortedTurns += 1;
      }
    }
    if (ev?.type === 'tool_execution_start' || ev?.type === 'tool_call') {
      toolCalls += 1;
      const toolName = String(ev?.toolName || ev?.name || '').toLowerCase();
      const cmd = String(ev?.args?.command || ev?.input?.command || '');
      if ((toolName === 'bash' || toolName === 'powershell') && /\bgit\b/.test(cmd)) {
        gitCalls += 1;
      }
    }
    if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        if (block?.type === 'toolCall' || block?.type === 'tool_use') {
          toolCalls += 1;
          const cmd = String(block?.arguments?.command || block?.input?.command || '');
          if (/\bgit\b/.test(cmd)) gitCalls += 1;
        }
      }
    }
  }

  if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
    totalTokens = inputTokens + outputTokens;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    llmTurns,
    toolCalls,
    gitCalls,
    abortedTurns,
    parseErrors,
  };
}

export function validateRunRecord(record, { expectedManifestSha256 = null } = {}) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, errors: ['record-not-object'] };
  }
  if (record.schema !== 1) errors.push('invalid-schema');
  if (typeof record.runId !== 'string' || !record.runId.trim()) errors.push('missing-runId');
  if (!VALID_CATEGORIES.has(record.taskCategory)) errors.push('invalid-taskCategory');
  if (!VALID_MODES.has(record.pathMode)) errors.push('invalid-pathMode');
  if (!VALID_TIERS.has(record.modelTier)) errors.push('invalid-modelTier');
  if (typeof record.modelId !== 'string' || !record.modelId.trim()) errors.push('missing-modelId');
  if (!SHA40_RE.test(String(record.deepstackCommitSha || ''))) errors.push('invalid-deepstackCommitSha');
  if (!SHA64_RE.test(String(record.buildManifestSha256 || ''))) {
    errors.push('invalid-buildManifestSha256');
  } else if (expectedManifestSha256 && record.buildManifestSha256 !== expectedManifestSha256) {
    errors.push('buildManifestSha256-mismatch');
  }
  if (!VALID_STATUSES.has(record.status)) errors.push('invalid-status');

  const m = record.metrics;
  if (!m || typeof m !== 'object') {
    errors.push('missing-metrics');
  } else {
    if (typeof m.passed !== 'boolean') errors.push('metrics-passed-not-boolean');
    for (const numKey of ['totalWallMs', 'llmWaitMs', 'governanceMs']) {
      if (typeof m[numKey] !== 'number' || !Number.isFinite(m[numKey]) || m[numKey] < 0) {
        errors.push(`invalid-metric-${numKey}`);
      }
    }
    for (const intKey of ['inputTokens', 'outputTokens', 'totalTokens', 'toolCalls', 'gitCalls', 'humanInterventions', 'autoRepairCount', 'reworkAttempts']) {
      if (!Number.isInteger(m[intKey]) || m[intKey] < 0) {
        errors.push(`invalid-metric-${intKey}`);
      }
    }
    if (typeof m.revocationTested !== 'boolean') errors.push('invalid-metric-revocationTested');
    if (m.revocationBlockedCleanly !== null && typeof m.revocationBlockedCleanly !== 'boolean') {
      errors.push('invalid-metric-revocationBlockedCleanly');
    }

    // Anti-fabrication invariants:
    if (record.status === 'PASS') {
      if (m.passed !== true) errors.push('pass-status-requires-passed-true');
      if (m.totalTokens <= 0) errors.push('zero-llm-tokens-cannot-claim-d4d5-pass');
    }
    if (record.status === 'TIMEOUT' || record.status === 'INCOMPLETE' || record.status === 'FAIL') {
      if (m.passed === true) errors.push('non-pass-status-cannot-have-passed-true');
    }
  }

  const acc = record.acceptance;
  if (!acc || typeof acc !== 'object') {
    errors.push('missing-acceptance');
  } else {
    if (record.status === 'PASS') {
      if (!SHA40_RE.test(String(acc.candidateSha || ''))) errors.push('pass-requires-candidateSha');
      if (acc.ciStatus !== 'PASS') errors.push('pass-requires-ci-pass');
      if (acc.envelopeVerifyStatus !== 'PASS') errors.push('pass-requires-envelope-verify-pass');
      if (acc.independentReviewStatus !== 'PASS') errors.push('pass-requires-independent-review-pass');
      if (record.pathMode === 'native-managed' && acc.externalPolicyAccepted !== true) {
        errors.push('managed-pass-requires-externalPolicyAccepted');
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function aggregateD4D5Comparison(records) {
  const groups = new Map();
  for (const r of records) {
    const key = `${r.taskCategory}|${r.modelTier}|${r.pathMode}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const summary = [];
  for (const [key, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [taskCategory, modelTier, pathMode] = key.split('|');
    const passing = list.filter((r) => r.status === 'PASS' && r.metrics?.passed === true);
    const timeouts = list.filter((r) => r.status === 'TIMEOUT');
    const incomplete = list.filter((r) => r.status === 'INCOMPLETE');
    const failed = list.filter((r) => r.status === 'FAIL');
    summary.push({
      taskCategory,
      modelTier,
      pathMode,
      runs: list.length,
      passCount: passing.length,
      failCount: failed.length,
      timeoutCount: timeouts.length,
      incompleteCount: incomplete.length,
      passRate: Number((passing.length / list.length).toFixed(4)),
      // Strictly exclude TIMEOUT / INCOMPLETE / FAIL from normal completion medians.
      medianPassWallMs: median(passing.map((r) => r.metrics.totalWallMs)),
      medianPassTokens: median(passing.map((r) => r.metrics.totalTokens)),
      medianToolCalls: median(passing.map((r) => r.metrics.toolCalls)),
      medianGitCalls: median(passing.map((r) => r.metrics.gitCalls)),
      externalAcceptedCount: passing.filter((r) => r.acceptance?.externalPolicyAccepted === true).length,
    });
  }
  return { schema: 1, groups: summary };
}

function runCli(argv) {
  const cmd = argv[0];
  if (cmd === '--extract-transcript' && argv[1]) {
    const text = fs.readFileSync(argv[1], 'utf8');
    console.log(JSON.stringify(extractPiTranscriptMetrics(text), null, 2));
    return;
  }
  if (cmd === '--validate-record' && argv[1]) {
    const rec = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    const res = validateRunRecord(rec);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (cmd === '--aggregate' && argv.length > 1) {
    const records = [];
    for (const target of argv.slice(1)) {
      const abs = path.resolve(target);
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(abs).sort()) {
          if (name.endsWith('.json') && name !== 'metrics-schema.json') {
            records.push(JSON.parse(fs.readFileSync(path.join(abs, name), 'utf8')));
          }
        }
      } else {
        records.push(JSON.parse(fs.readFileSync(abs, 'utf8')));
      }
    }
    const invalid = records.map((r) => ({ runId: r?.runId || 'unknown', ...validateRunRecord(r) })).filter((v) => !v.ok);
    if (invalid.length > 0) {
      console.error(JSON.stringify({ ok: false, invalid }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, ...aggregateD4D5Comparison(records) }, null, 2));
    return;
  }
  console.error('Usage: node collect-and-validate-metrics.mjs <--extract-transcript <file.jsonl>|--validate-record <record.json>|--aggregate <files-or-dirs...>>');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
