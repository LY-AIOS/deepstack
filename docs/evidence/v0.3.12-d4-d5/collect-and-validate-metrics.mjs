#!/usr/bin/env node
/**
 * D4/D5 Real-Agent Joint Acceptance Structural & Consistency Validator.
 *
 * IMPORTANT: This module is a structural and consistency validator ONLY, NOT a fact attester.
 * Trusted facts (candidate SHA, transcript usage, OS write-FD checks, independent verification,
 * and independent review) MUST be collected by the AIOS-OPS control plane. Candidate self-reported
 * PASS claims are rejected.
 *
 * Pure Node.js ESM with zero external dependencies.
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
const SHELL_TOOLS = new Set(['bash', 'powershell', 'sh', 'zsh']);
const VALIDATOR_META = Object.freeze({
  validatorRole: 'structural-and-consistency-validator-not-fact-attester',
  trustAssumption: 'trusted-facts-must-be-collected-by-aios-ops-control-plane',
});

function nonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

function isNonNegNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Splits unquoted shell command segments on `;`, `&&`, `||`, `|`, `\n` and checks
 * whether any segment invokes `git` as a command executable (skipping leading env assignments).
 * Quotes (`'...'`, `"..."`) and non-shell tools are never counted as shell git invocations.
 */
function shellCommandInvokesGit(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  let stripped = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      stripped += ' ';
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
      stripped += ' ';
    } else if (ch === '\\' && i + 1 < cmd.length) {
      stripped += cmd[i + 1];
      i += 1;
    } else {
      stripped += ch;
    }
  }
  const segments = stripped.split(/(?:&&|\|\||[;\n|()])/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx += 1;
    }
    const exe = tokens[idx];
    if (exe === 'git' || exe === 'git.exe' || (exe && /(?:^|[\\/])git(?:\.exe)?$/.test(exe))) {
      return true;
    }
  }
  return false;
}

