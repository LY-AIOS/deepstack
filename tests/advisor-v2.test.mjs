import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADVISOR_V2_STATE_FILE,
  normalizeAdvisorMode,
  selectAdvisorOwner,
  createAdvisorV2State,
  beginAdvisorV2Turn,
  recordAdvisorV2AssistantMessage,
  evaluateAdvisorV2AfterStep,
  requestAdvisorV2ManualConsult,
  cancelAdvisorV2Pending,
  recordAdvisorV2Result,
  buildAdvisorV2RequestPayload,
  loadAdvisorV2StateAsync,
  saveAdvisorV2StateAsync,
  validateAdvisorV2State,
} from '../lib/advisor-v2.mjs';
import { loadCoreModulesAsync } from '../extensions/deepstack-pi/lib/core-loader.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('advisor v2: single owner — native wins, off is none, extension only when native absent', () => {
  assert.deepEqual(selectAdvisorOwner({ mode: 'off' }), { mode: 'off', owner: 'none' });
  assert.deepEqual(selectAdvisorOwner({ mode: 'manual' }), { mode: 'manual', owner: 'extension' });
  assert.deepEqual(selectAdvisorOwner({ mode: 'on-demand' }), { mode: 'manual', owner: 'extension' });
  assert.deepEqual(selectAdvisorOwner({ mode: 'proactive' }), { mode: 'bounded-auto', owner: 'extension' });
  assert.deepEqual(selectAdvisorOwner({ mode: 'proactive', nativeAdvisorAvailable: true }), { mode: 'bounded-auto', owner: 'native' });
  assert.equal(normalizeAdvisorMode('bogus'), null);

  const native = createAdvisorV2State({ mode: 'bounded-auto', nativeAdvisorAvailable: true, policy: { reviewEverySteps: 1 } });
  const stepped = recordAdvisorV2AssistantMessage(native, { messageId: 'm1', contentDigest: 'd1' }).state;
  const decision = evaluateAdvisorV2AfterStep(stepped, { finalDeliveryRequested: true });
  assert.equal(decision.action, 'native-owned');
  assert.equal(decision.state.pending, null);
  assert.equal(decision.state.callsThisTurn, 0);
  assert.equal(requestAdvisorV2ManualConsult(stepped).action, 'native-owned');

  const off = createAdvisorV2State({ mode: 'off' });
  assert.equal(evaluateAdvisorV2AfterStep(recordAdvisorV2AssistantMessage(off, { messageId: 'm1' }).state).action, 'none');
  assert.equal(requestAdvisorV2ManualConsult(off).action, 'none');
});

test('advisor v2: one assistant message = one step regardless of multi-tool; duplicate message skipped', () => {
  let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 5 } });
  let step = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1', toolCallCount: 3 });
  assert.equal(step.stepRecorded, true);
  assert.equal(step.state.stepsThisTurn, 1);
  assert.equal(step.multiTool, true);
  step = recordAdvisorV2AssistantMessage(step.state, { messageId: 'm1', contentDigest: 'd1', toolCallCount: 3 });
  assert.equal(step.stepRecorded, false);
  assert.equal(step.duplicateMessageSkipped, true);
  assert.equal(step.state.stepsThisTurn, 1);

  state = step.state;
  for (let i = 2; i <= 4; i += 1) {
    state = recordAdvisorV2AssistantMessage(state, { messageId: `m${i}`, contentDigest: `d${i}`, toolCallCount: i === 3 ? 5 : 0 }).state;
  }
  assert.equal(evaluateAdvisorV2AfterStep(state, { now: 't0' }).action, 'quiet');
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm5', contentDigest: 'd5', toolCallCount: 0 }).state;
  const ready = evaluateAdvisorV2AfterStep(state, { now: 't0' });
  assert.equal(ready.action, 'consult');
  assert.equal(ready.kind, 'periodic');
  assert.equal(ready.request.readOnly, true);
  assert.equal(ready.request.authority, 'advisory-only');
  assert.equal(ready.state.callsThisTurn, 1);

  const afterPending = recordAdvisorV2AssistantMessage(ready.state, { messageId: 'm6', contentDigest: 'd6' }).state;
  const waiting = evaluateAdvisorV2AfterStep(afterPending);
  assert.equal(waiting.action, 'wait');
  assert.equal(waiting.reason, 'advisor-pending');
  assert.equal(waiting.state.callsThisTurn, 1);
});

