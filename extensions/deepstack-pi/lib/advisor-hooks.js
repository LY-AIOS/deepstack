/**
 * Advisor V2 Pi extension hooks helpers (v0.3.15 R2).
 * Pure, async-safe helpers: no fs sync calls, no network, no external imports.
 */
import crypto from 'node:crypto';

/** Extract the last completed assistant message from a real Pi agent_end event. */
export function summarizeAssistantStepFromEvent(event = {}) {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role || msg.type;
    if (role !== 'assistant') continue;
    let text = '';
    if (typeof msg.content === 'string') text = msg.content;
    else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
        .join('\n');
    } else if (typeof msg.text === 'string') text = msg.text;
    let toolCallCount = 0;
    if (Array.isArray(msg.toolCalls)) toolCallCount = msg.toolCalls.length;
    else if (Array.isArray(msg.tool_calls)) toolCallCount = msg.tool_calls.length;
    if (Array.isArray(msg.content)) {
      const parts = msg.content
        .filter((part) => part && (part.type === 'tool_use' || part.type === 'toolCall' || part.type === 'tool_call')).length;
      if (parts > toolCallCount) toolCallCount = parts;
    }
    const messageId = msg.id || msg.messageId || msg.uuid || `idx-${i}`;
    // Fingerprint the substantive content only, so repeated identical work is deduplicated
    // even when the host assigns a fresh message id to each step.
    const contentDigest = crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
    return { messageId: String(messageId), contentDigest, toolCallCount };
  }
  return null;
}

/** Effective advisor mode: explicit workbench preference wins, otherwise effective config (default off). */
export function resolveAdvisorV2Mode({ prefsMode = null, effectiveConfig = null } = {}) {
  const valid = ['off', 'manual', 'bounded-auto'];
  if (typeof prefsMode === 'string' && valid.includes(prefsMode)) return prefsMode;
  const configMode = effectiveConfig && effectiveConfig.ok === true
    ? effectiveConfig.config?.advisor?.mode
    : null;
  if (typeof configMode === 'string' && valid.includes(configMode)) return configMode;
  return 'off';
}

/** Compact read-only summary exposed to workbench/status consumers. */
export function summarizeAdvisorV2ForSnapshot(state) {
  if (!state) return null;
  return {
    schema: state.schema,
    mode: state.mode,
    owner: state.owner,
    turnId: state.turnId,
    stepsThisTurn: state.stepsThisTurn,
    callsThisTurn: state.callsThisTurn,
    pendingRequestId: state.pending?.requestId || null,
    pendingKind: state.pending?.kind || null,
    correctionRounds: state.correctionRounds,
    noProgressStreak: state.noProgressStreak,
    lastOutcomeStatus: state.lastOutcome?.status || null,
    finalGate: { status: state.finalGate?.status || 'OPEN', reason: state.finalGate?.reason || null },
  };
}
