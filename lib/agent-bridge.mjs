/**
 * Cross-Host Agent Bridge Contract (G1-D).
 * Pure protocol/schema module: defines the minimal MCP/SDK tool contracts,
 * idempotency keys, lifecycle state separation, and fail-closed authorization boundaries.
 * Zero network I/O here; transport lives in the host/OPS adapter boundary.
 */

export const BRIDGE_TOOLS = Object.freeze([
  'project_query',
  'claimable_tasks',
  'task_submit',
  'task_status',
  'task_message',
  'task_control',
  'events_poll',
  'evidence_query',
  'advisor_consult',
  'review_submit',
]);

export const TASK_LIFECYCLE_PHASES = Object.freeze([
  'accepted',
  'dispatched',
  'running',
  'stopped',
  'unknown',
  'blocked',
  'formally_accepted',
]);

/**
 * Closed review verdicts. A review without one of these is not a review.
 */
export const REVIEW_VERDICTS = Object.freeze(['PASS', 'REWORK_REQUIRED', 'BLOCKED']);

/**
 * Host commands the bridge is allowed to construct. Clients never supply one:
 * a client-supplied command would be an injection into the host RPC surface.
 */
export const HOST_COMMAND_TYPES = Object.freeze(['prompt', 'abort', 'get_state']);

export function buildHostPromptCommand(message) {
  return { type: 'prompt', message: String(message) };
}

const WRITE_TOOLS = new Set([
  'task_submit',
  'task_message',
  'task_control',
  'review_submit',
]);

const FORBIDDEN_CAPABILITIES = new Set([
  'arbitrary_shell',
  'arbitrary_file_write',
  'read_credentials',
  'unbounded_agent_spawn',
]);

/**
 * Validate an incoming cross-host bridge request envelope.
 */
export function validateBridgeRequest(req) {
  if (!req || typeof req !== 'object') {
    return { ok: false, reason: 'invalid-request-object' };
  }
  if (FORBIDDEN_CAPABILITIES.has(req.tool)) {
    return { ok: false, reason: `forbidden-bridge-capability:${req.tool}` };
  }
  if (!BRIDGE_TOOLS.includes(req.tool)) {
    return { ok: false, reason: `unknown-bridge-tool:${String(req.tool)}` };
  }
  if (typeof req.requestId !== 'string' || !req.requestId.trim()) {
    return { ok: false, reason: 'missing-request-id' };
  }
  if (!req.callerIdentity || typeof req.callerIdentity !== 'object' || !req.callerIdentity.hostId) {
    return { ok: false, reason: 'missing-caller-identity' };
  }

  // The bridge builds host commands itself; a client-supplied one is an injection attempt.
  for (const field of ['command', 'hostCommand', 'rpc']) {
    if (req[field] !== undefined) {
      return { ok: false, reason: `client-host-command-forbidden:${field}` };
    }
  }

  if (WRITE_TOOLS.has(req.tool)) {
    if (!req.authorization || typeof req.authorization.grantId !== 'string' || !req.authorization.grantId.trim()) {
      return { ok: false, reason: 'write-operation-requires-authorization-grant' };
    }
    if (req.tool === 'task_control' && !['pause', 'resume', 'stop'].includes(req.action)) {
      return { ok: false, reason: `invalid-control-action:${String(req.action)}` };
    }
  }

  if (req.tool === 'events_poll') {
    const cursor = req.cursor ?? 0;
    if (!Number.isInteger(cursor) || cursor < 0) {
      return { ok: false, reason: 'invalid-event-cursor' };
    }
  }

  return {
    ok: true,
    tool: req.tool,
    requestId: req.requestId,
    taskId: req.taskId ?? null,
    attempt: req.attempt ?? null,
    sessionId: req.sessionId ?? null,
    writeAuthorized: WRITE_TOOLS.has(req.tool),
  };
}

/**
 * Reconcile incremental events with cursor deduplication and out-of-order / stale-attempt protection.
 */
export function reconcileBridgeEvents(events = [], { lastSeq = 0, currentAttempt = null } = {}) {
  const accepted = [];
  const ignored = [];
  let maxSeq = lastSeq;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || !Number.isInteger(ev.seq)) {
      ignored.push({ event: ev, reason: 'malformed-event' });
      continue;
    }
    if (ev.seq <= lastSeq) {
      ignored.push({ seq: ev.seq, reason: 'duplicate-or-stale-seq' });
      continue;
    }
    if (currentAttempt !== null && Number.isInteger(ev.attempt) && ev.attempt < currentAttempt) {
      ignored.push({ seq: ev.seq, attempt: ev.attempt, reason: 'stale-attempt' });
      continue;
    }
    accepted.push(ev);
    if (ev.seq > maxSeq) maxSeq = ev.seq;
  }

  accepted.sort((a, b) => a.seq - b.seq);
  return {
    nextCursor: maxSeq,
    accepted,
    ignored,
  };
}