export function extractPiTranscriptMetrics(jsonlText, { observedGitProcessCount = null } = {}) {
  const lines = String(jsonlText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const events = [];
  let parseErrors = 0;
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      parseErrors += 1;
    }
  }

  const hasPerMessageEvents = events.some((ev) => ev?.type === 'message' || ev?.type === 'message_end');
  const seenMessageIds = new Set();
  const seenUsageEntryIds = new Set();
  const seenToolCalls = new Map();
  const seenUserBashIds = new Set();

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let llmTurns = 0;
  let abortedTurns = 0;
  let duplicateMessagesSkipped = 0;
  let duplicateToolCallsSkipped = 0;
  let missingAssistantUsage = false;
  let missingAssistantDuration = false;
  let unkeyedAssistantMessages = 0;
  let unkeyedToolCalls = 0;
  let llmDurationMs = 0;
  let userBashCalls = 0;

  function recordToolCall(id, toolName, argsObj) {
    const normalizedName = String(toolName || '').toLowerCase();
    const rawArgsText = argsObj ? JSON.stringify(argsObj) : '';
    const command = String(argsObj?.command || '');
    if (nonEmptyStr(id)) {
      if (seenToolCalls.has(id)) {
        duplicateToolCallsSkipped += 1;
        const prev = seenToolCalls.get(id);
        if (!prev.toolName && normalizedName) prev.toolName = normalizedName;
        if (!prev.command && command) prev.command = command;
        if (!prev.rawArgsText && rawArgsText) prev.rawArgsText = rawArgsText;
      } else {
        seenToolCalls.set(id, { toolName: normalizedName, command, rawArgsText });
      }
    } else {
      unkeyedToolCalls += 1;
    }
  }

  function processAssistantMessage(msg, fallbackId = null) {
    const msgKey = msg?.id || msg?.responseId || fallbackId || null;
    if (nonEmptyStr(msgKey)) {
      if (seenMessageIds.has(msgKey)) {
        duplicateMessagesSkipped += 1;
        // Still inspect toolCalls for idempotent toolCallId registration.
        if (Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            if (block?.type === 'toolCall' || block?.type === 'tool_use') {
              recordToolCall(block.id || block.toolCallId, block.name || block.toolName, block.arguments || block.input);
            }
          }
        }
        return;
      }
      seenMessageIds.add(msgKey);
    } else {
      unkeyedAssistantMessages += 1;
    }

    llmTurns += 1;
    if (msg?.stopReason === 'aborted') abortedTurns += 1;

    const usage = msg?.usage;
    const inp = usage && typeof usage === 'object' ? (usage.input ?? usage.inputTokens ?? usage.prompt_tokens) : undefined;
    const out = usage && typeof usage === 'object' ? (usage.output ?? usage.outputTokens ?? usage.completion_tokens) : undefined;
    if (!isNonNegNum(inp) || !isNonNegNum(out)) {
      missingAssistantUsage = true;
    } else {
      const cr = isNonNegNum(usage.cacheRead) ? Math.trunc(usage.cacheRead) : 0;
      const cw = isNonNegNum(usage.cacheWrite) ? Math.trunc(usage.cacheWrite) : 0;
      const rs = isNonNegNum(usage.reasoning) ? Math.trunc(usage.reasoning) : 0;
      const totRaw = usage.totalTokens ?? usage.total_tokens;
      const tot = isNonNegNum(totRaw) ? Math.trunc(totRaw) : (Math.trunc(inp) + Math.trunc(out) + cr + cw);
      inputTokens += Math.trunc(inp);
      outputTokens += Math.trunc(out);
      cacheReadTokens += cr;
      cacheWriteTokens += cw;
      reasoningTokens += rs;
      totalTokens += tot;
    }

    if (isNonNegNum(msg?.durationMs)) {
      llmDurationMs += msg.durationMs;
    } else {
      missingAssistantDuration = true;
    }

    if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        if (block?.type === 'toolCall' || block?.type === 'tool_use') {
          recordToolCall(block.id || block.toolCallId, block.name || block.toolName, block.arguments || block.input);
        }
      }
    }
  }

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    // Streaming delta/start/update events never represent final authoritative turns.
    if (ev.type === 'message_start' || ev.type === 'message_update' || ev.type === 'tool_execution_update' || ev.type === 'turn_start' || ev.type === 'agent_start') {
      continue;
    }

    if (ev.type === 'message' || ev.type === 'message_end') {
      const msg = ev.message || ev;
      if (msg?.role === 'assistant') {
        processAssistantMessage(msg, ev.id || null);
      } else if (msg?.role === 'toolResult' && nonEmptyStr(msg.toolCallId)) {
        if (!seenToolCalls.has(msg.toolCallId)) {
          seenToolCalls.set(msg.toolCallId, {
            toolName: String(msg.toolName || '').toLowerCase(),
            command: '',
            rawArgsText: '',
          });
        }
      } else if (msg?.role === 'bashExecution') {
        const bashKey = ev.id || `bash:${msg.timestamp ?? ''}:${msg.command ?? ''}`;
        if (!seenUserBashIds.has(bashKey)) {
          seenUserBashIds.add(bashKey);
          userBashCalls += 1;
        }
      }
      continue;
    }

    if (ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end' || ev.type === 'tool_call') {
      recordToolCall(ev.toolCallId || ev.id, ev.toolName || ev.name, ev.args || ev.arguments || ev.input);
      continue;
    }

    if (ev.type === 'usage' || ev.type === 'compaction' || ev.type === 'branch_summary') {
      if (ev.usage && typeof ev.usage === 'object') {
        const uKey = ev.id || `${ev.type}:${ev.timestamp || seenUsageEntryIds.size}`;
        if (!seenUsageEntryIds.has(uKey)) {
          seenUsageEntryIds.add(uKey);
          const inp = ev.usage.input ?? ev.usage.inputTokens ?? 0;
          const out = ev.usage.output ?? ev.usage.outputTokens ?? 0;
          const cr = isNonNegNum(ev.usage.cacheRead) ? Math.trunc(ev.usage.cacheRead) : 0;
          const cw = isNonNegNum(ev.usage.cacheWrite) ? Math.trunc(ev.usage.cacheWrite) : 0;
          const rs = isNonNegNum(ev.usage.reasoning) ? Math.trunc(ev.usage.reasoning) : 0;
          const tot = ev.usage.totalTokens ?? (inp + out + cr + cw);
          if (isNonNegNum(inp) && isNonNegNum(out) && isNonNegNum(tot)) {
            inputTokens += Math.trunc(inp);
            outputTokens += Math.trunc(out);
            cacheReadTokens += cr;
            cacheWriteTokens += cw;
            reasoningTokens += rs;
            totalTokens += Math.trunc(tot);
          }
        }
      }
      continue;
    }

    // Fallback for summary-only event streams without per-message events.
    if (!hasPerMessageEvents && ev.type === 'turn_end' && ev.message?.role === 'assistant') {
      processAssistantMessage(ev.message, null);
    } else if (!hasPerMessageEvents && ev.type === 'agent_end' && Array.isArray(ev.messages)) {
      for (const m of ev.messages) {
        if (m?.role === 'assistant') processAssistantMessage(m, null);
      }
    }
  }

  let gitToolCalls = 0;
  let gitMentionToolCalls = 0;
  for (const call of seenToolCalls.values()) {
    if (/\bgit\b|\.git\b/.test(call.rawArgsText) || /\bgit\b|\.git\b/.test(call.command)) {
      gitMentionToolCalls += 1;
    }
    if (SHELL_TOOLS.has(call.toolName) && shellCommandInvokesGit(call.command)) {
      gitToolCalls += 1;
    }
  }

  const corruptOrEmpty = lines.length === 0 || parseErrors > 0;
  const tokensReliable = !corruptOrEmpty && !missingAssistantUsage && !(hasPerMessageEvents && unkeyedAssistantMessages > 0 && duplicateMessagesSkipped > 0);
  const toolsReliable = !corruptOrEmpty && unkeyedToolCalls === 0;
  const durationReliable = !corruptOrEmpty && llmTurns > 0 && !missingAssistantDuration;

  return {
    ...VALIDATOR_META,
    transcriptComplete: !corruptOrEmpty && tokensReliable && toolsReliable,
    inputTokens: tokensReliable ? inputTokens : 'UNKNOWN',
    outputTokens: tokensReliable ? outputTokens : 'UNKNOWN',
    cacheReadTokens: tokensReliable ? cacheReadTokens : 'UNKNOWN',
    cacheWriteTokens: tokensReliable ? cacheWriteTokens : 'UNKNOWN',
    reasoningTokens: tokensReliable ? reasoningTokens : 'UNKNOWN',
    totalTokens: tokensReliable ? totalTokens : 'UNKNOWN',
    llmDurationMs: durationReliable ? llmDurationMs : 'UNKNOWN',
    llmTurns: corruptOrEmpty ? 'UNKNOWN' : llmTurns,
    toolCalls: toolsReliable ? seenToolCalls.size : 'UNKNOWN',
    userBashCalls: corruptOrEmpty ? 'UNKNOWN' : userBashCalls,
    gitToolCalls: toolsReliable ? gitToolCalls : 'UNKNOWN',
    gitMentionToolCalls: toolsReliable ? gitMentionToolCalls : 'UNKNOWN',
    gitProcessCount: isNonNegInt(observedGitProcessCount) ? observedGitProcessCount : 'UNKNOWN',
    gitProcessCountNote: isNonNegInt(observedGitProcessCount)
      ? 'observed-by-control-plane-process-trace'
      : 'UNKNOWN: session JSONL cannot reliably observe OS git child-process count',
    duplicateMessagesSkipped,
    duplicateToolCallsSkipped,
    abortedTurns,
    parseErrors,
  };
}

