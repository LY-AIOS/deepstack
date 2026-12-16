/**
 * Advisor V2 — deterministic, host-independent advisory loop policy (v0.3.15 R2).
 *
 * Pure state machine plus optional bounded persistence:
 * - Single owner per session: native host advisor wins; otherwise extension owns the loop; off = none.
 * - One completed assistant message = one step. Tool results, streaming fragments, multi-tool
 *   calls inside one assistant message and advisor output never add steps.
 * - New user message resets turn, step counter and invalidates pending advice (late results rejected).
 * - Proactive mode reviews every N steps and before final delivery, pauses for pending advice,
 *   stays quiet on no concerns, bounds correction rounds / no-progress loops / turns / task calls.
 * - Advisor is read-only advisory-only: no lease, no formal acceptance, no external sharing by default.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildBoundedAdvisorInput, DEFAULT_ADVISOR_POLICY } from './advisor-contract.mjs';

export const ADVISOR_V2_SCHEMA = 1;
export const ADVISOR_V2_STATE_FILE = 'advisor-v2-state.json';
export const ADVISOR_V2_DEFAULTS = Object.freeze({
  reviewEverySteps: 10,
  maxCallsPerTurn: 3,
  maxCallsPerTask: 6,
  maxCorrectionRounds: 2,
  maxNoProgressReviews: 2,
  timeoutMs: DEFAULT_ADVISOR_POLICY.timeoutMs,
  maxContextBytes: DEFAULT_ADVISOR_POLICY.maxContextBytes,
});
const HISTORY_LIMIT = 100;
const OUTCOMES = new Set(['ANSWERED', 'TIMEOUT', 'CANCELLED', 'UNSUPPORTED', 'ERROR']);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

export function normalizeAdvisorMode(mode) {
  if (mode === 'on-demand') return 'manual';
  if (mode === 'proactive') return 'bounded-auto';
  if (mode === 'off' || mode === 'manual' || mode === 'bounded-auto') return mode;
  return null;
}

export function selectAdvisorOwner({ mode = 'off', nativeAdvisorAvailable = false } = {}) {
  const normalized = normalizeAdvisorMode(mode);
  if (!normalized || normalized === 'off') return { mode: 'off', owner: 'none' };
  if (nativeAdvisorAvailable === true) return { mode: normalized, owner: 'native' };
  return { mode: normalized, owner: 'extension' };
}

function normalizePolicy(policy = {}) {
  const out = { ...ADVISOR_V2_DEFAULTS };
  for (const key of Object.keys(ADVISOR_V2_DEFAULTS)) {
    if (Number.isFinite(policy?.[key]) && policy[key] >= 0) out[key] = Math.floor(policy[key]);
  }
  return out;
}

export function createAdvisorV2State({
  mode = 'off',
  nativeAdvisorAvailable = false,
  sessionId = null,
  taskId = null,
  attemptId = null,
  policy = {},
} = {}) {
  const selected = selectAdvisorOwner({ mode, nativeAdvisorAvailable });
  return {
    schema: ADVISOR_V2_SCHEMA,
    mode: selected.mode,
    owner: selected.owner,
    policy: normalizePolicy(policy),
    sessionId,
    taskId,
    attemptId,
    turnId: 0,
    stepsThisTurn: 0,
    totalSteps: 0,
    lastReviewedStep: null,
    lastMessageId: null,
    seenMessageIds: [],
    lastContentDigest: null,
    lastToolCallCount: 0,
    callsThisTurn: 0,
    callsByTask: {},
    pending: null,
    invalidatedRequestIds: [],
    correctionRounds: 0,
    noProgressStreak: 0,
    lastReviewedFingerprint: null,
    lastOutcome: null,
    finalGate: { status: 'OPEN', requestId: null, reason: null },
    history: [],
  };
}

export function validateAdvisorV2State(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return { ok: false, reason: 'state-not-object' };
  if (state.schema !== ADVISOR_V2_SCHEMA) return { ok: false, reason: 'unsupported-schema' };
  if (!['off', 'manual', 'bounded-auto'].includes(state.mode)) return { ok: false, reason: 'invalid-mode' };
  if (!['none', 'extension', 'native'].includes(state.owner)) return { ok: false, reason: 'invalid-owner' };
  if (!Number.isInteger(state.turnId) || state.turnId < 0) return { ok: false, reason: 'invalid-turn' };
  if (!Number.isInteger(state.stepsThisTurn) || state.stepsThisTurn < 0) return { ok: false, reason: 'invalid-step' };
  if (!Number.isInteger(state.callsThisTurn) || state.callsThisTurn < 0) return { ok: false, reason: 'invalid-call-count' };
  if (!state.callsByTask || typeof state.callsByTask !== 'object' || Array.isArray(state.callsByTask)) return { ok: false, reason: 'invalid-task-ledger' };
  for (const [key, value] of Object.entries(state.callsByTask)) {
    if (typeof key !== 'string' || !Number.isInteger(value) || value < 0) return { ok: false, reason: 'invalid-task-ledger' };
  }
  if (!Array.isArray(state.invalidatedRequestIds) || !Array.isArray(state.history)) return { ok: false, reason: 'invalid-history' };
  if (state.seenMessageIds !== undefined && (!Array.isArray(state.seenMessageIds) || state.seenMessageIds.some((id) => typeof id !== 'string'))) {
    return { ok: false, reason: 'invalid-seen-messages' };
  }
  if (!state.finalGate || typeof state.finalGate !== 'object' || Array.isArray(state.finalGate)) return { ok: false, reason: 'invalid-final-gate' };
  if (!state.policy || typeof state.policy !== 'object' || Array.isArray(state.policy)) return { ok: false, reason: 'invalid-policy' };
  if (state.pending !== null) {
    if (!state.pending || typeof state.pending !== 'object' || Array.isArray(state.pending)) return { ok: false, reason: 'invalid-pending' };
    if (typeof state.pending.requestId !== 'string' || typeof state.pending.epoch !== 'object' || state.pending.epoch === null) {
      return { ok: false, reason: 'invalid-pending' };
    }
  }
  return { ok: true, reason: null };
}

function taskKey(state) {
  return state.taskId ? String(state.taskId) : '__unbound__';
}

function epochOf(state) {
  return { sessionId: state.sessionId, turnId: state.turnId, taskId: state.taskId, attemptId: state.attemptId };
}

function sameEpoch(a, b) {
  return Boolean(a && b)
    && a.sessionId === b.sessionId
    && a.turnId === b.turnId
    && a.taskId === b.taskId
    && a.attemptId === b.attemptId;
}

function pushHistory(state, entry) {
  state.history.push(entry);
  if (state.history.length > HISTORY_LIMIT) state.history.splice(0, state.history.length - HISTORY_LIMIT);
}

function rememberInvalidated(state, requestId) {
  state.invalidatedRequestIds.push(requestId);
  if (state.invalidatedRequestIds.length > HISTORY_LIMIT) state.invalidatedRequestIds.splice(0, state.invalidatedRequestIds.length - HISTORY_LIMIT);
}

/** New user message: reset turn step accounting and invalidate any pending advice. */
export function beginAdvisorV2Turn(state, { sessionId, taskId, attemptId, userMessageId = null } = {}) {
  const next = clone(state);
  if (sessionId !== undefined) next.sessionId = sessionId;
  if (taskId !== undefined) next.taskId = taskId;
  if (attemptId !== undefined) next.attemptId = attemptId;
  if (next.pending) {
    rememberInvalidated(next, next.pending.requestId);
    pushHistory(next, { event: 'turn-reset', invalidatedRequestId: next.pending.requestId, previousTurnId: next.turnId });
    next.pending = null;
  }
  next.turnId += 1;
  next.stepsThisTurn = 0;
  next.lastReviewedStep = null;
  next.lastMessageId = null;
  next.seenMessageIds = [];
  next.lastContentDigest = null;
  next.lastToolCallCount = 0;
  next.callsThisTurn = 0;
  next.correctionRounds = 0;
  next.noProgressStreak = 0;
  next.lastReviewedFingerprint = null;
  next.finalGate = { status: 'OPEN', requestId: null, reason: null };
  pushHistory(next, { event: 'new-turn', turnId: next.turnId, userMessageId });
  return { state: next, epoch: epochOf(next) };
}

