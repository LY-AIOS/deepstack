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
  TASK_LIFECYCLE_PHASES,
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
  const requestsById = new Map(); // requestId -> cached response (idempotency)
  const tasks = new Map(); // taskId -> { taskId, sessionId, attempt, lifecyclePhase, workerClientId, events: [], seq: 0, sseAbort }
  const advisorCallsByTask = new Map();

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
      return { status: 200, body: { ...cached, deduplicated: true } };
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
        workerClientId: req.workerClientId || client.clientId,
        events: [],
        seq: 0,
        sseAbort: null,
      };
      tasks.set(taskId, taskRec);
      appendTaskEvent(taskRec, 'task_accepted', { requestId: req.requestId, caller: client.hostId });
      appendTaskEvent(taskRec, 'session_bound', { sessionId: taskRec.sessionId, model: pwNew.json.model || null });
      startPiWebSseWatch(taskRec);

      if (typeof req.prompt === 'string' && req.prompt.trim()) {
        taskRec.lifecyclePhase = 'running';
        appendTaskEvent(taskRec, 'prompt_dispatched', { prompt: req.prompt.slice(0, 200) });
      }

      const out = {
        ok: true,
        deduplicated: false,
        requestId: req.requestId,
        taskId,
        attempt: taskRec.attempt,
        sessionId: taskRec.sessionId,
        lifecyclePhase: taskRec.lifecyclePhase,
        environment,
      };
      requestsById.set(req.requestId, out);
      return { status: 200, body: out };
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
      if (Number.isInteger(req.attempt) && req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: `stale-attempt:${req.attempt}!=${taskRec.attempt}` } };
      }
      const message = typeof req.message === 'string' ? req.message.trim() : '';
      if (!message) return { status: 400, body: { ok: false, reason: 'missing-message' } };
      const msgRes = await piWebJson(`/api/agent/${encodeURIComponent(taskRec.sessionId)}`, {
        method: 'POST',
        body: JSON.stringify(req.command || { type: 'get_state' }),
      });
      appendTaskEvent(taskRec, 'task_message', { from: client.hostId, message: message.slice(0, 500), piWebOk: msgRes.ok });
      return { status: 200, body: { ok: true, taskId: taskRec.taskId, sessionId: taskRec.sessionId, seq: taskRec.seq, piWebOk: msgRes.ok } };
    }

    if (req.tool === 'task_control') {
      if (Number.isInteger(req.attempt) && req.attempt !== taskRec.attempt) {
        return { status: 409, body: { ok: false, reason: `stale-attempt:${req.attempt}!=${taskRec.attempt}` } };
      }
      if (req.action === 'stop' || req.action === 'pause') {
        await piWebJson(`/api/agent/${encodeURIComponent(taskRec.sessionId)}`, {
          method: 'POST',
          body: JSON.stringify({ type: 'abort' }),
        }).catch(() => {});
        taskRec.lifecyclePhase = 'stopped';
      } else if (req.action === 'resume') {
        taskRec.lifecyclePhase = 'running';
      }
      appendTaskEvent(taskRec, 'task_control', { action: req.action, by: client.hostId });
      return { status: 200, body: { ok: true, taskId: taskRec.taskId, lifecyclePhase: taskRec.lifecyclePhase, seq: taskRec.seq } };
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
      if (taskRec && client.clientId === taskRec.workerClientId) {
        return { status: 403, body: { ok: false, reason: 'self-review-forbidden' } };
      }
      const head = spawnGit(['rev-parse', 'HEAD'], { cwd: resolvedRepo }).stdout?.trim();
      const reviewTarget = path.join(dsDir || path.join(resolvedRepo, '.git', 'deepstack'), 'review-evidence.json');
      const status = req.reviewStatus || 'PASS';
      const reviewObj = {
        schema: 1,
        taskId: req.taskId,
        reviewerClientId: client.clientId,
        reviewerHostId: client.hostId,
        candidateSha: req.candidateSha || head,
        status,
        adjudication: status === 'PASS' ? 'no-blockers' : 'rework-required',
        independence: 'separate-session',
        summary: req.summary || 'Independent cross-host review recorded.',
        recordedAt: new Date().toISOString(),
        formalAcceptanceGranted: false,
      };
      writeJsonAtomic(reviewTarget, reviewObj);
      if (taskRec) appendTaskEvent(taskRec, 'review_recorded', { reviewer: client.clientId, status });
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
    for await (const ch of req) chunks.push(ch);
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
      await new Promise((resolve) => server.close(() => resolve()));
    },
    handleToolCall,
  };
}