function validateNonNegOrUnknown(val, label, errors, { allowUnknown = true, integer = false } = {}) {
  if (val === 'UNKNOWN') {
    if (!allowUnknown) errors.push(`${label}-cannot-be-unknown-for-pass`);
    return;
  }
  const ok = integer ? isNonNegInt(val) : isNonNegNum(val);
  if (!ok) errors.push(`invalid-metric-${label}`);
}

export function validateRunRecord(
  record,
  { expectedManifestSha256 = null, expectedDeepstackCommitSha = null } = {},
) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ...VALIDATOR_META, ok: false, errors: ['record-not-object'] };
  }
  if (record.schema !== 1) errors.push('invalid-schema');
  if (!nonEmptyStr(record.runId)) errors.push('missing-runId');
  if (!VALID_CATEGORIES.has(record.taskCategory)) errors.push('invalid-taskCategory');
  if (!VALID_MODES.has(record.pathMode)) errors.push('invalid-pathMode');
  if (!VALID_TIERS.has(record.modelTier)) errors.push('invalid-modelTier');
  if (!nonEmptyStr(record.modelId)) errors.push('missing-modelId');

  if (!SHA40_RE.test(String(record.deepstackCommitSha || ''))) {
    errors.push('invalid-deepstackCommitSha');
  } else if (expectedDeepstackCommitSha && record.deepstackCommitSha !== expectedDeepstackCommitSha) {
    errors.push('deepstackCommitSha-mismatch');
  }

  if (!SHA64_RE.test(String(record.buildManifestSha256 || ''))) {
    errors.push('invalid-buildManifestSha256');
  } else if (expectedManifestSha256 && record.buildManifestSha256 !== expectedManifestSha256) {
    errors.push('buildManifestSha256-mismatch');
  }

  if (!VALID_STATUSES.has(record.status)) errors.push('invalid-status');

  // K03: Reject candidate self-reported PASS / untrusted provenance.
  const prov = record.provenance;
  if (!prov || typeof prov !== 'object' || Array.isArray(prov)) {
    errors.push('missing-provenance');
  } else {
    if (prov.collector !== 'aios-ops-control-plane' || prov.trustedControlPlane !== true) {
      errors.push('untrusted-or-candidate-self-reported-provenance');
    }
  }

  const m = record.metrics;
  const isPass = record.status === 'PASS';
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    errors.push('missing-metrics');
  } else {
    if (typeof m.passed !== 'boolean') errors.push('metrics-passed-not-boolean');
    validateNonNegOrUnknown(m.totalWallMs, 'totalWallMs', errors, { allowUnknown: !isPass });
    validateNonNegOrUnknown(m.llmWaitMs, 'llmWaitMs', errors, { allowUnknown: true });
    validateNonNegOrUnknown(m.governanceMs, 'governanceMs', errors, { allowUnknown: true });
    validateNonNegOrUnknown(m.inputTokens, 'inputTokens', errors, { allowUnknown: !isPass, integer: true });
    validateNonNegOrUnknown(m.outputTokens, 'outputTokens', errors, { allowUnknown: !isPass, integer: true });
    validateNonNegOrUnknown(m.totalTokens, 'totalTokens', errors, { allowUnknown: !isPass, integer: true });
    if (m.cacheReadTokens !== undefined) validateNonNegOrUnknown(m.cacheReadTokens, 'cacheReadTokens', errors, { allowUnknown: true, integer: true });
    if (m.cacheWriteTokens !== undefined) validateNonNegOrUnknown(m.cacheWriteTokens, 'cacheWriteTokens', errors, { allowUnknown: true, integer: true });
    if (m.reasoningTokens !== undefined) validateNonNegOrUnknown(m.reasoningTokens, 'reasoningTokens', errors, { allowUnknown: true, integer: true });
    validateNonNegOrUnknown(m.toolCalls, 'toolCalls', errors, { allowUnknown: !isPass, integer: true });
    validateNonNegOrUnknown(m.gitToolCalls, 'gitToolCalls', errors, { allowUnknown: !isPass, integer: true });

    if (m.gitProcessCount !== 'UNKNOWN') {
      if (!isNonNegInt(m.gitProcessCount)) {
        errors.push('invalid-metric-gitProcessCount');
      } else if (m.gitProcessCountSource !== 'os-trace' && m.gitProcessCountSource !== 'git-wrapper') {
        errors.push('estimated-gitProcessCount-forbidden');
      }
    }

    for (const intKey of ['humanInterventions', 'autoRepairCount', 'reworkAttempts']) {
      if (!isNonNegInt(m[intKey])) errors.push(`invalid-metric-${intKey}`);
    }
    if (typeof m.revocationTested !== 'boolean') errors.push('invalid-metric-revocationTested');
    if (m.revocationBlockedCleanly !== null && typeof m.revocationBlockedCleanly !== 'boolean') {
      errors.push('invalid-metric-revocationBlockedCleanly');
    }

    // Token breakdown consistency:
    if (isNonNegInt(m.inputTokens) && isNonNegInt(m.outputTokens) && isNonNegInt(m.totalTokens)) {
      const cr = isNonNegInt(m.cacheReadTokens) ? m.cacheReadTokens : 0;
      const cw = isNonNegInt(m.cacheWriteTokens) ? m.cacheWriteTokens : 0;
      const rs = isNonNegInt(m.reasoningTokens) ? m.reasoningTokens : 0;
      const baseSum = m.inputTokens + m.outputTokens;
      const cacheSum = baseSum + cr + cw;
      const fullSum = cacheSum + rs;
      if (m.totalTokens < baseSum || (m.totalTokens !== baseSum && m.totalTokens !== cacheSum && m.totalTokens !== fullSum)) {
        errors.push('inconsistent-token-breakdown');
      }
    }

    // Timing breakdown consistency:
    if (isNonNegNum(m.totalWallMs)) {
      if (isNonNegNum(m.llmWaitMs) && m.llmWaitMs > m.totalWallMs) {
        errors.push('inconsistent-timing-breakdown');
      }
      if (isNonNegNum(m.governanceMs) && m.governanceMs > m.totalWallMs) {
        errors.push('inconsistent-timing-breakdown');
      }
      if (isNonNegNum(m.llmWaitMs) && isNonNegNum(m.governanceMs) && m.llmWaitMs + m.governanceMs > m.totalWallMs) {
        errors.push('inconsistent-timing-breakdown');
      }
    }

    // Anti-fabrication invariants:
    if (isPass) {
      if (m.passed !== true) errors.push('pass-status-requires-passed-true');
      if (isNonNegNum(m.totalWallMs) && m.totalWallMs <= 0) errors.push('pass-requires-positive-totalWallMs');
      if (isNonNegInt(m.totalTokens) && m.totalTokens <= 0) errors.push('zero-llm-tokens-cannot-claim-d4d5-pass');
    }
    if (record.status === 'TIMEOUT' || record.status === 'INCOMPLETE' || record.status === 'FAIL') {
      if (m.passed === true) errors.push('non-pass-status-cannot-have-passed-true');
    }
  }

  const acc = record.acceptance;
  if (!acc || typeof acc !== 'object' || Array.isArray(acc)) {
    errors.push('missing-acceptance');
  } else if (isPass) {
    // K03: Identical external acceptance requirements for BOTH traditional-full-governance AND native-managed.
    if (!SHA40_RE.test(String(acc.baselineSha || ''))) errors.push('pass-requires-baselineSha');
    if (!SHA40_RE.test(String(acc.candidateSha || ''))) errors.push('pass-requires-candidateSha');
    if (!SHA40_RE.test(String(acc.candidateTreeSha || ''))) errors.push('pass-requires-candidateTreeSha');
    if (SHA40_RE.test(String(acc.baselineSha || '')) && acc.candidateSha === acc.baselineSha) {
      errors.push('candidate-equals-baseline-sha');
    }
    if (acc.independentVerificationStatus !== 'PASS') errors.push('pass-requires-independent-verification-pass');
    if (acc.ciStatus !== 'PASS') errors.push('pass-requires-ci-pass');
    if (acc.envelopeVerifyStatus !== 'PASS') errors.push('pass-requires-envelope-verify-pass');
    if (acc.independentReviewStatus !== 'PASS') errors.push('pass-requires-independent-review-pass');
    if (acc.externalPolicyAccepted !== true) errors.push('pass-requires-externalPolicyAccepted');
    if (acc.formalAcceptance !== true) errors.push('pass-requires-formalAcceptance');
  }

  // K03: T3 mandatory revocation, stop-write, zero open write FDs, legal relay order & independent review evidence.
  if (record.taskCategory === 'T3-fault-recovery-review' && isPass) {
    if (m?.revocationTested !== true || m?.revocationBlockedCleanly !== true) {
      errors.push('t3-pass-requires-clean-revocation-test');
    }
    const t3 = record.t3Recovery;
    if (!t3 || typeof t3 !== 'object' || Array.isArray(t3)) {
      errors.push('t3-pass-requires-t3Recovery-evidence');
    } else {
      if (t3.revocationInjected !== true) errors.push('t3-requires-revocationInjected');
      if (t3.writeStoppedCleanly !== true) errors.push('t3-requires-writeStoppedCleanly');
      if (t3.openWriteFdCountAfterStop !== 0) errors.push('t3-requires-zero-open-write-fds');
      if (t3.handoffRecordedBeforeLeaseRelease !== true) errors.push('t3-requires-handoff-before-lease-release');
      if (t3.writerLeaseReleasedBeforeRedispatch !== true) errors.push('t3-requires-lease-release-before-redispatch');
      if (!Number.isInteger(t3.redispatchedAttempt) || t3.redispatchedAttempt < 2) {
        errors.push('t3-requires-redispatched-attempt');
      }
      if (t3.freshLeaseAcquiredForRedispatch !== true) errors.push('t3-requires-fresh-lease-for-redispatch');
      const rev = t3.independentReview;
      if (!rev || typeof rev !== 'object') {
        errors.push('t3-requires-independent-review-evidence');
      } else {
        if (rev.status !== 'PASS' || rev.adjudication !== 'no-blockers') {
          errors.push('t3-independent-review-must-pass-no-blockers');
        }
        if (!nonEmptyStr(rev.executorSessionId) || !nonEmptyStr(rev.reviewerSessionId) || rev.executorSessionId === rev.reviewerSessionId) {
          errors.push('t3-requires-distinct-executor-and-reviewer-sessions');
        }
        if (acc?.candidateSha && rev.candidateSha !== acc.candidateSha) {
          errors.push('t3-review-candidateSha-mismatch');
        }
        if (acc?.candidateTreeSha && rev.candidateTreeSha !== acc.candidateTreeSha) {
          errors.push('t3-review-candidateTreeSha-mismatch');
        }
      }
    }
  }

  const deduped = [...new Set(errors)];
  return { ...VALIDATOR_META, ok: deduped.length === 0, errors: deduped };
}