test('advisor v2: new user message resets the turn and rejects late results; request ids are deterministic', () => {
  let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1 } });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
  const consult = evaluateAdvisorV2AfterStep(state, { now: 't0' });
  assert.equal(consult.action, 'consult');
  const requestId = consult.requestId;

  const turn2 = beginAdvisorV2Turn(consult.state, { userMessageId: 'u2' });
  assert.equal(turn2.state.turnId, 1);
  assert.equal(turn2.state.stepsThisTurn, 0);
  assert.equal(turn2.state.pending, null);
  assert.equal(turn2.state.callsThisTurn, 0);
  const late = recordAdvisorV2Result(turn2.state, { requestId, outcome: 'ANSWERED' });
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'stale-result-rejected');
  assert.equal(late.state.finalGate.status, 'OPEN');

  const build = () => {
    let s = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1 } });
    s = recordAdvisorV2AssistantMessage(s, { messageId: 'a', contentDigest: 'same' }).state;
    return evaluateAdvisorV2AfterStep(s, { now: 't1' }).requestId;
  };
  assert.equal(build(), build(), 'same task/turn/step/fingerprint yields the same request id');
});

test('advisor v2: no concerns stays quiet and clears correction state', () => {
  let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1 } });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
  const consult = evaluateAdvisorV2AfterStep(state, { now: 't0' });
  const result = recordAdvisorV2Result(consult.state, {
    requestId: consult.requestId, outcome: 'ANSWERED', concerns: [], usage: { inputTokens: 10, outputTokens: 4 }, now: 't1',
  });
  assert.equal(result.accepted, true);
  assert.equal(result.status, 'NO_CONCERNS');
  assert.equal(result.quiet, true);
  assert.equal(result.state.correctionRounds, 0);
  assert.deepEqual(result.state.lastOutcome.usage, { inputTokens: 10, outputTokens: 4 });
  assert.equal(result.state.lastOutcome.authority, 'advisory-only');

  const duplicate = recordAdvisorV2Result(result.state, { requestId: consult.requestId, outcome: 'ANSWERED' });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'unknown-or-not-pending-request');
});

test('advisor v2: material concerns bound correction rounds, deduplicate identical work and quiet on exhaustion', () => {
  let state = createAdvisorV2State({
    mode: 'bounded-auto',
    policy: { reviewEverySteps: 1, maxCallsPerTurn: 10, maxCallsPerTask: 10, maxCorrectionRounds: 2, maxNoProgressReviews: 2 },
  });
  const stepAndConsult = (digest) => {
    state = recordAdvisorV2AssistantMessage(state, { messageId: `m-${digest}-${state.totalSteps}`, contentDigest: digest }).state;
    return evaluateAdvisorV2AfterStep(state, { now: 't' });
  };
  let consult = stepAndConsult('d1');
  assert.equal(consult.action, 'consult');
  let res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', concerns: ['risk-a'], usage: 'UNKNOWN' });
  assert.equal(res.status, 'CONCERNS');
  assert.equal(res.quiet, false);
  assert.equal(res.state.correctionRounds, 1);
  state = res.state;

  const duplicate = stepAndConsult('d1');
  assert.equal(duplicate.action, 'quiet');
  assert.equal(duplicate.reason, 'duplicate-work-deduplicated');
  state = duplicate.state;

  consult = stepAndConsult('d2');
  assert.equal(consult.action, 'consult');
  res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', concerns: ['risk-b'], usage: 'UNKNOWN' });
  assert.equal(res.state.correctionRounds, 2);
  state = res.state;
  consult = stepAndConsult('d3');
  assert.equal(consult.action, 'consult');
  res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', concerns: ['risk-c'], usage: 'UNKNOWN' });
  assert.equal(res.state.correctionRounds, 3);
  state = res.state;
  const exhausted = stepAndConsult('d4');
  assert.equal(exhausted.action, 'quiet');
  assert.equal(exhausted.reason, 'correction-rounds-exhausted');
  assert.equal(exhausted.requiresUserAttention, true);
});

test('advisor v2: per-turn and per-task budgets are enforced and persisted across turns', () => {
  let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1, maxCallsPerTurn: 1, maxCallsPerTask: 5 } });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
  let consult = evaluateAdvisorV2AfterStep(state, { now: 't' });
  assert.equal(consult.action, 'consult');
  state = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', usage: 'UNKNOWN' }).state;
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm2', contentDigest: 'd2' }).state;
  const turnBlocked = evaluateAdvisorV2AfterStep(state, { now: 't' });
  assert.equal(turnBlocked.action, 'budget-exhausted');
  assert.equal(turnBlocked.scope, 'turn');
  assert.equal(turnBlocked.state.callsThisTurn, 1);

  let taskState = createAdvisorV2State({ mode: 'bounded-auto', taskId: 'task-budget', policy: { reviewEverySteps: 1, maxCallsPerTurn: 5, maxCallsPerTask: 1 } });
  taskState = recordAdvisorV2AssistantMessage(taskState, { messageId: 'm1', contentDigest: 'd1' }).state;
  let taskConsult = evaluateAdvisorV2AfterStep(taskState, { now: 't' });
  assert.equal(taskConsult.action, 'consult');
  taskState = recordAdvisorV2Result(taskConsult.state, { requestId: taskConsult.requestId, outcome: 'ANSWERED', usage: 'UNKNOWN' }).state;
  taskState = beginAdvisorV2Turn(taskState, { userMessageId: 'u2' }).state;
  taskState = recordAdvisorV2AssistantMessage(taskState, { messageId: 'm2', contentDigest: 'd2' }).state;
  const taskBlocked = evaluateAdvisorV2AfterStep(taskState, { now: 't' });
  assert.equal(taskBlocked.action, 'budget-exhausted');
  assert.equal(taskBlocked.scope, 'task');
  assert.equal(taskBlocked.state.callsByTask['task-budget'], 1);
});