/**
 * One completed assistant message = one step, regardless of how many tools it called.
 * Tool results, streaming fragments and advisor output must not call this.
 */
export function recordAdvisorV2AssistantMessage(state, {
  messageId = null,
  contentDigest = null,
  toolCallCount = 0,
  now = null,
} = {}) {
  const next = clone(state);
  const seen = Array.isArray(next.seenMessageIds) ? next.seenMessageIds : [];
  if (messageId !== null && (messageId === next.lastMessageId || seen.includes(messageId))) {
    return { state: next, stepRecorded: false, duplicateMessageSkipped: true, step: next.stepsThisTurn };
  }
  next.stepsThisTurn += 1;
  next.totalSteps += 1;
  next.lastMessageId = messageId;
  if (messageId !== null) {
    next.seenMessageIds = [...seen, messageId].slice(-200);
  }
  next.lastContentDigest = contentDigest ? String(contentDigest) : (messageId !== null ? `message:${messageId}` : `step:${next.totalSteps}`);
  next.lastToolCallCount = Number.isInteger(toolCallCount) && toolCallCount >= 0 ? toolCallCount : 0;
  if (now !== null) next.lastStepAt = now;
  return { state: next, stepRecorded: true, duplicateMessageSkipped: false, step: next.stepsThisTurn, multiTool: next.lastToolCallCount > 1 };
}

