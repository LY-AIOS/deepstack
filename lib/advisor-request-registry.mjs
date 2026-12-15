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
import os from 'node:os';
import path from 'node:path';

export const ADVISOR_REQUEST_HISTORY_LIMIT = 50;
export const ADVISOR_REQUEST_ID_LEDGER_LIMIT = 1000;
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

function cloneMap(source) {
  const out = Object.create(null);
  if (source && typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) out[key] = value;
  }
  return out;
}

function ownValue(map, key) {
  return map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

function normalizeRegistry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== undefined && raw.schema !== 1) return null;
  if (!Array.isArray(raw.requests)) return null;
  if (raw.requests.some((request) => !request || typeof request !== 'object' || Array.isArray(request))) return null;
  const ledgerRaw = raw.advisorCallsByTask;
  const advisorCallsByTask = Object.create(null);
  if (ledgerRaw !== undefined) {
    if (!ledgerRaw || typeof ledgerRaw !== 'object' || Array.isArray(ledgerRaw)) return null;
    for (const [taskId, count] of Object.entries(ledgerRaw)) {
      if (typeof taskId !== 'string' || !Number.isInteger(count) || count < 0) return null;
      advisorCallsByTask[taskId] = count;
    }
  }
  const byIdRaw = raw.advisorRequestsByRequestId;
  const advisorRequestsByRequestId = Object.create(null);
  if (byIdRaw !== undefined) {
    if (!byIdRaw || typeof byIdRaw !== 'object' || Array.isArray(byIdRaw)) return null;
    for (const [requestId, entry] of Object.entries(byIdRaw)) {
      if (typeof requestId !== 'string' || !requestId.trim()) return null;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      advisorRequestsByRequestId[requestId] = entry;
    }
  }
  return { ...raw, schema: 1, requests: [...raw.requests], advisorCallsByTask, advisorRequestsByRequestId };
}

function recordRequestId(registry, item) {
  if (typeof item.requestId !== 'string' || !item.requestId.trim()) return;
  const next = cloneMap(registry.advisorRequestsByRequestId);
  next[item.requestId] = item;
  const keys = Object.keys(next);
  if (keys.length > ADVISOR_REQUEST_ID_LEDGER_LIMIT) {
    for (const key of keys.slice(0, keys.length - ADVISOR_REQUEST_ID_LEDGER_LIMIT)) delete next[key];
  }
  registry.advisorRequestsByRequestId = next;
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
  const ledger = cloneMap(registry.advisorCallsByTask);
  const counts = new Map();
  for (const request of Array.isArray(registry.requests) ? registry.requests : []) {
    if (!request || request.kind !== 'advisor_consult' || request.status === 'REJECTED') continue;
    if (typeof request.taskId !== 'string' || !request.taskId.trim()) continue;
    counts.set(request.taskId, (counts.get(request.taskId) || 0) + 1);
  }
  for (const [taskId, count] of counts) {
    const current = ownValue(ledger, taskId);
    const prev = Number.isInteger(current) && current >= 0 ? current : 0;
    ledger[taskId] = Math.max(prev, count);
  }
  return ledger;
}

export function countAdvisorCalls(registry, taskId) {
  if (!registry || typeof registry !== 'object' || typeof taskId !== 'string') return 0;
  const ledger = registry.advisorCallsByTask && typeof registry.advisorCallsByTask === 'object'
    ? registry.advisorCallsByTask
    : {};
  const ledgerValue = ownValue(ledger, taskId);
  const ledgerCount = Number.isInteger(ledgerValue) && ledgerValue >= 0 ? ledgerValue : 0;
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
      return {
        ok: true,
        exists: false,
        registry: {
          schema: 1,
          requests: [],
          advisorCallsByTask: Object.create(null),
          advisorRequestsByRequestId: Object.create(null),
        },
      };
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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Unknown/EPERM counts as alive: only a provably dead local holder may be reclaimed.
    return !(error && error.code === 'ESRCH');
  }
}