test('advisor v2: final delivery review pauses, clears on clean answer and blocks on concerns/failures', () => {
  let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 10 } });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
  const finalConsult = evaluateAdvisorV2AfterStep(state, { finalDeliveryRequested: true, now: 't' });
  assert.equal(finalConsult.action, 'consult');
  assert.equal(finalConsult.kind, 'final');
  assert.equal(finalConsult.state.finalGate.status, 'PENDING');
  const paused = evaluateAdvisorV2AfterStep(finalConsult.state, { finalDeliveryRequested: true });
  assert.equal(paused.action, 'wait');
  assert.equal(paused.state.callsThisTurn, 1);

  const clean = recordAdvisorV2Result(finalConsult.state, { requestId: finalConsult.requestId, outcome: 'ANSWERED', usage: 'UNKNOWN' });
  assert.equal(clean.status, 'NO_CONCERNS');
  assert.equal(clean.gate.status, 'CLEARED');
  assert.equal(clean.gate.reason, 'final-review-clean');

  let concernState = recordAdvisorV2AssistantMessage(createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 10 } }), { messageId: 'm1', contentDigest: 'd1' }).state;
  const concernConsult = evaluateAdvisorV2AfterStep(concernState, { finalDeliveryRequested: true });
  const concernResult = recordAdvisorV2Result(concernConsult.state, { requestId: concernConsult.requestId, outcome: 'ANSWERED', concerns: ['blocker-1'] });
  assert.equal(concernResult.gate.status, 'BLOCKED');
  assert.equal(concernResult.gate.reason, 'final-review-concerns');

  let timeoutState = recordAdvisorV2AssistantMessage(createAdvisorV2State({ mode: 'bounded-auto' }), { messageId: 'm1', contentDigest: 'd1' }).state;
  const timeoutConsult = evaluateAdvisorV2AfterStep(timeoutState, { finalDeliveryRequested: true });
  const timeoutResult = recordAdvisorV2Result(timeoutConsult.state, { requestId: timeoutConsult.requestId, outcome: 'TIMEOUT', usage: null });
  assert.equal(timeoutResult.status, 'TIMEOUT');
  assert.equal(timeoutResult.outcome.usage, 'UNKNOWN');
  assert.equal(timeoutResult.gate.status, 'BLOCKED');
  assert.equal(timeoutResult.gate.reason, 'final-review-timeout');

  const cancelConsult = evaluateAdvisorV2AfterStep(timeoutState, { finalDeliveryRequested: true });
  const cancelled = cancelAdvisorV2Pending(cancelConsult.state, { reason: 'timeout' });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.gate.status, 'BLOCKED');
  assert.equal(cancelled.gate.reason, 'final-review-timeout');
  const lateAfterCancel = recordAdvisorV2Result(cancelled.state, { requestId: cancelConsult.requestId, outcome: 'ANSWERED' });
  assert.equal(lateAfterCancel.accepted, false);
  assert.equal(lateAfterCancel.reason, 'stale-result-rejected');
});

test('advisor v2: non-final failures are recorded honestly without blocking; usage unknown is never zero', () => {
  for (const outcome of ['TIMEOUT', 'CANCELLED', 'UNSUPPORTED', 'ERROR']) {
    let state = createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1 } });
    state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
    const consult = evaluateAdvisorV2AfterStep(state, { now: 't' });
    const res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome, usage: null });
    assert.equal(res.accepted, true);
    assert.equal(res.status, outcome);
    assert.equal(res.outcome.usage, 'UNKNOWN');
    assert.equal(res.gate.status, 'OPEN');
  }
  const invalid = evaluateAdvisorV2AfterStep(
    recordAdvisorV2AssistantMessage(createAdvisorV2State({ mode: 'bounded-auto', policy: { reviewEverySteps: 1 } }), { messageId: 'm1' }).state,
  );
  assert.equal(invalid.action, 'consult');
  const rejected = recordAdvisorV2Result(invalid.state, { requestId: invalid.requestId, outcome: 'WHATEVER' });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'invalid-outcome');
});