function admissionForStep(state, { finalDeliveryRequested = false } = {}) {
  if (state.owner === 'none' || state.mode === 'off') return { action: 'none', reason: 'advisor-off' };
  if (state.owner === 'native') return { action: 'native-owned', reason: 'native-owner-no-extension-loop' };
  if (state.pending) return { action: 'wait', reason: 'advisor-pending', requestId: state.pending.requestId };
  if (state.mode === 'manual') {
    return finalDeliveryRequested
      ? { action: 'none', reason: 'on-demand-only-no-final-auto-review' }
      : { action: 'none', reason: 'on-demand-only' };
  }
  const policy = state.policy;
  const stepsSince = state.stepsThisTurn - (state.lastReviewedStep ?? 0);
  const kind = finalDeliveryRequested ? 'final' : (stepsSince >= policy.reviewEverySteps ? 'periodic' : null);
  if (!kind) return { action: 'quiet', reason: 'below-review-interval', stepsSince, reviewEverySteps: policy.reviewEverySteps };
  const key = taskKey(state);
  const callsTask = state.callsByTask[key] || 0;
  if (state.callsThisTurn >= policy.maxCallsPerTurn) return { action: 'budget-exhausted', scope: 'turn', kind };
  if (callsTask >= policy.maxCallsPerTask) return { action: 'budget-exhausted', scope: 'task', kind };
  const fingerprint = state.lastContentDigest || `step:${state.totalSteps}`;
  if (!finalDeliveryRequested && state.lastReviewedFingerprint === fingerprint && state.lastOutcome && state.lastOutcome.hasConcerns) {
    return { action: 'quiet', reason: 'duplicate-work-deduplicated', kind, fingerprint };
  }
  if (state.correctionRounds >= policy.maxCorrectionRounds) {
    return { action: 'quiet', reason: 'correction-rounds-exhausted', kind, requiresUserAttention: true };
  }
  if (state.noProgressStreak >= policy.maxNoProgressReviews) {
    return { action: 'quiet', reason: 'no-progress-loop-bounded', kind, requiresUserAttention: true };
  }
  return { action: 'consult', kind, fingerprint };
}

function makePending(state, kind, fingerprint, now) {
  const epoch = epochOf(state);
  const requestId = `adv2-${digest(JSON.stringify({ ...epoch, kind, fingerprint, turnStep: state.stepsThisTurn }))}`;
  return {
    requestId,
    kind,
    fingerprint,
    step: state.stepsThisTurn,
    epoch,
    createdAt: now,
    readOnly: true,
    authority: 'advisory-only',
  };
}

/** Decide whether proactive/periodic/final advisor review is due after the current step. */
export function evaluateAdvisorV2AfterStep(state, { finalDeliveryRequested = false, now = null } = {}) {
  const next = clone(state);
  const admission = admissionForStep(next, { finalDeliveryRequested });
  if (admission.action !== 'consult') {
    if (finalDeliveryRequested && admission.action !== 'native-owned' && admission.action !== 'none') {
      next.finalGate = { status: 'BLOCKED', requestId: next.pending?.requestId ?? null, reason: `final-review-${admission.action}` };
      return { state: next, ...admission, gate: next.finalGate };
    }
    return { state: next, ...admission, gate: next.finalGate };
  }
  const pending = makePending(next, admission.kind, admission.fingerprint, now);
  next.pending = pending;
  next.callsThisTurn += 1;
  const key = taskKey(next);
  next.callsByTask[key] = (next.callsByTask[key] || 0) + 1;
  if (admission.kind === 'final') {
    next.finalGate = { status: 'PENDING', requestId: pending.requestId, reason: 'final-review-pending' };
  }
  pushHistory(next, { event: 'consult-dispatched', requestId: pending.requestId, kind: admission.kind, step: pending.step });
  return {
    state: next,
    action: 'consult',
    kind: admission.kind,
    requestId: pending.requestId,
    request: pending,
    gate: next.finalGate,
  };
}

