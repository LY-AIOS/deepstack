/**
 * Isolated Experimental OPS / Pi-Web Agent Bridge Gateway (G1-D).
 *
 * Lives strictly under `adapters/` (outside `scripts/` and `lib/` so core remains network-free).
 * Zero external npm dependencies; loopback-only (`127.0.0.1`); shell:false.
 * Does NOT issue production Managed grants or bypass Writer Lease / Task Envelope.
 */
import http from 'node:http';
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
  buildBoundedAdvisorInput,
  evaluateAdvisorAdmission,
  validateAdvisorResponse,
} from '../../lib/advisor-contract.mjs';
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

export function createOpsPiWebGateway({
  repoRoot,
  piWebBaseUrl,
  clients = {},
  grants = {},
  environment = 'isolated-experimental-lab',
} = {}) {
  if (!repoRoot) throw new Error('repoRoot is required');
  if (!piWebBaseUrl) throw new Error('piWebBaseUrl is required');

  const resolvedRepo = path.resolve(repoRoot);
  const dsDir = resolveCommonDeepstackDir(resolvedRepo);
  const MAX_BODY_BYTES = 256 * 1024;
  const MAX_TASKS = 200;
  const MAX_CACHED_REQUESTS = 1000;

  const requestsById = new Map(); // requestId -> cached response (idempotency)
  const tasks = new Map(); // taskId -> { taskId, sessionId, attempt, lifecyclePhase, workerClientId, events: [], seq: 0, sseAbort }
  const advisorCallsByTask = new Map();
  const stateFile = dsDir ? path.join(dsDir, 'bridge-state.json') : null;

  // Single-process snapshot: read at start, rewritten atomically on every mutation. It keeps
  // dispatch receipts and lifecycle phases across a bridge restart; it is NOT a second task
  // authority (the Task Envelope on disk stays authoritative).
  function loadSnapshot() {
    if (!stateFile) return;
    const snap = readJsonSafe(stateFile);
    if (!snap || snap.schema !== 1) return;
    for (const rec of snap.tasks || []) {
      if (rec && typeof rec.taskId === 'string' && typeof rec.sessionId === 'string') {
        tasks.set(rec.taskId, { ...rec, events: Array.isArray(rec.events) ? rec.events : [], sseAbort: null });
      }
    }
    for (const [requestId, receipt] of snap.requests || []) requestsById.set(requestId, receipt);
  }

  function persistSnapshot() {
    if (!stateFile) return;
    const kept = [...tasks.values()].slice(-MAX_TASKS).map(({ sseAbort, ...rest }) => rest);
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

  function startPiWebSseWatch(taskRec) {
    if (!taskRec.sessionId || taskRec.sseAbort) return;
    const ac = new AbortController();
    taskRec.sseAbort = ac;
    const url = `${piWebBaseUrl.replace(/\/$/, '')}/api/agent/${encodeURIComponent(taskRec.sessionId)}/events`;
    fetch(url, { signal: ac.signal, headers: { accept: 'text/event-stream' } })
      .then(async (res) => {
        if (!res.ok || !res.body) return;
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
      })
      .catch(() => {
        // Ignore abort / stream close on shutdown
      });
  }

  function validateGrant(req, client) {
    const grantId = req.authorization?.grantId;
    const grant = grantId ? grants[grantId] : null;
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
    return { ok: true, grant };
  }

  async function piWebJson(pathname, init = {}) {
    const res = await fetch(`${piWebBaseUrl.replace(/\/$/, '')}${pathname}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* raw */ }
    return { ok: res.ok, status: res.status, json, text };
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

  async function handleToolCall(req, client) {
    const v = validateBridgeRequest({ ...req, callerIdentity: client });
    if (!v.ok) {
      return { status: 400, body: { ok: false, reason: v.reason } };
    }
    if (v.writeAuthorized) {
      const g = validateGrant(req, client);
      if (!g.ok) {
        return { status: 403, body: { ok: false, reason: g.reason } };
      }
    }

    if (req.tool === 'task_submit' && requestsById.has(req.requestId)) {
      const cached = requestsById.get(req.requestId);
      // A replay must not turn a refused dispatch into a success.
      return { status: cached.httpStatus || 200, body: { ...cached.body, deduplicated: true } };
    }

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
      requestsById.set(req.requestId, { httpStatus: out.ok ? 200 : 502, body: out });
      if (requestsById.size > MAX_CACHED_REQUESTS) {
        requestsById.delete(requestsById.keys().next().value);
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
            running: agentState.json?.running ?? false,
            lease: leaseState.json || null,
          },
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
      const reqFile = dsDir ? path.join(dsDir, 'bridge-requests.json') : null;
      const pendingRequests = reqFile ? (readJsonSafe(reqFile)?.requests || []).filter((r) => r.status === 'PENDING_ADVISOR' || r.status === 'PENDING_REVIEW') : [];
      return {
        status: 200,
        body: {
          ok: true,
          taskId: taskRec.taskId,
          sessionId: taskRec.sessionId,
          ...reconciled,
          pendingRequests,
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
      const used = advisorCallsByTask.get(req.taskId || 'global') || 0;
      const adm = evaluateAdvisorAdmission({
        callsUsed: used,
        depth: req.depth ?? 0,
        trigger: req.trigger || 'manual',
        role: 'Advisor',
      });
      if (!adm.allowed) {
        return { status: 403, body: { ok: false, reason: adm.reason } };
      }
      const bounded = buildBoundedAdvisorInput({
        taskId: req.taskId || null,
        trigger: req.trigger || 'manual',
        question: req.question || '',
        evidence: req.evidence || {},
      });
      advisorCallsByTask.set(req.taskId || 'global', used + 1);
      if (req.response) {
        const val = validateAdvisorResponse(req.response);
        if (!val.ok) return { status: 400, body: val };
        if (dsDir) {
          const reqFile = path.join(dsDir, 'bridge-requests.json');
          const cur = readJsonSafe(reqFile) || { schema: 1, requests: [] };
          for (const item of cur.requests) {
            if (item.id === req.bridgeRequestId || (item.status === 'PENDING_ADVISOR' && item.taskId === req.taskId)) {
              item.status = 'ANSWERED';
              item.recommendation = val.recommendation;
              item.answeredBy = client.hostId;
            }
          }
          writeJsonAtomic(reqFile, cur);
        }
        if (taskRec) appendTaskEvent(taskRec, 'advisor_answered', { by: client.hostId, recommendation: val.recommendation });
        return { status: 200, body: { ok: true, ...val, boundedBytes: bounded.bytes, authorityBoundary: adm.authorityBoundary } };
      }
      return { status: 200, body: { ok: true, queued: true, boundedBytes: bounded.bytes, authorityBoundary: adm.authorityBoundary } };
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
      const head = spawnGit(['rev-parse', 'HEAD'], { cwd: resolvedRepo }).stdout?.trim();
      if (req.candidateSha && head && req.candidateSha !== head) {
        return { status: 409, body: { ok: false, reason: 'candidate-sha-mismatch' } };
      }
      const reviewTarget = path.join(dsDir || path.join(resolvedRepo, '.git', 'deepstack'), 'review-evidence.json');
      const reviewObj = {
        schema: 1,
        taskId: req.taskId,
        attempt: taskRec.attempt,
        reviewerClientId: client.clientId,
        reviewerHostId: client.hostId,
        reviewerSessionId,
        candidateSha: req.candidateSha || head || null,
        status: verdict,
        adjudication: verdict === 'PASS' ? 'no-blockers' : 'rework-required',
        independence: 'verified-separate-session',
        evidenceRefs,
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
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve({ host: '127.0.0.1', port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
    }),
    stop: async () => {
      for (const t of tasks.values()) {
        try { t.sseAbort?.abort(); } catch { /* ignore */ }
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