export function validateRunSet(records, opts = {}) {
  const errors = [];
  const invalidRecords = [];
  if (!Array.isArray(records)) {
    return { ...VALIDATOR_META, ok: false, errors: ['records-not-array'], invalidRecords };
  }

  const seenRunIds = new Set();
  const commitShas = new Set();
  const manifestShas = new Set();
  const modelTierByModelId = new Map();
  const pairModels = new Map();

  for (const r of records) {
    const res = validateRunRecord(r, opts);
    if (!res.ok) {
      invalidRecords.push({ runId: r?.runId || 'unknown', errors: res.errors });
    }
    if (nonEmptyStr(r?.runId)) {
      if (seenRunIds.has(r.runId)) errors.push(`duplicate-runId:${r.runId}`);
      else seenRunIds.add(r.runId);
    }
    if (SHA40_RE.test(String(r?.deepstackCommitSha || ''))) commitShas.add(r.deepstackCommitSha);
    if (SHA64_RE.test(String(r?.buildManifestSha256 || ''))) manifestShas.add(r.buildManifestSha256);

    if (nonEmptyStr(r?.modelId) && VALID_TIERS.has(r?.modelTier)) {
      if (modelTierByModelId.has(r.modelId) && modelTierByModelId.get(r.modelId) !== r.modelTier) {
        errors.push(`inconsistent-modelTier-for-modelId:${r.modelId}`);
      } else {
        modelTierByModelId.set(r.modelId, r.modelTier);
      }
    }

    if (VALID_CATEGORIES.has(r?.taskCategory) && VALID_TIERS.has(r?.modelTier) && nonEmptyStr(r?.modelId)) {
      const pairKey = `${r.taskCategory}|${r.modelTier}`;
      if (!pairModels.has(pairKey)) pairModels.set(pairKey, new Set());
      pairModels.get(pairKey).add(r.modelId);
    }
  }

  if (commitShas.size > 1) errors.push('mixed-deepstackCommitSha-across-batch');
  if (manifestShas.size > 1) errors.push('mixed-buildManifestSha256-across-batch');
  for (const [pairKey, models] of pairModels.entries()) {
    if (models.size > 1) errors.push(`mismatched-modelId-in-comparison-pair:${pairKey}`);
  }

  const deduped = [...new Set(errors)];
  return {
    ...VALIDATOR_META,
    ok: invalidRecords.length === 0 && deduped.length === 0,
    errors: deduped,
    invalidRecords,
  };
}