/** Manual/on-demand advisor request (one assistant message or user request drives it). */
export function requestAdvisorV2ManualConsult(state, { questionDigest = null, now = null } = {}) {
  const next = clone(state);
  if (next.owner === 'none' || next.mode === 'off') return { state: next, action: 'none', reason: 'advisor-off' };
  if (next.owner === 'native') return { state: next, action: 'native-owned', reason: 'native-owner-no-extension-loop' };
  if (next.pending) return { state: next, action: 'wait', reason: 'advisor-pending', requestId: next.pending.requestId };
  const key = taskKey(next);
  if (next.callsThisTurn >= next.policy.maxCallsPerTurn) return { state: next, action: 'budget-exhausted', scope: 'turn' };
  if ((next.callsByTask[key] || 0) >= next.policy.maxCallsPerTask) return { state: next, action: 'budget-exhausted', scope: 'task' };
  const fingerprint = questionDigest ? String(questionDigest) : `manual:${next.totalSteps}`;
  const pending = makePending(next, 'manual', fingerprint, now);
  next.pending = pending;
  next.callsThisTurn += 1;
  next.callsByTask[key] = (next.callsByTask[key] || 0) + 1;
  pushHistory(next, { event: 'consult-dispatched', requestId: pending.requestId, kind: 'manual', step: pending.step });
  return { state: next, action: 'consult', kind: 'manual', requestId: pending.requestId, request: pending };
}

/** Explicit cancellation of the pending request; its later result is rejected as stale/cancelled. */
export function cancelAdvisorV2Pending(state, { reason = 'cancelled', now = null } = {}) {
  const next = clone(state);
  if (!next.pending) return { state: next, cancelled: false, reason: 'no-pending-request' };
  const pending = next.pending;
  next.pending = null;
  rememberInvalidated(next, pending.requestId);
  next.lastOutcome = {
    requestId: pending.requestId,
    kind: pending.kind,
    status: reason === 'timeout' ? 'TIMEOUT' : 'CANCELLED',
    hasConcerns: false,
    concerns: [],
    usage: 'UNKNOWN',
    recordedAt: now,
  };
  if (pending.kind === 'final') {
    next.finalGate = { status: 'BLOCKED', requestId: pending.requestId, reason: reason === 'timeout' ? 'final-review-timeout' : 'final-review-cancelled' };
  }
  pushHistory(next, { event: 'consult-cancelled', requestId: pending.requestId, reason });
  return { state: next, cancelled: true, requestId: pending.requestId, gate: next.finalGate };
}

/**
 * Record an advisor answer/failure. Late results after a new user turn / session / attempt change,
 * unknown request ids and duplicate results are rejected without mutating budgets or the gate.
 */
