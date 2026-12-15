/**
 * Durable advisor-request registry & per-task budget ledger.
 *
 * One locked read -> validate -> write transaction shared by the gateway and Pi-Web:
 * - Budget facts live in advisorCallsByTask, independent of the bounded display history.
 * - Pending requests are never evicted by ordinary history trimming.
 * - Missing registry is an empty initial state; unreadable/corrupt state fails closed.
 * - Lock acquisition and writes are bounded; failure never grants admission.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const ADVISOR_REQUEST_HISTORY_LIMIT = 50;
export const ADVISOR_REQUEST_LOCK_TIMEOUT_MS = 3000;
const LOCK_RETRY_MS = 15;
const REGISTRY_FILE = 'bridge-requests.json';
const LOCK_DIR = 'bridge-requests.lock';

function registryFile(dsDir) {
  return path.join(dsDir, REGISTRY_FILE);
}

function fail(reason) {
  return { ok: false, reason };
}

function isPendingRequest(request) {
  return Boolean(request) && (request.status === 'PENDING_ADVISOR' || request.status === 'PENDING_REVIEW');
}

function normalizeRegistry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== undefined && raw.schema !== 1) return null;
  if (!Array.isArray(raw.requests)) return null;
  if (raw.requests.some((request) => !request || typeof request !== 'object' || Array.isArray(request))) return null;
  const ledgerRaw = raw.advisorCallsByTask;
  const advisorCallsByTask = {};
  if (ledgerRaw !== undefined) {
    if (!ledgerRaw || typeof ledgerRaw !== 'object' || Array.isArray(ledgerRaw)) return null;
    for (const [taskId, count] of Object.entries(ledgerRaw)) {
      if (typeof taskId !== 'string' || !Number.isInteger(count) || count < 0) return null;
      advisorCallsByTask[taskId] = count;
    }
  }
  return { ...raw, schema: 1, requests: [...raw.requests], advisorCallsByTask };
}

function trimRequests(requests) {
  // Pending requests stay until answered/reviewed; ordinary display history keeps only the latest 50.
  const pending = new Set();
  const nonPending = [];
  for (const request of requests) {
    if (isPendingRequest(request)) pending.add(request);
    else nonPending.push(request);
  }
  const keepNonPending = new Set(nonPending.slice(-ADVISOR_REQUEST_HISTORY_LIMIT));
  return requests.filter((request) => pending.has(request) || keepNonPending.has(request));
}

// Before trimming history, fold the visible non-rejected advisor calls into the durable ledger.
// This covers legacy files written before advisorCallsByTask existed: their oldest records may
// be evicted by the very next write, which must never reset the task budget.
function materializeLedger(registry) {
  const ledger = { ...(registry.advisorCallsByTask || {}) };
  const counts = new Map();
  for (const request of Array.isArray(registry.requests) ? registry.requests : []) {
    if (!request || request.kind !== 'advisor_consult' || request.status === 'REJECTED') continue;
    if (typeof request.taskId !== 'string' || !request.taskId.trim()) continue;
    counts.set(request.taskId, (counts.get(request.taskId) || 0) + 1);
  }
  for (const [taskId, count] of counts) {
    const prev = Number.isInteger(ledger[taskId]) && ledger[taskId] >= 0 ? ledger[taskId] : 0;
    ledger[taskId] = Math.max(prev, count);
  }
  return ledger;
}

export function countAdvisorCalls(registry, taskId) {
  if (!registry || typeof registry !== 'object' || typeof taskId !== 'string') return 0;
  const ledger = registry.advisorCallsByTask && typeof registry.advisorCallsByTask === 'object'
    ? registry.advisorCallsByTask
    : {};
  const ledgerCount = Number.isInteger(ledger[taskId]) && ledger[taskId] >= 0 ? ledger[taskId] : 0;
  const historyCount = (Array.isArray(registry.requests) ? registry.requests : []).filter((request) => request
    && request.kind === 'advisor_consult' && request.taskId === taskId && request.status !== 'REJECTED').length;
  // Legacy files written before the ledger existed still contribute their current history;
  // the ledger is a durable floor so eviction can never reset a consumed budget.
  return Math.max(ledgerCount, historyCount);
}

export async function readAdvisorRegistryAsync(dsDir) {
  if (typeof dsDir !== 'string' || !dsDir.trim()) return fail('advisor-registry-unavailable');
  let text;
  try {
    text = await fs.readFile(registryFile(dsDir), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, exists: false, registry: { schema: 1, requests: [], advisorCallsByTask: {} } };
    }
    return fail('advisor-registry-read-failed');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('advisor-registry-corrupt');
  }
  const registry = normalizeRegistry(raw);
  if (!registry) return fail('advisor-registry-corrupt');
  return { ok: true, exists: true, registry };
}

async function acquireRegistryLock(dsDir, timeoutMs) {
  try {
    await fs.mkdir(dsDir, { recursive: true });
  } catch {
    return fail('advisor-registry-unavailable');
  }
  const lockDir = path.join(dsDir, LOCK_DIR);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
      return { ok: true, lockDir };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return fail('advisor-registry-lock-failed');
      if (Date.now() >= deadline) return fail('advisor-registry-busy');
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

async function writeRegistryAtomicAsync(dsDir, registry) {
  const target = registryFile(dsDir);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const payload = {
    ...registry,
    schema: 1,
    requests: trimRequests(registry.requests),
    advisorCallsByTask: materializeLedger(registry),
  };
  try {
    await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, target);
    return { ok: true, registry: payload };
  } catch {
    try { await fs.unlink(tmp); } catch { /* best-effort cleanup */ }
    return fail('advisor-registry-write-failed');
  }
}