test('advisor v2: repeated final concerns are bounded by the no-progress loop budget', () => {
  let state = createAdvisorV2State({
    mode: 'bounded-auto',
    policy: { reviewEverySteps: 10, maxCallsPerTurn: 10, maxCallsPerTask: 10, maxCorrectionRounds: 10, maxNoProgressReviews: 2 },
  });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'same' }).state;
  let consult = evaluateAdvisorV2AfterStep(state, { finalDeliveryRequested: true });
  let res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', concerns: ['same-blocker'] });
  assert.equal(res.state.noProgressStreak, 1);
  consult = evaluateAdvisorV2AfterStep(res.state, { finalDeliveryRequested: true });
  assert.equal(consult.action, 'consult');
  res = recordAdvisorV2Result(consult.state, { requestId: consult.requestId, outcome: 'ANSWERED', concerns: ['same-blocker'] });
  assert.equal(res.state.noProgressStreak, 2);
  const bounded = evaluateAdvisorV2AfterStep(res.state, { finalDeliveryRequested: true });
  assert.equal(bounded.action, 'quiet');
  assert.equal(bounded.reason, 'no-progress-loop-bounded');
  assert.equal(bounded.requiresUserAttention, true);
  assert.equal(bounded.gate.status, 'BLOCKED');
});

test('advisor v2: manual on-demand mode only consults when requested', () => {
  let state = createAdvisorV2State({ mode: 'manual', policy: { reviewEverySteps: 1, maxCallsPerTurn: 2 } });
  state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
  const auto = evaluateAdvisorV2AfterStep(state, { finalDeliveryRequested: true });
  assert.equal(auto.action, 'none');
  assert.equal(auto.reason, 'on-demand-only-no-final-auto-review');
  const manual = requestAdvisorV2ManualConsult(state, { questionDigest: 'q1', now: 't' });
  assert.equal(manual.action, 'consult');
  assert.equal(manual.kind, 'manual');
  assert.equal(manual.state.callsThisTurn, 1);
  const second = requestAdvisorV2ManualConsult(manual.state, { questionDigest: 'q2' });
  assert.equal(second.action, 'wait');
  const result = recordAdvisorV2Result(manual.state, { requestId: manual.requestId, outcome: 'ANSWERED', concerns: ['x'], usage: 'UNKNOWN' });
  assert.equal(result.status, 'CONCERNS');
});

test('advisor v2: request payload is bounded, read-only and strips credentials by default', () => {
  const { bounded, request } = buildAdvisorV2RequestPayload({
    taskId: 'task-1',
    attempt: 2,
    trigger: 'periodic',
    question: 'Review the critical section.',
    evidence: { apiKey: 'secret-value-1', token: 'secret-value-2', summary: 'ok', padding: 'x'.repeat(4000) },
    policy: { maxContextBytes: 512 },
  });
  assert.equal(request.role, 'Advisor');
  assert.equal(request.authority, 'advisory-only');
  assert.equal(request.readOnly, true);
  assert.equal(request.noWriterLease, true);
  assert.equal(request.noFormalAcceptance, true);
  assert.equal(request.externalSharing, false);
  assert.ok(bounded.bytes <= 512);
  assert.ok(!JSON.stringify(request.payload).includes('secret-value-1'));
  assert.ok(!JSON.stringify(request.payload).includes('secret-value-2'));
});

test('advisor v2: state persistence round-trips, fails closed on corruption and core-loader exposes the module', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-adv2-'));
  try {
    const missing = await loadAdvisorV2StateAsync(dir);
    assert.equal(missing.ok, true);
    assert.equal(missing.state, null);
    let state = createAdvisorV2State({ mode: 'bounded-auto', taskId: 'task-p', policy: { reviewEverySteps: 2 } });
    state = recordAdvisorV2AssistantMessage(state, { messageId: 'm1', contentDigest: 'd1' }).state;
    const saved = await saveAdvisorV2StateAsync(dir, state);
    assert.equal(saved.ok, true);
    const loaded = await loadAdvisorV2StateAsync(dir);
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.state, state);
    assert.deepEqual(fs.readdirSync(dir), [ADVISOR_V2_STATE_FILE]);

    fs.writeFileSync(path.join(dir, ADVISOR_V2_STATE_FILE), '{bad json');
    const corrupt = await loadAdvisorV2StateAsync(dir);
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.reason, 'advisor-v2-state-corrupt');

    const invalidSave = await saveAdvisorV2StateAsync(dir, { schema: 1, mode: 'weird' });
    assert.equal(invalidSave.ok, false);
    assert.ok(invalidSave.reason.startsWith('invalid-state:'));
    assert.equal(validateAdvisorV2State(state).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const core = await loadCoreModulesAsync(ROOT);
  assert.equal(typeof core.advisorV2?.createAdvisorV2State, 'function');
});