export function recordAdvisorV2Result(state, {
  requestId,
  outcome = 'ANSWERED',
  concerns = [],
  recommendation = '',
  usage = null,
  now = null,
} = {}) {
  const next = clone(state);
  if (typeof requestId !== 'string' || !requestId) return { state: next, accepted: false, reason: 'missing-request-id' };
  if (next.invalidatedRequestIds.includes(requestId)) return { state: next, accepted: false, reason: 'stale-result-rejected' };
  if (!next.pending || next.pending.requestId !== requestId) {
    return { state: next, accepted: false, reason: 'unknown-or-not-pending-request' };
  }
  const pending = next.pending;
  if (!sameEpoch(pending.epoch, epochOf(next))) {
    next.pending = null;
    rememberInvalidated(next, requestId);
    pushHistory(next, { event: 'late-result-rejected', requestId, reason: 'epoch-changed' });
    return { state: next, accepted: false, reason: 'stale-result-rejected' };
  }
  if (!OUTCOMES.has(outcome)) return { state: next, accepted: false, reason: 'invalid-outcome' };
  const concernList = Array.isArray(concerns) ? concerns.filter((c) => typeof c === 'string' && c.trim()).slice(0, 20) : [];
  const hasConcerns = outcome === 'ANSWERED' && concernList.length > 0;
  let status;
  if (outcome === 'ANSWERED') status = hasConcerns ? 'CONCERNS' : 'NO_CONCERNS';
  else status = outcome;
  const normalizedUsage = (usage && typeof usage === 'object' && !Array.isArray(usage)) ? usage : 'UNKNOWN';
  const previousOutcome = next.lastOutcome;
  const previousFingerprint = next.lastReviewedFingerprint;
  next.pending = null;
  next.lastReviewedStep = pending.step;
  next.lastReviewedFingerprint = pending.fingerprint;
  next.lastOutcome = {
    requestId,
    kind: pending.kind,
    status,
    hasConcerns,
    concerns: concernList,
    recommendation: typeof recommendation === 'string' ? recommendation.slice(0, 4096) : '',
    usage: normalizedUsage,
    authority: 'advisory-only',
    recordedAt: now,
  };
  pushHistory(next, { event: 'advisor-result', requestId, kind: pending.kind, status, hasConcerns });

  if (status === 'NO_CONCERNS') {
    next.correctionRounds = 0;
    next.noProgressStreak = 0;
    if (pending.kind === 'final') {
      next.finalGate = { status: 'CLEARED', requestId, reason: 'final-review-clean' };
    }
  } else if (status === 'CONCERNS') {
    next.correctionRounds += 1;
    if (previousOutcome?.status === 'CONCERNS' && previousFingerprint === pending.fingerprint) next.noProgressStreak += 1;
    else next.noProgressStreak = 1;
    if (pending.kind === 'final') {
      next.finalGate = { status: 'BLOCKED', requestId, reason: 'final-review-concerns' };
    }
  } else {
    // TIMEOUT / CANCELLED / UNSUPPORTED / ERROR: ordinary failures may continue with explicit
    // status; a failed mandatory final review blocks the delivery gate.
    if (pending.kind === 'final') {
      next.finalGate = { status: 'BLOCKED', requestId, reason: `final-review-${status.toLowerCase()}` };
    }
  }
  return {
    state: next,
    accepted: true,
    status,
    quiet: status === 'NO_CONCERNS',
    hasConcerns,
    gate: next.finalGate,
    outcome: next.lastOutcome,
  };
}

/** Build a bounded, read-only advisor request payload (no credentials, no authority). */
export function buildAdvisorV2RequestPayload({
  taskId = null,
  attempt = null,
  trigger = 'periodic',
  question = '',
  evidence = {},
  policy = {},
} = {}) {
  const bounded = buildBoundedAdvisorInput({ taskId, attempt, trigger, question, evidence }, {
    ...DEFAULT_ADVISOR_POLICY,
    maxContextBytes: normalizePolicy(policy).maxContextBytes,
  });
  return {
    bounded,
    request: {
      role: 'Advisor',
      authority: 'advisory-only',
      readOnly: true,
      noWriterLease: true,
      noFormalAcceptance: true,
      externalSharing: false,
      trigger,
      taskId,
      attempt,
      boundedBytes: bounded.bytes,
      truncated: Boolean(bounded.truncated),
      payload: bounded.payload,
    },
  };
}

/** Persist/restore state for a .deepstack directory; missing is empty, corrupt fails closed. */
function statePath(dsDir) {
  return path.join(path.resolve(dsDir), ADVISOR_V2_STATE_FILE);
}

export async function loadAdvisorV2StateAsync(dsDir) {
  const file = statePath(dsDir);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, state: null, reason: null };
    return { ok: false, state: null, reason: 'advisor-v2-state-unreadable' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, state: null, reason: 'advisor-v2-state-corrupt' };
  }
  const valid = validateAdvisorV2State(parsed);
  if (!valid.ok) return { ok: false, state: null, reason: `advisor-v2-state-corrupt:${valid.reason}` };
  return { ok: true, state: parsed, reason: null };
}

export async function saveAdvisorV2StateAsync(dsDir, state) {
  const valid = validateAdvisorV2State(state);
  if (!valid.ok) return { ok: false, reason: `invalid-state:${valid.reason}` };
  const dir = path.resolve(dsDir);
  const file = statePath(dir);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, file);
    return { ok: true, file };
  } catch {
    try { await fs.unlink(tmp); } catch { /* best effort */ }
    return { ok: false, reason: 'advisor-v2-state-write-failed' };
  }
}