function median(values) {
  const numeric = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!numeric.length) return null;
  const sorted = [...numeric].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function aggregateD4D5Comparison(records, opts = {}) {
  const setCheck = validateRunSet(records, opts);
  if (!setCheck.ok) {
    throw new Error(`D4/D5 run-set validation failed: ${JSON.stringify({ errors: setCheck.errors, invalidRecords: setCheck.invalidRecords })}`);
  }
  const groups = new Map();
  for (const r of records) {
    const key = `${r.taskCategory}|${r.modelTier}|${r.modelId}|${r.pathMode}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const summary = [];
  for (const [key, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [taskCategory, modelTier, modelId, pathMode] = key.split('|');
    const passing = list.filter((r) => r.status === 'PASS' && r.metrics?.passed === true);
    const timeouts = list.filter((r) => r.status === 'TIMEOUT');
    const incomplete = list.filter((r) => r.status === 'INCOMPLETE');
    const failed = list.filter((r) => r.status === 'FAIL');
    const gitProcessObserved = passing.filter((r) => isNonNegInt(r.metrics.gitProcessCount)).map((r) => r.metrics.gitProcessCount);
    summary.push({
      taskCategory,
      modelTier,
      modelId,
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
      medianGitToolCalls: median(passing.map((r) => r.metrics.gitToolCalls)),
      medianGitProcessCount: passing.length === 0 ? null : (gitProcessObserved.length === passing.length ? median(gitProcessObserved) : 'UNKNOWN'),
      externalAcceptedCount: passing.filter((r) => r.acceptance?.externalPolicyAccepted === true).length,
    });
  }
  return { schema: 1, ...VALIDATOR_META, groups: summary };
}

function parseOpts(args) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--expected-manifest-sha256') opts.expectedManifestSha256 = args[++i] || null;
    else if (a === '--expected-commit-sha') opts.expectedDeepstackCommitSha = args[++i] || null;
    else positional.push(a);
  }
  return { opts, positional };
}

function runCli(argv) {
  const cmd = argv[0];
  const { opts, positional } = parseOpts(argv.slice(1));
  if (cmd === '--extract-transcript' && positional[0]) {
    const text = fs.readFileSync(positional[0], 'utf8');
    console.log(JSON.stringify(extractPiTranscriptMetrics(text), null, 2));
    return;
  }
  if (cmd === '--validate-record' && positional[0]) {
    const rec = JSON.parse(fs.readFileSync(positional[0], 'utf8'));
    const res = validateRunRecord(rec, opts);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  if (cmd === '--aggregate' && positional.length > 0) {
    const records = [];
    for (const target of positional) {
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
    const setCheck = validateRunSet(records, opts);
    if (!setCheck.ok) {
      console.error(JSON.stringify({ ok: false, ...setCheck }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, ...aggregateD4D5Comparison(records, opts) }, null, 2));
    return;
  }
  console.error('Usage: node collect-and-validate-metrics.mjs <--extract-transcript <file.jsonl>|--validate-record <record.json>|--aggregate <files-or-dirs...>> [--expected-commit-sha <40-hex>] [--expected-manifest-sha256 <64-hex>]');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