async function tryReclaimDeadLock(lockDir) {
  let entries;
  try {
    entries = await fs.readdir(lockDir);
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
  // Only a single provably-dead local holder's identity member may be reclaimed. An empty or
  // multi-member directory cannot prove ownership and fails closed: removing by path after a
  // concurrent rmdir/re-mkdir could delete a fresh holder's lock directory.
  if (entries.length !== 1) return false;
  const name = entries[0];
  if (!name.startsWith('owner-') || !name.endsWith('.json')) return false;
  const memberPath = path.join(lockDir, name);
  let owner;
  try {
    owner = JSON.parse(await fs.readFile(memberPath, 'utf8'));
  } catch {
    return false;
  }
  if (!owner || typeof owner !== 'object') return false;
  if (owner.host !== os.hostname()) return false; // remote liveness cannot be proven: fail closed
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (isPidAlive(owner.pid)) return false;
  try {
    await fs.unlink(memberPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return true;
    return false;
  }
  try { await fs.rmdir(lockDir); } catch { /* only-if-empty; a live member was never touched */ }
  return true;
}

async function acquireRegistryLock(dsDir, timeoutMs) {
  try {
    await fs.mkdir(dsDir, { recursive: true });
  } catch {
    return fail('advisor-registry-unavailable');
  }
  const lockDir = path.join(dsDir, LOCK_DIR);
  const ownerPath = path.join(lockDir, `owner-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return fail('advisor-registry-lock-failed');
      const reclaimed = await tryReclaimDeadLock(lockDir);
      if (reclaimed) continue;
      if (Date.now() >= deadline) return fail('advisor-registry-busy');
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      continue;
    }
    try {
      await fs.writeFile(ownerPath, JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        token: path.basename(ownerPath),
        createdAt: new Date().toISOString(),
      }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return { ok: true, lockDir, ownerPath };
    } catch {
      try { await fs.unlink(ownerPath); } catch { /* partial or absent */ }
      try { await fs.rmdir(lockDir); } catch { /* non-empty: never touched */ }
      return fail('advisor-registry-lock-failed');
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
    advisorRequestsByRequestId: cloneMap(registry.advisorRequestsByRequestId),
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
    // Remove only our own identity member; rmdir is only-if-empty (never another holder's lock).
    try { await fs.unlink(lock.ownerPath); } catch { /* already gone */ }
    try { await fs.rmdir(lock.lockDir); } catch { /* ENOTEMPTY: another member remains */ }
  }
}

export async function registerAdvisorRequestAsync(dsDir, { item, maxCallsPerTask = 3, lockTimeoutMs, verify } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('advisor-request-invalid');
  if (typeof item.taskId !== 'string' || !item.taskId.trim()) return fail('advisor-request-task-required');
  if (item.kind !== 'advisor_consult' || item.status !== 'PENDING_ADVISOR') return fail('advisor-request-invalid');
  if (!Number.isInteger(maxCallsPerTask) || maxCallsPerTask <= 0) return fail('advisor-budget-policy-invalid');
  const tx = await withAdvisorRegistryAsync(dsDir, async (registry) => {
    // Optional live binding verification runs inside the registry lock right before admission so
    // a stale workbench snapshot cannot register an unanswerable request.
    if (typeof verify === 'function') {
      const checked = await verify(registry);
      if (!checked || checked.ok !== true) {
        return { write: false, status: 409, body: { ok: false, reason: (checked && checked.reason) || 'advisor-binding-stale' } };
      }
    }
    // Registry-level idempotency closes the crash window between the registry commit and
    // the gateway receipt snapshot: a retried requestId must not register or charge twice.
    if (typeof item.requestId === 'string' && item.requestId.trim()) {
      const inHistory = registry.requests.find((request) => request
        && request.kind === 'advisor_consult' && request.requestId === item.requestId);
      const recorded = ownValue(registry.advisorRequestsByRequestId, item.requestId) || null;
      const existing = inHistory || recorded;
      if (existing) {
        const match = typeof item.requestFingerprint === 'string' && item.requestFingerprint
          ? (typeof existing.requestFingerprint === 'string' && existing.requestFingerprint === item.requestFingerprint)
          : (existing.taskId === item.taskId && existing.attempt === item.attempt
            && existing.sessionId === item.sessionId && existing.question === item.question
            && existing.requestedBy?.clientId === item.requestedBy?.clientId
            && existing.requestedBy?.hostId === item.requestedBy?.hostId);
        if (!match) {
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
    registry.advisorCallsByTask = cloneMap(registry.advisorCallsByTask);
    registry.advisorCallsByTask[item.taskId] = nextUsed;
    recordRequestId(registry, item);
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