export async function withAdvisorRegistryAsync(dsDir, mutate, { lockTimeoutMs = ADVISOR_REQUEST_LOCK_TIMEOUT_MS } = {}) {
  if (typeof mutate !== 'function') return fail('advisor-registry-operation-invalid');
  const timeout = Number.isFinite(lockTimeoutMs) && lockTimeoutMs >= 0 ? lockTimeoutMs : ADVISOR_REQUEST_LOCK_TIMEOUT_MS;
  const lock = await acquireRegistryLock(dsDir, timeout);
  if (!lock.ok) return lock;
  try {
    const read = await readAdvisorRegistryAsync(dsDir);
    if (!read.ok) return read;
    const registry = read.registry;
    const outcome = await mutate(registry);
    if (!outcome || typeof outcome !== 'object') return fail('advisor-registry-operation-invalid');
    if (outcome.write !== true) {
      return { ok: true, write: false, status: outcome.status, body: outcome.body };
    }
    const written = await writeRegistryAtomicAsync(dsDir, registry);
    if (!written.ok) return written;
    return { ok: true, write: true, status: outcome.status, body: outcome.body, registry: written.registry };
  } finally {
    // Only remove the lock directory this call acquired; never steal or widen another lock.
    try { await fs.rmdir(lock.lockDir); } catch { /* ignore */ }
  }
}

export async function registerAdvisorRequestAsync(dsDir, { item, maxCallsPerTask = 3, lockTimeoutMs } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('advisor-request-invalid');
  if (typeof item.taskId !== 'string' || !item.taskId.trim()) return fail('advisor-request-task-required');
  if (item.kind !== 'advisor_consult' || item.status !== 'PENDING_ADVISOR') return fail('advisor-request-invalid');
  if (!Number.isInteger(maxCallsPerTask) || maxCallsPerTask <= 0) return fail('advisor-budget-policy-invalid');
  const tx = await withAdvisorRegistryAsync(dsDir, (registry) => {
    // Registry-level idempotency closes the crash window between the registry commit and
    // the gateway receipt snapshot: a retried requestId must not register or charge twice.
    if (typeof item.requestId === 'string' && item.requestId.trim()) {
      const existing = registry.requests.find((request) => request
        && request.kind === 'advisor_consult' && request.requestId === item.requestId);
      if (existing) {
        const sameBinding = existing.taskId === item.taskId && existing.attempt === item.attempt
          && existing.sessionId === item.sessionId && existing.question === item.question
          && existing.requestedBy?.clientId === item.requestedBy?.clientId
          && existing.requestedBy?.hostId === item.requestedBy?.hostId;
        if (!sameBinding) {
          return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-id-conflict' } };
        }
        return {
          write: false,
          status: 200,
          body: { ok: true, item: existing, callsUsed: countAdvisorCalls(registry, item.taskId), deduplicated: true },
        };
      }
    }
    const used = countAdvisorCalls(registry, item.taskId);
    if (used >= maxCallsPerTask) {
      return { write: false, status: 403, body: { ok: false, reason: 'advisor-budget-exhausted', callsUsed: used } };
    }
    const nextUsed = used + 1;
    registry.requests = [...registry.requests, item];
    registry.advisorCallsByTask = { ...(registry.advisorCallsByTask || {}), [item.taskId]: nextUsed };
    return { write: true, status: 200, body: { ok: true, item, callsUsed: nextUsed } };
  }, { lockTimeoutMs });
  if (!tx.ok) return tx;
  if (tx.write !== true) {
    if (tx.body && tx.body.ok === true && tx.body.deduplicated === true) {
      return {
        ok: true,
        item: tx.body.item,
        callsUsed: tx.body.callsUsed,
        maxCallsPerTask,
        deduplicated: true,
      };
    }
    return { ok: false, reason: tx.body?.reason || 'advisor-request-rejected', callsUsed: tx.body?.callsUsed, maxCallsPerTask };
  }
  return { ok: true, item, callsUsed: tx.body.callsUsed, maxCallsPerTask, registry: tx.registry };
}
