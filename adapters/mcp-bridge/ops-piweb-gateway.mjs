/**
 * Isolated Experimental OPS / Pi-Web Agent Bridge Gateway (G1-D).
 *
 * Lives strictly under `adapters/` (outside `scripts/` and `lib/` so core remains network-free).
 * Zero external npm dependencies; loopback-only (`127.0.0.1`); shell:false.
 * Does NOT issue production Managed grants or bypass Writer Lease / Task Envelope.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRIDGE_TOOLS,
  REVIEW_VERDICTS,
  TASK_LIFECYCLE_PHASES,
  buildHostPromptCommand,
  reconcileBridgeEvents,
  validateBridgeRequest,
} from '../../lib/agent-bridge.mjs';
import {
  DEFAULT_ADVISOR_POLICY,
  buildBoundedAdvisorInput,
  evaluateAdvisorAdmission,
  validateAdvisorResponse,
} from '../../lib/advisor-contract.mjs';
import {
  countAdvisorCalls,
  readAdvisorRegistryAsync,
  registerAdvisorRequestAsync,
  withAdvisorRegistryAsync,
} from '../../lib/advisor-request-registry.mjs';
import { resolveCommonDeepstackDir, spawnGit } from '../../lib/git-env.mjs';
import { inspectWriter } from '../../lib/writer-lease.mjs';
import { createTask, showEnvelope, verifyTask } from '../../lib/task-envelope.mjs';

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

const MAX_SSE_RETRIES = 3;

// IPv6 literal hosts need brackets in URLs: http://[::1]:8791, never http://::1:8791.
export function loopbackBaseUrl(host, port) {
  const authority = String(host).includes(":") ? `[${host}]` : host;
  return `http://${authority}:${port}`;
}

export function createOpsPiWebGateway({
  repoRoot,
  piWebBaseUrl,
  clients = {},
  grants = {},
  environment = 'isolated-experimental-lab',
  piwebTimeoutMs = 15_000,
  sseRetryDelayMs = 1_000,
} = {}) {
  if (!repoRoot) throw new Error('repoRoot is required');
  if (!piWebBaseUrl) throw new Error('piWebBaseUrl is required');
  // Defence in depth (Issue #35): the formal serve-gateway config validates these, but embedded
  // callers construct the library directly, so the library must refuse the same unsafe inputs.
  if (environment !== 'isolated-experimental-lab') {
    throw new Error('environment-not-admitted: only isolated-experimental-lab is allowed');
  }

  const resolvedRepo = path.resolve(repoRoot);
  const dsDir = resolveCommonDeepstackDir(resolvedRepo);
  const MAX_BODY_BYTES = 256 * 1024;
  const MAX_TASKS = 200;
  const MAX_CACHED_REQUESTS = 1000;
  const METRIC_SAMPLE_LIMIT = 200;
  const metrics = { totalCalls: 0, failedCalls: 0, latencies: [], byTool: {} };

  function recordMetric(tool, status, ms) {
    metrics.totalCalls += 1;
    if (status >= 400) metrics.failedCalls += 1;
    metrics.latencies.push(ms);
    if (metrics.latencies.length > METRIC_SAMPLE_LIMIT) metrics.latencies.shift();
    const name = typeof tool === 'string' && tool ? tool : 'unknown';
    const entry = metrics.byTool[name] || { calls: 0, failed: 0 };
    entry.calls += 1;
    if (status >= 400) entry.failed += 1;
    metrics.byTool[name] = entry;
  }

  function percentile(sorted, ratio) {
    if (sorted.length === 0) return null;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
    return sorted[index];
  }

  function metricsSnapshot() {
    const sorted = [...metrics.latencies].sort((a, b) => a - b);
    return {
      totalCalls: metrics.totalCalls,
      failedCalls: metrics.failedCalls,
      sampleSize: sorted.length,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      byTool: { ...metrics.byTool },
    };
  }

  const requestsById = new Map(); // requestId -> cached response (idempotency)
  const inflightRequests = new Map(); // requestId -> in-flight execution promise (concurrent replay)
  const tasks = new Map(); // taskId -> { taskId, sessionId, attempt, lifecyclePhase, workerClientId, events: [], seq: 0, sseAbort }
  const stateFile = dsDir ? path.join(dsDir, 'bridge-state.json') : null;

  // Single-process snapshot: read at start, rewritten atomically on every mutation. It keeps
  // dispatch receipts and lifecycle phases across a bridge restart; it is NOT a second task
  // authority (the Task Envelope on disk stays authoritative).
  function loadSnapshot() {
    if (!stateFile || !fs.existsSync(stateFile)) return;
    let snap;
    try {
      snap = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      // A corrupt snapshot is evidence, not garbage to swallow: preserve it and start clean (R1 §6 P1-10).
      try { fs.renameSync(stateFile, `${stateFile}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      return;
    }
    if (!snap || snap.schema !== 1) return;
    for (const rec of snap.tasks || []) {
      if (rec && typeof rec.taskId === 'string' && typeof rec.sessionId === 'string') {
        // No SSE watch survives a restart; say "idle" instead of inheriting a stale state.
        tasks.set(rec.taskId, { ...rec, events: Array.isArray(rec.events) ? rec.events : [], sseAbort: null, sseState: 'idle' });
      }
    }
    for (const [requestId, receipt] of snap.requests || []) requestsById.set(requestId, receipt);
  }

  function persistSnapshot() {
    if (!stateFile) return;
    const kept = [...tasks.values()].slice(-MAX_TASKS).map(({ sseAbort, sseTimer, ...rest }) => rest);
    writeJsonAtomic(stateFile, {
      schema: 1,
      environment,
      savedAt: new Date().toISOString(),
      tasks: kept,
      requests: [...requestsById.entries()].slice(-MAX_CACHED_REQUESTS),
    });
  }

  loadSnapshot();

  function appendTaskEvent(taskRec, type, payload = {}) {
    taskRec.seq += 1;
    const ev = {
      seq: taskRec.seq,
      taskId: taskRec.taskId,
      sessionId: taskRec.sessionId,
      attempt: taskRec.attempt,
      type,
      ts: new Date().toISOString(),
      payload,
    };
    taskRec.events.push(ev);
    if (taskRec.events.length > 500) {
      taskRec.events = taskRec.events.slice(-500);
    }
    syncBridgeSessionFile(taskRec);
    return ev;
  }

  function syncBridgeSessionFile(taskRec) {
    if (!dsDir) return;
    writeJsonAtomic(path.join(dsDir, 'bridge-session.json'), {
      schema: 1,
      status: 'CONNECTED',
      environment,
      taskId: taskRec.taskId,
      sessionRef: taskRec.sessionId,
      attempt: taskRec.attempt,
      lifecyclePhase: taskRec.lifecyclePhase,
      cursor: taskRec.seq,
      lastUpdatedAt: new Date().toISOString(),
    });
  }

  function startPiWebSseWatch(taskRec, attempt = 0) {
    if (!taskRec.sessionId || taskRec.sseAbort) return;
    const ac = new AbortController();
    taskRec.sseAbort = ac;
    taskRec.sseState = 'connected';
    const url = `${piWebBaseUrl.replace(/\/$/, '')}/api/agent/${encodeURIComponent(taskRec.sessionId)}/events`;
    fetch(url, { signal: ac.signal, headers: { accept: 'text/event-stream' } })
      .then(async (res) => {
        if (!res.ok || !res.body) {
          onSseStreamEnd(taskRec, ac, attempt, `http-${res.status}`);
          return;
        }
        if (attempt > 0) appendTaskEvent(taskRec, 'sse_reconnected', { attempt });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              if (raw) {
                appendTaskEvent(taskRec, 'piweb_sse', { raw: raw.slice(0, 512) });
              }
            }
          }
        }
        onSseStreamEnd(taskRec, ac, attempt, 'stream-ended');
      })
      .catch(() => {
        if (ac.signal.aborted) return; // gateway shutdown, not a failure
        onSseStreamEnd(taskRec, ac, attempt, 'stream-error');
      });
  }

  // A silent disconnect used to look identical to "no new events". Record it, retry with a
  // bound, and when the retries are exhausted mark the task visibly degraded (R1 §6 P1-05).
  function onSseStreamEnd(taskRec, ac, attempt, reason) {
    if (ac.signal.aborted) return;
    appendTaskEvent(taskRec, 'sse_disconnected', { reason, attempt });
    taskRec.sseAbort = null;
    if (attempt >= MAX_SSE_RETRIES) {
      taskRec.sseState = 'degraded';
      appendTaskEvent(taskRec, 'sse_gave_up', { attempts: attempt + 1, lastReason: reason });
      return;
    }
    taskRec.sseState = 'retrying';
    // shortcut: bounded retries only, no infinite backoff loop; upgrade when a real supervisor wants SSE durability.
    const timer = setTimeout(() => {
      timer.unref?.();
      startPiWebSseWatch(taskRec, attempt + 1);
    }, sseRetryDelayMs);
    timer.unref?.();
    taskRec.sseTimer = timer;
  }

  function validateGrant(req, client) {
    const grantId = req.authorization?.grantId;
    const grant = typeof grantId === 'string' && Object.prototype.hasOwnProperty.call(grants, grantId)
      ? grants[grantId]
      : null;
    if (!grant || grant.revoked) {
      return { ok: false, reason: 'invalid-or-revoked-grant' };
    }
    if (grant.repo && path.resolve(grant.repo) !== resolvedRepo) {
      return { ok: false, reason: 'grant-repo-mismatch' };
    }
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) {
      return { ok: false, reason: 'grant-expired' };
    }
    if (Array.isArray(grant.allowedTools) && !grant.allowedTools.includes(req.tool)) {
      return { ok: false, reason: `grant-tool-denied:${req.tool}` };
    }
    if (grant.clientId && grant.clientId !== client.clientId) {
      return { ok: false, reason: 'grant-client-mismatch' };
    }
    if (grant.role && grant.role !== client.role) {
      return { ok: false, reason: 'grant-role-mismatch' };
    }
    return { ok: true, grant };
  }

  async function piWebJson(pathname, init = {}) {
    // Every host call is bounded: a silent host must not be able to hang the bridge (R1 §6 P1-09).
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), piwebTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(`${piWebBaseUrl.replace(/\/$/, '')}${pathname}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.headers || {}) },
        signal: ac.signal,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* raw */ }
      return { ok: res.ok, status: res.status, json, text };
    } catch (err) {
      return { ok: false, status: 0, json: null, text: `host-unreachable:${String(err?.message || err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  // Only the host's own confirmation counts: `success: true` from pi-web, never our intent.
  async function piWebSendCommand(sessionId, command) {
    const res = await piWebJson(`/api/agent/${encodeURIComponent(sessionId)}`, {
      method: 'POST',
      body: JSON.stringify(command),
    }).catch((err) => ({ ok: false, status: 0, json: null, text: String(err && err.message) }));
    const accepted = res.ok && res.json?.success === true;
    const refused = res.json?.accepted === false || res.json?.code === 'prompt_rejected';
    return { accepted, refused, status: res.status, json: res.json, text: res.text };
  }

  // The host's own view of whether a run is active. pi-web's `running` only says a session
  // wrapper is alive, so the run state comes from get_state; a missing answer is UNKNOWN.
  async function piWebRunActive(sessionId) {
    const res = await piWebJson(`/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`)
      .catch(() => ({ ok: false, status: 0, json: null }));
    if (!res.ok || !res.json) return null;
    if (res.json.running === false) return false;
    const state = res.json.state;
    if (state && typeof state === 'object') {
      if (state.isStreaming === true || state.isPromptRunning === true) return true;
      if (typeof state.isStreaming === 'boolean' || typeof state.isPromptRunning === 'boolean') return false;
    }
    return null;
  }

  function reconciliationFor(tool, taskId) {
    return { tool, taskId, note: 'authoritative state lives in the Task Envelope and the host, not in this bridge' };
  }

  // Recovery projection over the same on-disk facts the workbench reads: it reports what is
  // observable, never deletes locks and never fabricates a settled state.
  function computeRecovery(lease) {
    const problemCodes = [];
    const next = [];
    const leaseStatus = lease?.status || 'UNKNOWN';
    let executionReconciled = leaseStatus === 'LOCKED' ? 'ACTIVE' : (leaseStatus === 'UNLOCKED' ? 'RECONCILED' : 'UNKNOWN');
    let storageSettled = true;
    let activeOps = [];
    let taskLocks = [];
    if (dsDir) {
      const activeDir = path.join(dsDir, 'writer.active');
      try { activeOps = fs.readdirSync(activeDir).filter((name) => name.endsWith('.op')); } catch { /* absent */ }
      const envDir = path.join(dsDir, 'envelopes');
      try {
        for (const entry of fs.readdirSync(envDir, { withFileTypes: true })) {
          if (entry.isDirectory() && fs.existsSync(path.join(envDir, entry.name, '.tx.lock'))) taskLocks.push(entry.name);
        }
      } catch { /* absent */ }
    }
    if (activeOps.length > 0) {
      executionReconciled = 'UNKNOWN';
      storageSettled = false;
      problemCodes.push('writer-active-op-present');
      next.push({
        action: 'inspect-writer-lease',
        command: `node scripts/writer-lease.mjs status "${resolvedRepo}"`,
        reason: 'writer.active/*.op exists; verify prior writer stopped before recovering.',
      });
    }
    const leaseHeld = Boolean(lease?.held || leaseStatus === 'LOCKED');
    const leaseId = lease?.id || lease?.leaseId || null;
    if (leaseHeld && leaseId) {
      next.push({
        action: 'verify-or-break-after-confirm',
        command: `node scripts/writer-lease.mjs break "${resolvedRepo}" --expect-id ${leaseId} --reason "confirmed old writer stopped"`,
        reason: 'Writer lease is currently held; break only after confirming holder process exited.',
      });
    }
    if (taskLocks.length > 0) {
      executionReconciled = 'UNKNOWN';
      storageSettled = false;
      problemCodes.push('task-tx-lock-present');
      const firstTask = taskLocks[0].replace(/\.tx\.lock$/, '');
      next.push({
        action: 'recover-task-lock-after-confirm',
        command: `node scripts/task-envelope.mjs recover-lock "${resolvedRepo}" --task-id ${firstTask} --reason "confirmed process stopped"`,
        reason: 'Task .tx.lock exists; confirm no process is writing before recovering.',
      });
    }
    return {
      stateReadable: leaseStatus !== 'UNKNOWN',
      executionReconciled,
      storageSettled,
      problemCodes,
      next,
    };
  }

  // The idempotency key is bound to caller + tool + task + attempt + content: the same
  // requestId replayed by another caller or with different content conflicts instead of
  // silently returning somebody else's receipt (R1 §6 P1-02).
  function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      // Null-prototype map keeps JSON keys such as "__proto__" as own serializable fields.
      const out = Object.create(null);
      for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
      return out;
    }
    return value === undefined ? null : value;
  }

  const FINGERPRINT_FIELDS = ['taskId', 'attempt', 'sessionId', 'action', 'prompt', 'message', 'scopeRef', 'workerClientId', 'bridgeRequestId', 'response', 'question', 'trigger', 'depth', 'evidence', 'reviewStatus', 'reviewEvidence', 'candidateSha', 'summary'];

  function idempotencyFingerprint(req, client) {
    const bound = { caller: client.clientId, host: client.hostId, tool: req.tool, grantId: req.authorization?.grantId ?? null };
    for (const field of FINGERPRINT_FIELDS) bound[field] = canonicalize(req[field]);
    return JSON.stringify(canonicalize(bound));
  }

  // A real host may serialise JSON numbers as strings ("0"), which would otherwise fail the
  // integer checks and then flow on as a string. Normalise the numeric fields once, here.
  function normalizeNumericFields(req) {
    for (const field of ['cursor', 'attempt']) {
      const raw = req[field];
      if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) req[field] = Number(raw.trim());
    }
    return req;
  }

  async function handleToolCallCore(rawReq, client) {
    const req = normalizeNumericFields({ ...rawReq });
    const v = validateBridgeRequest({ ...req, callerIdentity: client });
    if (!v.ok) {
      return { status: 400, body: { ok: false, reason: v.reason } };
    }
    const fingerprint = v.writeAuthorized ? idempotencyFingerprint(req, client) : null;
    if (v.writeAuthorized) {
      const g = validateGrant(req, client);
      if (!g.ok) {
        return { status: 403, body: { ok: false, reason: g.reason } };
      }
      const cached = requestsById.get(req.requestId);
      if (cached) {
        // Legacy receipts without a fingerprint fail closed: a new requestId is required.
        if (!cached.fingerprint || cached.fingerprint !== fingerprint) {
          return { status: 409, body: { ok: false, reason: 'idempotency-key-conflict' } };
        }
        // A replay must not turn a refused dispatch into a success.
        let cachedBody = cached.body;
        if (req.tool === 'advisor_consult' && cachedBody && cachedBody.status === 'PENDING_ADVISOR' && dsDir) {
          // A crash between answering the registry and rewriting the receipt snapshot can leave
          // a stale queued receipt: reconcile it against the durable registry before replay.
          const registryRead = await readAdvisorRegistryAsync(dsDir);
          if (!registryRead.ok) {
            return { status: 503, body: { ok: false, reason: registryRead.reason, retryable: true } };
          }
          const current = registryRead.registry.requests.find((r) => r && r.id === cachedBody.bridgeRequestId)
            || (Object.prototype.hasOwnProperty.call(registryRead.registry.advisorRequestsByRequestId, req.requestId)
              ? registryRead.registry.advisorRequestsByRequestId[req.requestId]
              : null);
          if (current && typeof current.status === 'string' && current.status !== cachedBody.status) {
            cachedBody = { ...cachedBody, queued: current.status === 'PENDING_ADVISOR', status: current.status };
            cached.body = cachedBody;
            persistSnapshot();
          }
        }
        return { status: cached.httpStatus || 200, body: { ...cachedBody, deduplicated: true } };
      }
      // A concurrent replay of the same requestId must join the in-flight execution instead of
      // registering a second pending request and consuming budget before the first receipt exists.
      const inflight = inflightRequests.get(req.requestId);
      if (inflight) {
        const settled = await inflight;
        if (!settled.fingerprint || settled.fingerprint !== fingerprint) {
          return { status: 409, body: { ok: false, reason: 'idempotency-key-conflict' } };
        }
        return (settled.httpStatus === 200 || settled.httpStatus >= 500)
          ? { status: settled.httpStatus, body: { ...settled.body, deduplicated: true } }
          : { status: settled.httpStatus, body: settled.body };
      }
    }

    if (!v.writeAuthorized) {
      return executeTool(req, client);
    }
    const run = (async () => {
      const result = await executeTool(req, client);
      // Only executed outcomes become receipts: 2xx success and 5xx host-side uncertainty.
      // Boundary rejections (4xx) and definite pre-commit failures (retryable) stay uncached.
      if (result.status === 200 || (result.status >= 500 && result.body?.retryable !== true)) {
        const receipt = { httpStatus: result.status, body: result.body, fingerprint };
        requestsById.set(req.requestId, receipt);
        if (requestsById.size > MAX_CACHED_REQUESTS) {
          requestsById.delete(requestsById.keys().next().value);
        }
        persistSnapshot();
        return receipt;
      }
      return { httpStatus: result.status, body: result.body, fingerprint };
    })();
    inflightRequests.set(req.requestId, run);
    try {
      const settled = await run;
      return { status: settled.httpStatus, body: settled.body };
    } finally {
      if (inflightRequests.get(req.requestId) === run) inflightRequests.delete(req.requestId);
    }
  }

  async function handleToolCall(rawReq, client) {
    const started = Date.now();
    let status = 500;
    try {
      const result = await handleToolCallCore(rawReq, client);
      status = result?.status ?? 500;
      return result;
    } finally {
      recordMetric(rawReq?.tool, status, Date.now() - started);
    }
  }

  async function executeTool(req, client) {
    if (req.tool === 'project_query') {
      const lease = inspectWriter(resolvedRepo);
      const head = spawnGit(['rev-parse', 'HEAD'], { cwd: resolvedRepo }).stdout?.trim() || null;
      return {
        status: 200,
        body: {
          ok: true,
          environment,
          repoRoot: resolvedRepo,
          head,
          lease,
          activeTasks: [...tasks.keys()],
          supportedTools: BRIDGE_TOOLS,
          metrics: metricsSnapshot(),
          recovery: computeRecovery(lease),
          bridgeSession: dsDir ? readJsonSafe(path.join(dsDir, 'bridge-session.json')) : null,
        },
      };
    }

    if (req.tool === 'claimable_tasks') {
      const envDir = dsDir ? path.join(dsDir, 'envelopes') : null;
      const entries = envDir && fs.existsSync(envDir)
        ? fs.readdirSync(envDir, { withFileTypes: true }).filter((e) => e.isDirectory())
        : [];
      const items = entries
        .map((e) => showEnvelope(resolvedRepo, e.name)?.view)
        .filter((v) => v && ['dispatched', 'handed-off', 'suspended'].includes(v.state));
      return { status: 200, body: { ok: true, tasks: items } };
    }

    if (req.tool === 'task_submit') {
      const taskId = typeof req.taskId === 'string' && req.taskId.trim()
        ? req.taskId.trim()
        : `task-${Date.now()}`;
      const baselineHead = spawnGit(['rev-parse', 'HEAD'], { cwd: resolvedRepo }).stdout?.trim();
      const envRes = createTask(resolvedRepo, {
        taskId,
        authorityKind: 'external',
        authorityRef: req.authorization.grantId,
        authorityRevision: '1',
        expectedRevision: baselineHead,
        baselineHeadSha: baselineHead,
        authorizationRef: req.authorization.grantId,
        dispatchedBy: client.hostId,
        scopeRef: req.scopeRef || 'joint-closed-loop',
      });
      if (envRes.status !== 'PASS') {
        return { status: 409, body: { ok: false, reason: envRes.reason || 'envelope-create-failed' } };
      }

      // §2D: an existing envelope means this task was already accepted/dispatched. A replay must not
      // mint a second host session or re-dispatch the prompt. When gateway state is still present we
      // return it; when it is not (e.g. a crash dropped the snapshot) we fail closed as unconfirmed
      // instead of blindly re-executing. The envelope lock guarantees exactly one caller sees
      // replayed:false, so at most one pi-web dispatch can ever happen for a given task.
      if (envRes.replayed === true) {
        const existing = tasks.get(taskId);
        if (existing) {
          return {
            status: existing.lifecyclePhase === 'blocked' ? 502 : 200,
            body: {
              ok: existing.lifecyclePhase !== 'blocked',
              deduplicated: true,
              requestId: req.requestId,
              taskId,
              attempt: existing.attempt,
              sessionId: existing.sessionId,
              lifecyclePhase: existing.lifecyclePhase,
              promptDispatched: existing.promptDispatched,
              environment,
            },
          };
        }
        return {
          status: 409,
          body: { ok: false, reason: 'task-already-dispatched-unconfirmed', reconciliation: reconciliationFor('task_status', taskId) },
        };
      }

      const pwNew = await piWebJson('/api/agent/new', {
        method: 'POST',
        body: JSON.stringify({ cwd: resolvedRepo, type: 'ensure_session' }),
      });
      if (!pwNew.ok || !pwNew.json?.sessionId) {
        return { status: 502, body: { ok: false, reason: `piweb-session-create-failed:${pwNew.status}` } };
      }

      const taskRec = {
        taskId,
        sessionId: pwNew.json.sessionId,
        attempt: 1,
        lifecyclePhase: 'dispatched',
        promptDispatched: false,
        workerClientId: req.workerClientId || client.clientId,
        events: [],
        seq: 0,
        sseAbort: null,
      };
      tasks.set(taskId, taskRec);
      if (tasks.size > MAX_TASKS) {
        const oldest = [...tasks.keys()].find((key) => key !== taskId);
        tasks.delete(oldest);
      }
      appendTaskEvent(taskRec, 'task_accepted', { requestId: req.requestId, caller: client.hostId });
      appendTaskEvent(taskRec, 'session_bound', { sessionId: taskRec.sessionId, model: pwNew.json.model || null });
      startPiWebSseWatch(taskRec);

      const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
      let promptDispatch = null;
      if (prompt) {
        // A session is not a dispatch: the instruction has to reach the host.
        const send = await piWebSendCommand(taskRec.sessionId, buildHostPromptCommand(prompt));
        if (send.accepted) {
          taskRec.lifecyclePhase = 'running';
          taskRec.promptDispatched = true;
          promptDispatch = { accepted: true, status: send.status };
          appendTaskEvent(taskRec, 'prompt_dispatched', { prompt: prompt.slice(0, 200) });
        } else {
          taskRec.lifecyclePhase = 'blocked';
          promptDispatch = { accepted: false, status: send.status, refused: send.refused };
          appendTaskEvent(taskRec, 'prompt_rejected', {
            status: send.status,
            refused: send.refused,
            detail: String(send.text || '').slice(0, 200),
          });
        }
      }

      const out = {
        ok: taskRec.lifecyclePhase !== 'blocked',
        deduplicated: false,
        requestId: req.requestId,
        taskId,
        attempt: taskRec.attempt,
        sessionId: taskRec.sessionId,
        lifecyclePhase: taskRec.lifecyclePhase,
        promptDispatched: taskRec.promptDispatched,
        promptDispatch,
        environment,
      };
      if (!out.ok) {
        out.reason = 'host-refused-prompt-dispatch';
        out.reconciliation = reconciliationFor('task_status', taskId);
      }
      persistSnapshot();
      return { status: out.ok ? 200 : 502, body: out };
    }

    const taskRec = req.taskId ? tasks.get(req.taskId) : null;
    if (!taskRec && ['task_status', 'task_message', 'task_control', 'events_poll'].includes(req.tool)) {
      return { status: 404, body: { ok: false, reason: `unknown-task:${req.taskId}` } };
    }

    if (req.tool === 'task_status') {
      const [agentState, leaseState] = await Promise.all([
        piWebJson(`/api/agent/${encodeURIComponent(taskRec.sessionId)}?systemPrompt=0`),
        piWebJson(`/api/agent/${encodeURIComponent(taskRec.sessionId)}/lease`, { method: 'POST' }),
      ]);
      const env = showEnvelope(resolvedRepo, taskRec.taskId);
      return {
        status: 200,
        body: {
          ok: true,
          taskId: taskRec.taskId,
          sessionId: taskRec.sessionId,
          attempt: taskRec.attempt,
          lifecyclePhase: taskRec.lifecyclePhase,
          validLifecyclePhases: TASK_LIFECYCLE_PHASES,
          piWeb: {
            // An unreachable host is UNKNOWN, never "not running" (R1 §6 P1-09).
            reachable: agentState.ok,
            running: agentState.ok ? (agentState.json?.running ?? false) : null,
            lease: leaseState.ok ? (leaseState.json || null) : null,
          },
          sse: taskRec.sseState || 'idle',
          envelope: env?.view || null,
          cursor: taskRec.seq,
        },
      };
    }

    if (req.tool === 'task_message') {
      if (!Number.isInteger(req.attempt)) {
        return { status: 400, body: { ok: false, reason: 'missing-attempt' } };
      }
      if (req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: `stale-attempt:${req.attempt}!=${taskRec.attempt}` } };
      }
      const message = typeof req.message === 'string' ? req.message.trim() : '';
      if (!message) return { status: 400, body: { ok: false, reason: 'missing-message' } };

      // The host command is built here, never taken from the request (no client RPC injection).
      const send = await piWebSendCommand(taskRec.sessionId, buildHostPromptCommand(message));
      if (!send.accepted) {
        appendTaskEvent(taskRec, 'task_message_failed', {
          from: client.hostId,
          status: send.status,
          refused: send.refused,
        });
        return {
          status: 502,
          body: {
            ok: false,
            reason: `host-refused-message:${send.status}`,
            taskId: taskRec.taskId,
            sessionId: taskRec.sessionId,
            seq: taskRec.seq,
          },
        };
      }
      appendTaskEvent(taskRec, 'task_message', { from: client.hostId, message: message.slice(0, 500), piWebOk: true });
      persistSnapshot();
      return { status: 200, body: { ok: true, taskId: taskRec.taskId, sessionId: taskRec.sessionId, seq: taskRec.seq, piWebOk: true } };
    }

    if (req.tool === 'task_control') {
      if (!Number.isInteger(req.attempt)) {
        return { status: 400, body: { ok: false, reason: 'missing-attempt' } };
      }
      if (req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: `stale-attempt:${req.attempt}!=${taskRec.attempt}` } };
      }

      // pi-web has no pause and no resume command. Saying otherwise would be a fake state machine.
      if (req.action === 'pause') {
        return {
          status: 501,
          body: {
            ok: false,
            reason: 'pause-unsupported-by-host',
            taskId: taskRec.taskId,
            lifecyclePhase: taskRec.lifecyclePhase,
            reconciliation: reconciliationFor('task_status', taskRec.taskId),
          },
        };
      }
      if (req.action === 'resume') {
        return {
          status: 501,
          body: {
            ok: false,
            reason: 'resume-requires-ops-redispatch',
            taskId: taskRec.taskId,
            lifecyclePhase: taskRec.lifecyclePhase,
            reconciliation: reconciliationFor('claimable_tasks', taskRec.taskId),
          },
        };
      }

      const abort = await piWebSendCommand(taskRec.sessionId, { type: 'abort' });
      if (!abort.accepted) {
        taskRec.lifecyclePhase = 'unknown';
        appendTaskEvent(taskRec, 'task_control_unknown', { action: 'stop', by: client.hostId, status: abort.status });
        persistSnapshot();
        return {
          status: 502,
          body: {
            ok: false,
            reason: `host-abort-unconfirmed:${abort.status}`,
            taskId: taskRec.taskId,
            lifecyclePhase: 'unknown',
            seq: taskRec.seq,
            reconciliation: reconciliationFor('task_status', taskRec.taskId),
          },
        };
      }

      const running = await piWebRunActive(taskRec.sessionId);
      if (running !== false) {
        // abort accepted but the host still reports a run, or cannot say: not a stop.
        taskRec.lifecyclePhase = 'unknown';
        appendTaskEvent(taskRec, 'task_control_unknown', { action: 'stop', by: client.hostId, running });
        persistSnapshot();
        return {
          status: 502,
          body: {
            ok: false,
            reason: running === true ? 'host-still-running-after-abort' : 'host-state-unknown',
            taskId: taskRec.taskId,
            lifecyclePhase: 'unknown',
            seq: taskRec.seq,
            reconciliation: reconciliationFor('task_status', taskRec.taskId),
          },
        };
      }

      taskRec.lifecyclePhase = 'stopped';
      appendTaskEvent(taskRec, 'task_control', { action: 'stop', by: client.hostId, hostConfirmed: true });
      persistSnapshot();
      return {
        status: 200,
        body: { ok: true, taskId: taskRec.taskId, lifecyclePhase: 'stopped', hostConfirmed: true, seq: taskRec.seq },
      };
    }

    if (req.tool === 'events_poll') {
      const reconciled = reconcileBridgeEvents(taskRec.events, {
        lastSeq: req.cursor ?? 0,
        currentAttempt: taskRec.attempt,
      });
      const registryRead = await readAdvisorRegistryAsync(dsDir);
      if (!registryRead.ok) {
        return { status: 503, body: { ok: false, reason: registryRead.reason, retryable: true } };
      }
      const allRequests = registryRead.registry.requests;
      const boundRequests = allRequests.filter((r) => r && r.kind === 'advisor_consult'
        && r.taskId === taskRec.taskId
        && (r.attempt === undefined || r.attempt === taskRec.attempt)
        && (r.sessionId === undefined || r.sessionId === taskRec.sessionId));
      const pendingRequests = allRequests.filter((r) => r
        && (r.taskId === undefined || r.taskId === null || r.taskId === taskRec.taskId)
        && (r.status === 'PENDING_ADVISOR' || r.status === 'PENDING_REVIEW'));
      return {
        status: 200,
        body: {
          ok: true,
          taskId: taskRec.taskId,
          sessionId: taskRec.sessionId,
          attempt: taskRec.attempt,
          ...reconciled,
          pendingRequests,
          advisorRequests: boundRequests.slice(-20),
          advisorBudget: {
            // Single source of truth: the durable ledger, so display-history eviction can never
            // reset a consumed budget and gateway/Pi-Web requests share one counter.
            callsUsed: countAdvisorCalls(registryRead.registry, taskRec.taskId),
            maxCallsPerTask: DEFAULT_ADVISOR_POLICY.maxCallsPerTask,
          },
        },
      };
    }

    if (req.tool === 'evidence_query') {
      const lease = inspectWriter(resolvedRepo);
      const env = req.taskId ? verifyTask(resolvedRepo, req.taskId, { verifyGitObjects: true }) : null;
      const rev = dsDir ? readJsonSafe(path.join(dsDir, 'review-evidence.json')) : null;
      const ci = dsDir ? readJsonSafe(path.join(dsDir, 'ci-evidence.json')) : null;
      return { status: 200, body: { ok: true, lease, envelopeVerify: env, reviewEvidence: rev, ciEvidence: ci } };
    }

    if (req.tool === 'advisor_consult') {
      if (req.response !== undefined) {
        // Answer path: only an Advisor identity may answer, the answer must be a strictly
        // structured object within the UTF-8 byte limits, and it binds the exact pending request
        // (request id + task + attempt + session) that was asked.
        if (client.role !== 'Advisor') {
          return { status: 403, body: { ok: false, reason: 'advisor-role-required' } };
        }
        const val = validateAdvisorResponse(req.response);
        if (!val.ok) return { status: 400, body: val };
        const bridgeRequestId = typeof req.bridgeRequestId === 'string' ? req.bridgeRequestId.trim() : '';
        if (!bridgeRequestId) {
          return { status: 400, body: { ok: false, reason: 'missing-bridge-request-id' } };
        }
        if (!dsDir) {
          return { status: 409, body: { ok: false, reason: 'advisor-registry-unavailable' } };
        }
        let answeredOriginalRequestId = null;
        const tx = await withAdvisorRegistryAsync(dsDir, (cur) => {
          const item = (cur.requests || []).find((r) => r && r.id === bridgeRequestId);
          if (!item) return { write: false, status: 404, body: { ok: false, reason: 'unknown-advisor-request' } };
          if (item.status !== 'PENDING_ADVISOR') {
            return { write: false, status: 409, body: { ok: false, reason: `advisor-request-not-pending:${item.status}` } };
          }
          if (req.taskId && item.taskId && item.taskId !== req.taskId) {
            return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-task-mismatch' } };
          }
          const itemBound = typeof item.taskId === 'string' && Boolean(item.taskId.trim());
          if (itemBound) {
            if (!taskRec) return { write: false, status: 404, body: { ok: false, reason: `unknown-task:${req.taskId}` } };
            if (!Number.isInteger(req.attempt)) {
              return { write: false, status: 400, body: { ok: false, reason: 'missing-attempt' } };
            }
            if (req.attempt !== taskRec.attempt || req.attempt !== item.attempt) {
              return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-attempt-mismatch' } };
            }
            if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
              return { write: false, status: 400, body: { ok: false, reason: 'missing-session-id' } };
            }
            if (req.sessionId !== taskRec.sessionId || req.sessionId !== item.sessionId) {
              return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-session-mismatch' } };
            }
            if (req.taskId !== taskRec.taskId || req.taskId !== item.taskId) {
              return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-task-mismatch' } };
            }
          } else if (req.taskId && item.taskId && item.taskId !== req.taskId) {
            return { write: false, status: 409, body: { ok: false, reason: 'advisor-request-task-mismatch' } };
          }
          if (item.requestedBy?.clientId && item.requestedBy.clientId === client.clientId) {
            return { write: false, status: 403, body: { ok: false, reason: 'advisor-self-answer-forbidden' } };
          }
          item.status = 'ANSWERED';
          item.recommendation = val.recommendation;
          item.risks = val.risks;
          item.verifications = val.verifications;
          item.adopted = val.adopted;
          item.readOnly = true;
          item.responseBytes = val.responseBytes;
          item.answeredBy = { clientId: client.clientId, hostId: client.hostId, role: client.role || null };
          item.answeredAt = new Date().toISOString();
          if (typeof item.requestId === 'string' && item.requestId.trim()
            && cur.advisorRequestsByRequestId
            && Object.prototype.hasOwnProperty.call(cur.advisorRequestsByRequestId, item.requestId)) {
            cur.advisorRequestsByRequestId[item.requestId] = {
              ...cur.advisorRequestsByRequestId[item.requestId],
              status: 'ANSWERED',
            };
          }
          answeredOriginalRequestId = typeof item.requestId === 'string' && item.requestId.trim()
            ? item.requestId
            : null;
          return {
            write: true,
            status: 200,
            body: {
              ok: true,
              bridgeRequestId,
              status: 'ANSWERED',
              taskId: item.taskId ?? null,
              attempt: item.attempt ?? req.attempt ?? null,
              sessionId: item.sessionId ?? req.sessionId ?? null,
              ...val,
            },
          };
        });
        if (!tx.ok) {
          return { status: 503, body: { ok: false, reason: tx.reason, retryable: true } };
        }
        if (tx.write === true && answeredOriginalRequestId) {
          // The cached queued receipt must not keep reporting a request as pending after it is answered.
          const cached = requestsById.get(answeredOriginalRequestId);
          if (cached && cached.body) {
            cached.body = { ...cached.body, queued: false, status: 'ANSWERED' };
            persistSnapshot();
          }
        }
        if (tx.write === true && taskRec) {
          appendTaskEvent(taskRec, 'advisor_answered', {
            by: client.clientId,
            hostId: client.hostId,
            role: client.role || null,
            bridgeRequestId,
            recommendation: val.recommendation.slice(0, 500),
            risks: val.risks.length,
            verifications: val.verifications.length,
          });
          persistSnapshot();
        }
        return { status: tx.status, body: tx.body };
      }

      // Request path: a Worker asks a read-only Advisor question bound to a live task attempt
      // and session. The pending request is actually registered (never a bare queued:true),
      // the budget is consumed and persisted, and an observable event is emitted.
      if (client.role !== 'Worker') {
        return { status: 403, body: { ok: false, reason: 'advisor-requester-role-required' } };
      }
      if (!req.taskId || !taskRec) {
        return { status: 404, body: { ok: false, reason: `unknown-task:${req.taskId}` } };
      }
      if (!Number.isInteger(req.attempt)) {
        return { status: 400, body: { ok: false, reason: 'missing-attempt' } };
      }
      if (req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: `stale-attempt:${req.attempt}!=${taskRec.attempt}` } };
      }
      if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
        return { status: 400, body: { ok: false, reason: 'missing-session-id' } };
      }
      if (req.sessionId !== taskRec.sessionId) {
        return { status: 409, body: { ok: false, reason: 'advisor-request-session-mismatch' } };
      }
      if (typeof req.question !== 'string' || !req.question.trim()) {
        return { status: 400, body: { ok: false, reason: 'missing-question' } };
      }
      const adm = evaluateAdvisorAdmission({
        // Policy checks (mode/trigger/depth) are independent of the budget; the consumed count
        // is checked atomically inside the locked registry transaction below.
        callsUsed: 0,
        depth: req.depth ?? 0,
        trigger: req.trigger || 'manual',
        role: 'Advisor',
      });
      if (!adm.allowed) {
        return { status: 403, body: { ok: false, reason: adm.reason } };
      }
      const bounded = buildBoundedAdvisorInput({
        taskId: taskRec.taskId,
        attempt: taskRec.attempt,
        sessionId: taskRec.sessionId,
        trigger: req.trigger || 'manual',
        question: req.question,
        evidence: req.evidence || {},
      });
      if (!dsDir) {
        return { status: 409, body: { ok: false, reason: 'advisor-registry-unavailable' } };
      }
      const bridgeRequestId = `adv-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const item = {
        id: bridgeRequestId,
        kind: 'advisor_consult',
        status: 'PENDING_ADVISOR',
        taskId: taskRec.taskId,
        attempt: taskRec.attempt,
        sessionId: taskRec.sessionId,
        requestId: req.requestId,
        // Hash of the full gateway idempotency fingerprint (includes evidence and pre-truncation
        // content) so registry-level dedup never conflates bounded/truncated inputs.
        requestFingerprint: crypto.createHash('sha256').update(idempotencyFingerprint(req, client)).digest('hex'),
        question: typeof bounded.payload.question === 'string' && bounded.payload.question.trim()
          ? bounded.payload.question
          : req.question.trim().slice(0, 1024),
        boundedBytes: bounded.bytes,
        truncated: bounded.truncated,
        requestedBy: { clientId: client.clientId, hostId: client.hostId, role: client.role || null },
        createdAt: new Date().toISOString(),
      };
      const registered = await registerAdvisorRequestAsync(dsDir, {
        item,
        maxCallsPerTask: DEFAULT_ADVISOR_POLICY.maxCallsPerTask,
      });
      if (!registered.ok) {
        if (registered.reason === 'advisor-request-id-conflict') {
          return { status: 409, body: { ok: false, reason: 'idempotency-key-conflict' } };
        }
        if (registered.reason === 'advisor-budget-exhausted') {
          return {
            status: 403,
            body: {
              ok: false,
              reason: registered.reason,
              callsUsed: registered.callsUsed,
              maxCallsPerTask: registered.maxCallsPerTask,
            },
          };
        }
        // Definite pre-commit registry failure: not cached as a receipt so a fixed retry with
        // the same requestId can still register.
        return { status: 503, body: { ok: false, reason: registered.reason, retryable: true } };
      }
      if (registered.deduplicated === true) {
        // A retry after a crash before the receipt snapshot must reuse the already-registered
        // request without charging budget again; only backfill a missing event.
        const existing = registered.item;
        const emitted = Array.isArray(taskRec.events) && taskRec.events.some((event) => event
          && event.type === 'advisor_requested' && event.payload?.bridgeRequestId === existing.id);
        if (!emitted) {
          appendTaskEvent(taskRec, 'advisor_requested', {
            bridgeRequestId: existing.id,
            requestedBy: existing.requestedBy?.clientId || client.clientId,
            attempt: existing.attempt,
            boundedBytes: existing.boundedBytes,
            truncated: existing.truncated === true,
            question: typeof existing.question === 'string' ? existing.question.slice(0, 500) : '',
          });
          persistSnapshot();
        }
        return {
          status: 200,
          body: {
            ok: true,
            queued: existing.status === 'PENDING_ADVISOR',
            bridgeRequestId: existing.id,
            status: existing.status,
            taskId: existing.taskId,
            attempt: existing.attempt,
            sessionId: existing.sessionId,
            boundedBytes: existing.boundedBytes ?? bounded.bytes,
            truncated: existing.truncated === true,
            authorityBoundary: adm.authorityBoundary,
            deduplicated: true,
          },
        };
      }
      appendTaskEvent(taskRec, 'advisor_requested', {
        bridgeRequestId,
        requestedBy: client.clientId,
        attempt: taskRec.attempt,
        boundedBytes: bounded.bytes,
        truncated: bounded.truncated,
        question: item.question.slice(0, 500),
      });
      persistSnapshot();
      return {
        status: 200,
        body: {
          ok: true,
          queued: true,
          bridgeRequestId,
          status: 'PENDING_ADVISOR',
          taskId: taskRec.taskId,
          attempt: taskRec.attempt,
          sessionId: taskRec.sessionId,
          boundedBytes: bounded.bytes,
          truncated: bounded.truncated,
          authorityBoundary: adm.authorityBoundary,
        },
      };
    }

    if (req.tool === 'review_submit') {
      if (!req.taskId) return { status: 400, body: { ok: false, reason: 'missing-task-id' } };
      if (!taskRec) return { status: 404, body: { ok: false, reason: 'unknown-task' } };
      if (!Number.isInteger(req.attempt)) {
        return { status: 400, body: { ok: false, reason: 'missing-attempt' } };
      }
      if (req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: 'stale-attempt' } };
      }
      if (client.role !== 'Reviewer') {
        return { status: 403, body: { ok: false, reason: 'reviewer-role-required' } };
      }
      // No verdict, no evidence, no review. Never default to PASS.
      const verdict = req.reviewStatus;
      if (!REVIEW_VERDICTS.includes(verdict)) {
        return { status: 400, body: { ok: false, reason: 'invalid-review-status' } };
      }
      const evidence = req.reviewEvidence;
      const reviewerSessionId = typeof evidence?.reviewerSessionId === 'string' ? evidence.reviewerSessionId.trim() : '';
      const evidenceRefs = Array.isArray(evidence?.evidenceRefs)
        ? evidence.evidenceRefs.filter((ref) => typeof ref === 'string' && ref.trim())
        : [];
      if (!reviewerSessionId || evidenceRefs.length === 0) {
        return { status: 400, body: { ok: false, reason: 'missing-review-evidence' } };
      }
      // Independence is checked against the executing session, not asserted in the payload.
      if (reviewerSessionId === taskRec.sessionId || client.clientId === taskRec.workerClientId) {
        return { status: 403, body: { ok: false, reason: 'self-review-forbidden' } };
      }
      // R2-01B: the reviewed candidate identity must be declared explicitly and bound to the
      // real repository state. There is NO fallback to the current HEAD for a missing candidate.
      const candidateSha = typeof req.candidateSha === 'string' ? req.candidateSha.trim() : '';
      if (!candidateSha) {
        return { status: 400, body: { ok: false, reason: 'missing-candidate-sha' } };
      }
      const head = spawnGit(['rev-parse', 'HEAD'], { cwd: resolvedRepo }).stdout?.trim();
      if (head && candidateSha !== head) {
        return { status: 409, body: { ok: false, reason: 'candidate-sha-mismatch' } };
      }
      // Bind the review to the candidate's tree as well: a commit id alone does not pin content.
      const treeRes = spawnGit(['rev-parse', candidateSha + '^{tree}'], { cwd: resolvedRepo });
      const candidateTree = treeRes.stdout?.trim() || '';
      if (treeRes.status !== 0 || !/^[0-9a-f]{40}$/.test(candidateTree)) {
        return { status: 409, body: { ok: false, reason: 'invalid-candidate-sha' } };
      }
      const reviewTarget = path.join(dsDir || path.join(resolvedRepo, '.git', 'deepstack'), 'review-evidence.json');
      const reviewObj = {
        schema: 1,
        taskId: req.taskId,
        attempt: taskRec.attempt,
        reviewerClientId: client.clientId,
        reviewerHostId: client.hostId,
        reviewerSessionId,
        candidateSha,
        candidateTree,
        status: verdict,
        adjudication: verdict === 'PASS' ? 'no-blockers' : 'rework-required',
        // R2-01B: reuse the Task Envelope independence vocabulary. The gateway checks that the
        // reviewer session/client differ from the executor's, but the session ids themselves are
        // caller-declared: there is no host attestation channel, so this is never an upgraded
        // trust label (same contract as the envelope review view).
        independence: 'separate-session',
        identityTrust: 'caller-declared',
        identityNote: 'reviewer session ids are supplied by the caller; the gateway cannot attest that the reviewer session is truly independent of the executor session',
        evidenceRefs,
        evidenceRefsTrust: 'caller-declared-strings',
        evidenceRefsNote: 'evidence refs are caller-declared strings; a consumer must resolve existence and outcome before treating them as acceptance evidence',
        summary: typeof req.summary === 'string' && req.summary.trim()
          ? req.summary.trim().slice(0, 2000)
          : null,
        evidenceAuthority: 'experimental-isolated-lab',
        recordedAt: new Date().toISOString(),
        formalAcceptanceGranted: false,
      };
      writeJsonAtomic(reviewTarget, reviewObj);
      appendTaskEvent(taskRec, 'review_recorded', { reviewer: client.clientId, status: verdict });
      persistSnapshot();
      return { status: 200, body: { ok: true, review: reviewObj, formalAcceptanceGranted: false } };
    }

    return { status: 400, body: { ok: false, reason: 'unhandled-tool' } };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, environment, tools: BRIDGE_TOOLS }));
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/bridge/call') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'not-found' }));
      return;
    }

    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const client = token ? clients[token] : null;
    if (!client) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'unauthorized-client' }));
      return;
    }

    const chunks = [];
    let received = 0;
    for await (const ch of req) {
      received += ch.length;
      if (received > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'request-too-large' }));
        req.destroy();
        return;
      }
      chunks.push(ch);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'invalid-json' }));
      return;
    }

    try {
      const result = await handleToolCall(body, client);
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: err.message }));
    }
  });

  return {
    // Port 0 (the default) keeps the tests on an ephemeral port; a host needing a stable
    // URL for its MCP entry passes an explicit port.
    start: ({ port: listenPort = 0, host: listenHost = '127.0.0.1' } = {}) => new Promise((resolve, reject) => {
      if (!['127.0.0.1', '::1', 'localhost'].includes(listenHost)) {
        reject(new Error(`loopback-host-required: refusing to listen on ${listenHost}`));
        return;
      }
      server.once('error', reject);
      server.listen(listenPort, listenHost, () => {
        const addr = server.address();
        resolve({ host: listenHost, port: addr.port, baseUrl: loopbackBaseUrl(listenHost, addr.port) });
      });
    }),
    stop: async () => {
      for (const t of tasks.values()) {
        try { t.sseAbort?.abort(); } catch { /* ignore */ }
        clearTimeout(t.sseTimer);
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        // A real host keeps idle keep-alive sockets open: server.close() alone would wait for them.
        server.closeAllConnections?.();
      });
    },
    handleToolCall,
  };
}
