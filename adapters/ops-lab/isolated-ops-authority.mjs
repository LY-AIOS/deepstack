/**
 * Isolated OPS Authority Endpoint (v0.3.15 R4).
 *
 * Experimental-only adapter in adapters/: loopback-only, isolated-experimental-lab only.
 * It is NOT a scheduler, queue or second task ledger: it executes explicit Controller SDK
 * commands against authorized tasks, records receipts/approvals/events, and relies on the
 * existing Task Envelope + Writer Lease for task truth and fencing. No background timers.
 *
 * Scope limits:
 * - No arbitrary shell or file-write RPC: only propose/message/stop/takeover from Controller SDK.
 * - Controller and Approver credentials are separate; Controller cannot self-approve stop/takeover.
 * - Worker lease tokens stay inside this authority (0600 state under git-common-dir) and are
 *   never returned to Controllers. shortcut: lab-only lease-token persistence so a restarted
 *   lab authority can finish/fence its own worker; production OPS must keep host-side lease
 *   handling instead.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPiWebHostClient, loopbackBaseUrl } from '../mcp-bridge/piweb-host-client.mjs';
import { COMMAND_KINDS, commandFingerprint, validateControllerCommand } from '../../lib/controller-sdk.mjs';
import { buildHostPromptCommand, reconcileBridgeEvents } from '../../lib/agent-bridge.mjs';
import { resolveCommonDeepstackDir, spawnGit } from '../../lib/git-env.mjs';
import { claimTask, completeTask, createTask, redispatchTask, showEnvelope } from '../../lib/task-envelope.mjs';
import { acquireWriter, breakWriter, inspectWriter, releaseWriter, verifyWriter } from '../../lib/writer-lease.mjs';

const ENV = 'isolated-experimental-lab';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OWNER_RE = /^[A-Za-z0-9_.@-]{1,120}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MIN_TOKEN_BYTES = 16;
const FORMER_DEFAULT_TOKEN = 'deepstack-local';
const WORKER_OWNER = 'ops-lab-worker';
const SUPPORTED_KINDS = ['propose', 'message', 'stop', 'takeover'];
const CAPABILITIES = Object.freeze({
  propose: { supported: true },
  message: { supported: true },
  pause: { supported: false, reason: 'host-cannot-pause-execution' },
  resume: { supported: false, reason: 'resume-requires-redispatch' },
  stop: { supported: true },
  retry: { supported: false, reason: 'retry-unsupported-use-takeover' },
  takeover: { supported: true },
});
const SECRET_KEY_RE = /(?:token|secret|password|authorization|credential|api[-_]?key)/i;
let tmpCounter = 0;

function isObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function nowIso() { return new Date().toISOString(); }
function sha256(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function sanitize(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, 600);
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitize(v, depth + 1));
  if (isObj(value)) {
    const out = {};
    for (const key of Object.keys(value).slice(0, 30)) {
      out[key] = SECRET_KEY_RE.test(key) ? '[redacted]' : sanitize(value[key], depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 200);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  tmpCounter += 1;
  const tmp = `${filePath}.tmp.${process.pid}.${tmpCounter}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function safeOwner(hostId) {
  const cleaned = String(hostId || '').replace(/[^A-Za-z0-9_.@-]/g, '-').slice(0, 80);
  return OWNER_RE.test(cleaned) ? cleaned : 'controller-host';
}

function normalizeEntries(list, kind, seenTokens) {
  if (!Array.isArray(list)) throw new Error(`${kind}-must-be-array`);
  const out = [];
  for (const raw of list) {
    if (!isObj(raw)) throw new Error(`invalid-${kind}-entry`);
    const token = typeof raw.token === 'string' ? raw.token : '';
    if (!token) throw new Error(`${kind}-token-required`);
    if (token === FORMER_DEFAULT_TOKEN) throw new Error(`${kind}-token-forbidden-default`);
    if (Buffer.byteLength(token, 'utf8') < MIN_TOKEN_BYTES) throw new Error(`${kind}-token-too-short`);
    if (seenTokens.has(token)) throw new Error('duplicate-client-token');
    seenTokens.add(token);
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
    const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
    if (!ID_RE.test(clientId)) throw new Error(`${kind}-clientId-invalid`);
    if (!hostId || hostId.length > 128) throw new Error(`${kind}-hostId-invalid`);
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
      if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) throw new Error(`${kind}-expiresAt-invalid`);
    }
    if (kind === 'controller') {
      const allowedKinds = raw.allowedKinds === undefined ? [...SUPPORTED_KINDS] : raw.allowedKinds;
      if (!Array.isArray(allowedKinds) || allowedKinds.length === 0) throw new Error('controller-allowedKinds-invalid');
      for (const k of allowedKinds) {
        if (!COMMAND_KINDS.includes(k) || !SUPPORTED_KINDS.includes(k)) throw new Error(`controller-allowedKind-invalid:${String(k)}`);
      }
      let taskIds = null;
      if (raw.taskIds !== undefined) {
        if (!Array.isArray(raw.taskIds)) throw new Error('controller-taskIds-invalid');
        for (const id of raw.taskIds) if (typeof id !== 'string' || !TASK_ID_RE.test(id)) throw new Error('controller-taskId-invalid');
        taskIds = [...raw.taskIds];
      }
      out.push({ token, clientId, hostId, allowedKinds: [...new Set(allowedKinds)], taskIds, expiresAt: raw.expiresAt ?? null, revoked: raw.revoked === true });
    } else {
      out.push({ token, clientId, hostId, expiresAt: raw.expiresAt ?? null, revoked: raw.revoked === true });
    }
  }
  return out;
}

function normalizeInitialApprovals(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('approvals-must-be-array');
  return list.map((raw) => {
    if (!isObj(raw)) throw new Error('invalid-approval-entry');
    const approval = {
      schema: 1,
      approvalId: String(raw.approvalId || ''),
      action: String(raw.action || ''),
      taskId: String(raw.taskId || ''),
      attempt: raw.attempt,
      approvedBy: String(raw.approvedBy || 'lab-approver'),
      status: 'approved',
      expiresAt: raw.expiresAt ?? null,
      revoked: raw.revoked === true,
      consumedBy: null,
      createdAt: nowIso(),
    };
    if (!ID_RE.test(approval.approvalId)) throw new Error('invalid-approval-id');
    if (!['stop', 'takeover'].includes(approval.action)) throw new Error('invalid-approval-action');
    if (!TASK_ID_RE.test(approval.taskId)) throw new Error('invalid-approval-task');
    if (!Number.isInteger(approval.attempt) || approval.attempt < 1) throw new Error('invalid-approval-attempt');
    if (approval.expiresAt !== null && (typeof approval.expiresAt !== 'string' || Number.isNaN(Date.parse(approval.expiresAt)))) {
      throw new Error('invalid-approval-expiry');
    }
    return approval;
  });
}

export function createIsolatedOpsAuthority({
  repoRoot,
  piWebBaseUrl,
  port = 0,
  host = '127.0.0.1',
  environment = ENV,
  controllers = [],
  approvers = [],
  approvals = [],
  maxEvents = 200,
  maxCommands = 200,
  piwebTimeoutMs = 15_000,
  terminationTimeoutMs = 6_000,
  pollIntervalMs = 150,
  observeGraceMs = 1_200,
} = {}) {
  if (!repoRoot || typeof repoRoot !== 'string') throw new Error('repoRoot-required');
  if (!piWebBaseUrl || typeof piWebBaseUrl !== 'string') throw new Error('piWebBaseUrl-required');
  if (environment !== ENV) throw new Error(`environment-not-admitted: only ${ENV} is allowed`);
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error(`loopback-host-required: refusing to listen on ${host}`);
  const resolvedRepo = path.resolve(repoRoot);
  const seenTokens = new Set();
  const controllerEntries = normalizeEntries(controllers, 'controller', seenTokens);
  const approverEntries = normalizeEntries(approvers, 'approver', seenTokens);
  if (controllerEntries.length === 0) throw new Error('controllers-required');
  if (approverEntries.length === 0) throw new Error('approvers-required');
  const controllersByToken = new Map(controllerEntries.map((entry) => [entry.token, entry]));
  const approversByToken = new Map(approverEntries.map((entry) => [entry.token, entry]));
  const dsDir = resolveCommonDeepstackDir(resolvedRepo);
  const stateFile = path.join(dsDir, 'ops-lab-state.json');
  const piWeb = createPiWebHostClient({ baseUrl: piWebBaseUrl, timeoutMs: piwebTimeoutMs });
  const eventCap = Math.max(4, Math.min(Number.isInteger(maxEvents) ? maxEvents : 200, 1000));
  const commandCap = Math.max(4, Math.min(Number.isInteger(maxCommands) ? maxCommands : 200, 1000));
  const boundedTerminationMs = Math.max(200, Math.min(Number.isInteger(terminationTimeoutMs) ? terminationTimeoutMs : 6000, 30_000));
  const boundedPollMs = Math.max(20, Math.min(Number.isInteger(pollIntervalMs) ? pollIntervalMs : 150, 2000));
  const boundedGraceMs = Math.max(0, Math.min(Number.isInteger(observeGraceMs) ? observeGraceMs : 1200, 10_000));

  function emptyState() {
    return { schema: 1, environment: ENV, approvals: {}, commands: {}, events: [], nextSeq: 0, tasks: {}, savedAt: null };
  }

  let state = emptyState();
  function loadState() {
    if (!fs.existsSync(stateFile)) return;
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch {
      try { fs.renameSync(stateFile, `${stateFile}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      return;
    }
    if (!isObj(parsed) || parsed.schema !== 1 || parsed.environment !== ENV) return;
    state = {
      ...emptyState(),
      ...parsed,
      approvals: isObj(parsed.approvals) ? parsed.approvals : {},
      commands: isObj(parsed.commands) ? parsed.commands : {},
      events: Array.isArray(parsed.events) ? parsed.events : [],
      tasks: isObj(parsed.tasks) ? parsed.tasks : {},
      nextSeq: Number.isInteger(parsed.nextSeq) && parsed.nextSeq >= 0 ? parsed.nextSeq : 0,
    };
  }
  loadState();
  for (const approval of normalizeInitialApprovals(approvals)) {
    if (!state.approvals[approval.approvalId]) state.approvals[approval.approvalId] = approval;
  }

  function persist() {
    state.savedAt = nowIso();
    writeJsonAtomic(stateFile, state);
  }

  function appendEvent(type, { taskId = null, attempt = null, payload = {} } = {}) {
    state.nextSeq = (Number.isInteger(state.nextSeq) ? state.nextSeq : 0) + 1;
    const ev = { seq: state.nextSeq, type, taskId, attempt, ts: nowIso(), payload: sanitize(payload) };
    state.events.push(ev);
    if (state.events.length > eventCap) state.events.splice(0, state.events.length - eventCap);
    return ev;
  }

  function trimCommands() {
    const ids = Object.keys(state.commands);
    if (ids.length <= commandCap) return;
    const sorted = ids.map((id) => ({ id, at: state.commands[id].updatedAt || '' })).sort((a, b) => a.at.localeCompare(b.at));
    for (const entry of sorted.slice(0, sorted.length - commandCap)) delete state.commands[entry.id];
  }

  let chain = Promise.resolve();
  function serialize(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  function gitOut(args) {
    const r = spawnGit(args, { cwd: resolvedRepo });
    return r.status === 0 ? String(r.stdout || '').trim() : null;
  }

  function envelopeView(taskId) {
    const r = showEnvelope(resolvedRepo, taskId);
    return r && r.status === 'PASS' && isObj(r.view) ? r.view : null;
  }

  function revisionOf(view) {
    return `rev-${sha256(JSON.stringify(view)).slice(0, 24)}`;
  }

  function inspectTask(taskId) {
    const view = envelopeView(taskId);
    if (!view) return { exists: false, attempt: null, reason: 'task-not-found' };
    return { exists: true, attempt: view.attempt, revision: revisionOf(view), state: view.state };
  }

  function taskAllowed(entry, taskId) {
    return !Array.isArray(entry.taskIds) || entry.taskIds.includes(taskId);
  }

  function checkTarget(command) {
    const view = envelopeView(command.target.taskId);
    if (!view) return { ok: false, outcome: { state: 'rejected', reason: 'stale-target' } };
    if (view.attempt !== command.target.attempt) {
      return { ok: false, outcome: { state: 'rejected', reason: 'stale-attempt', detail: { expectedAttempt: command.target.attempt, currentAttempt: view.attempt } } };
    }
    const rev = revisionOf(view);
    if (command.expected?.revision !== undefined && command.expected.revision !== null && String(rev) !== String(command.expected.revision)) {
      return { ok: false, outcome: { state: 'rejected', reason: 'stale-revision', detail: { expectedRevision: command.expected.revision, currentRevision: rev } } };
    }
    return { ok: true, view, revision: rev };
  }

  function checkApproval(command) {
    const approval = state.approvals[command.approvalId];
    if (!approval || approval.status !== 'approved' || approval.action !== command.kind
      || approval.taskId !== command.target.taskId || approval.attempt !== command.target.attempt) {
      return { ok: false, reason: 'approval-invalid' };
    }
    if (approval.revoked === true) return { ok: false, reason: 'approval-revoked' };
    if (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.now()) return { ok: false, reason: 'approval-expired' };
    if (approval.consumedBy && approval.consumedBy !== command.commandId) return { ok: false, reason: 'approval-consumed' };
    approval.consumedBy = command.commandId;
    approval.consumedAt = nowIso();
    return { ok: true, approval };
  }

  async function observeTask(taskId) {
    const ts = state.tasks[taskId];
    if (!ts || !ts.sessionId) return;
    const view = envelopeView(taskId);
    if (!view) return;
    if (['executed', 'verified', 'reviewed', 'handed-off', 'escalated'].includes(view.state)) {
      if (ts.status !== view.state) { ts.status = view.state; ts.updatedAt = nowIso(); }
      return;
    }
    if (view.attempt !== ts.attempt || view.state !== 'claimed') return;
    if (ts.status === 'stopped' || ts.status === 'completion-unrecorded') return;
    const active = await piWeb.runActive(ts.sessionId);
    ts.lastObservedAt = nowIso();
    ts.lastActive = active;
    if (active === true) {
      if (ts.status !== 'running') { ts.status = 'running'; ts.updatedAt = nowIso(); }
      return;
    }
    if (active !== false) return;
    const ageMs = Date.now() - Date.parse(ts.dispatchedAt || 0);
    if (!(ageMs > boundedGraceMs)) return;
    const head = gitOut(['rev-parse', 'HEAD']);
    const tree = gitOut(['rev-parse', 'HEAD^{tree}']);
    if (head && tree && head !== ts.baselineHeadSha) {
      const result = completeTask(resolvedRepo, taskId, {
        attempt: ts.attempt,
        expectedRevision: ts.baselineHeadSha,
        candidateHeadSha: head,
        candidateTreeSha: tree,
        evidenceRefs: [`worker:commit:${head}@${tree}`],
        resultStatus: 'completed',
        leaseId: ts.leaseId,
        writerToken: ts.leaseToken,
      });
      if (result.status === 'PASS' || result.replayed === true) {
        let leaseReleased = false;
        try {
          const released = releaseWriter(resolvedRepo, ts.leaseToken);
          leaseReleased = released.status === 'PASS' || released.leaseRevoked === true;
        } catch { leaseReleased = false; }
        ts.status = 'completed';
        ts.candidateHeadSha = head;
        ts.candidateTreeSha = tree;
        ts.leaseReleased = leaseReleased;
        ts.updatedAt = nowIso();
        appendEvent('worker_candidate_recorded', { taskId, attempt: ts.attempt, payload: { candidateHeadSha: head, candidateTreeSha: tree, leaseReleased } });
      } else {
        ts.status = 'completion-unrecorded';
        ts.lastError = result.reason || 'complete-failed';
        ts.updatedAt = nowIso();
        appendEvent('worker_completion_unrecorded', { taskId, attempt: ts.attempt, payload: { reason: ts.lastError } });
      }
    } else if (ts.status === 'running' || ts.status === 'dispatching') {
      ts.status = 'session-idle';
      ts.updatedAt = nowIso();
    }
  }

  async function observeAll() {
    for (const taskId of Object.keys(state.tasks)) {
      const ts = state.tasks[taskId];
      if (!ts || !ts.sessionId) continue;
      if (['stopped', 'completed', 'executed', 'verified', 'reviewed', 'handed-off', 'escalated', 'completion-unrecorded'].includes(ts.status)) continue;
      await observeTask(taskId);
    }
  }

  function dispatchPrompt(command) {
    const parts = [String(command.payload.goal).trim()];
    if (command.payload.scope) parts.push(`Scope: ${String(command.payload.scope).trim()}`);
    if (command.payload.acceptance) parts.push(`Acceptance: ${String(command.payload.acceptance).trim()}`);
    return `${parts.join('\n')}\n\nWork only inside this repository. Verify your change, then commit the result with git.`;
  }

  async function terminateSession(ts) {
    let abort = null;
    try { abort = await piWeb.sendCommand(ts.sessionId, { type: 'abort' }); } catch { abort = null; }
    const deadline = Date.now() + boundedTerminationMs;
    let running = null;
    while (Date.now() <= deadline) {
      running = await piWeb.runActive(ts.sessionId);
      if (running === false) {
        return { terminated: true, detail: { abortStatus: abort?.status ?? 0, abortAccepted: abort?.accepted === true, running: false } };
      }
      if (Date.now() + boundedPollMs > deadline) break;
      await sleep(boundedPollMs);
    }
    return {
      terminated: false,
      reason: running === true ? 'host-still-running-after-abort' : 'host-state-unknown',
      detail: { abortStatus: abort?.status ?? 0, abortAccepted: abort?.accepted === true, running },
    };
  }

  async function executePropose(command, entry) {
    const taskId = command.target.taskId;
    if (state.tasks[taskId] || envelopeView(taskId)) return { state: 'rejected', reason: 'task-already-exists' };
    const head = gitOut(['rev-parse', 'HEAD']);
    if (!head) return { state: 'rejected', reason: 'repository-head-unavailable' };
    const dirty = gitOut(['status', '--porcelain']);
    if (dirty === null) return { state: 'rejected', reason: 'repository-status-unavailable' };
    if (dirty !== '') return { state: 'rejected', reason: 'worktree-not-clean' };
    const created = createTask(resolvedRepo, {
      taskId,
      authorityKind: 'external',
      authorityRef: `controller:${entry.clientId}`,
      authorityRevision: '1',
      expectedRevision: head,
      baselineHeadSha: head,
      authorizationRef: command.commandId,
      dispatchedBy: safeOwner(entry.hostId),
      scopeRef: 'isolated-ops-lab',
    });
    if (created.status !== 'PASS') return { state: 'rejected', reason: `envelope-create-failed:${created.reason || 'unknown'}` };
    const lease = acquireWriter(resolvedRepo, WORKER_OWNER);
    if (lease.status !== 'PASS') return { state: 'rejected', reason: `writer-lease-unavailable:${lease.reason || 'unknown'}`, detail: { taskId } };
    const claim = claimTask(resolvedRepo, taskId, {
      attempt: 1,
      expectedRevision: head,
      owner: WORKER_OWNER,
      leaseId: lease.id,
      writerToken: lease.token,
    });
    if (claim.status !== 'PASS') {
      breakWriter(resolvedRepo, { force: true, reason: `claim-failed:${command.commandId}`, expectId: lease.id });
      return { state: 'rejected', reason: `envelope-claim-failed:${claim.reason || 'unknown'}` };
    }
    const prompt = dispatchPrompt(command);
    const ts = {
      taskId, attempt: 1, baselineHeadSha: head, expectedRevision: head, prompt,
      leaseId: lease.id, leaseToken: lease.token, owner: WORKER_OWNER,
      status: 'dispatching', createdAt: nowIso(), dispatchedAt: nowIso(), updatedAt: nowIso(), sessionId: null, model: null,
    };
    state.tasks[taskId] = ts;
    const session = await piWeb.createSession(resolvedRepo);
    if (!session.ok) {
      ts.status = 'dispatch-unknown'; ts.lastError = 'session-create-failed'; ts.updatedAt = nowIso();
      appendEvent('task_dispatch_unconfirmed', { taskId, attempt: 1, payload: { stage: 'session-create', hostStatus: session.status } });
      return { state: 'unknown', reason: 'piweb-session-create-failed', detail: { taskId, attempt: 1, hostStatus: session.status } };
    }
    ts.sessionId = session.sessionId;
    ts.model = session.model;
    const send = await piWeb.sendCommand(ts.sessionId, buildHostPromptCommand(prompt));
    if (send.accepted) {
      ts.status = 'running'; ts.dispatchedAt = nowIso(); ts.updatedAt = nowIso();
      appendEvent('prompt_dispatched', { taskId, attempt: 1, payload: { sessionId: ts.sessionId, promptSha256: sha256(prompt) } });
      return {
        state: 'delivered', reason: 'isolated-ops-dispatched',
        detail: { taskId, attempt: 1, sessionId: ts.sessionId, lifecyclePhase: 'running', promptDispatched: true },
        updatedAt: nowIso(),
      };
    }
    ts.status = 'dispatch-unconfirmed'; ts.updatedAt = nowIso();
    appendEvent('prompt_dispatch_unconfirmed', { taskId, attempt: 1, payload: { sessionId: ts.sessionId, status: send.status, refused: send.refused } });
    return { state: 'unknown', reason: `host-refused-prompt:${send.status}`, detail: { taskId, attempt: 1, sessionId: ts.sessionId } };
  }

  async function executeMessage(command) {
    const check = checkTarget(command);
    if (!check.ok) return check.outcome;
    await observeTask(command.target.taskId);
    const recheck = checkTarget(command);
    if (!recheck.ok) return recheck.outcome;
    const ts = state.tasks[command.target.taskId];
    if (!ts || !ts.sessionId || ts.attempt !== command.target.attempt) {
      return { state: 'rejected', reason: 'task-session-unavailable' };
    }
    const viewNow = recheck.view;
    if (!['dispatched', 'claimed'].includes(viewNow.state) || ['stopped', 'completed', 'completion-unrecorded'].includes(ts.status)) {
      return { state: 'rejected', reason: 'attempt-not-active', detail: { state: viewNow.state } };
    }
    const activeNow = await piWeb.runActive(ts.sessionId);
    const promptCommand = buildHostPromptCommand(command.payload.instruction);
    if (activeNow === true) promptCommand.streamingBehavior = 'followUp';
    const send = await piWeb.sendCommand(ts.sessionId, promptCommand);
    if (!send.accepted) {
      appendEvent('controller_message_unconfirmed', {
        taskId: command.target.taskId, attempt: ts.attempt,
        payload: { commandId: command.commandId, status: send.status, refused: send.refused },
      });
      return { state: 'unknown', reason: `message-unconfirmed:${send.status}`, detail: { taskId: command.target.taskId, attempt: ts.attempt, sessionId: ts.sessionId } };
    }
    ts.lastMessage = { commandId: command.commandId, bytes: Buffer.byteLength(command.payload.instruction, 'utf8'), sha256: sha256(command.payload.instruction), sentAt: nowIso() };
    ts.updatedAt = nowIso();
    appendEvent('controller_message_delivered', {
      taskId: command.target.taskId, attempt: ts.attempt,
      payload: { commandId: command.commandId, sessionId: ts.sessionId, instructionSha256: ts.lastMessage.sha256 },
    });
    return { state: 'delivered', reason: 'message-delivered', detail: { taskId: command.target.taskId, attempt: ts.attempt, sessionId: ts.sessionId, hostAccepted: true }, updatedAt: nowIso() };
  }

  async function executeStopOrTakeover(command, entry) {
    const taskId = command.target.taskId;
    await observeTask(taskId);
    const check = checkTarget(command);
    if (!check.ok) return check.outcome;
    const view = check.view;
    if (!['dispatched', 'claimed', 'suspended'].includes(view.state)) {
      return { state: 'rejected', reason: 'attempt-not-active', detail: { state: view.state } };
    }
    const approval = checkApproval(command);
    if (!approval.ok) return { state: 'rejected', reason: approval.reason };
    const ts = state.tasks[taskId];
    if (!ts || !ts.sessionId || ts.attempt !== view.attempt) return { state: 'rejected', reason: 'task-session-unavailable' };

    const term = await terminateSession(ts);
    const terminated = term.terminated === true;
    let envelopeState = view.state;
    if (terminated && view.state === 'claimed') {
      const head = gitOut(['rev-parse', 'HEAD']) || ts.baselineHeadSha;
      const tree = gitOut(['rev-parse', 'HEAD^{tree}']) || gitOut(['rev-parse', `${ts.baselineHeadSha}^{tree}`]);
      const stopReason = `controller-${command.kind}:${String(command.payload.reason || command.commandId).trim()}`.slice(0, 200);
      const ref = `lab:${command.kind}:${command.commandId}@${tree}`;
      const stopped = completeTask(resolvedRepo, taskId, {
        attempt: ts.attempt,
        expectedRevision: ts.baselineHeadSha,
        candidateHeadSha: head,
        candidateTreeSha: tree,
        evidenceRefs: [ref],
        resultStatus: 'stopped',
        stopReason: stopReason.length >= 3 ? stopReason : 'controller-stop',
        leaseId: ts.leaseId,
        writerToken: ts.leaseToken,
      });
      if (stopped.status === 'PASS' || stopped.replayed === true) envelopeState = 'executed';
      else envelopeState = `complete-failed:${stopped.reason || 'unknown'}`;
    }

    let writerFenced = false;
    let leaseId = ts.leaseId || null;
    const inspected = inspectWriter(resolvedRepo);
    if (inspected.held === true && inspected.id) {
      leaseId = inspected.id;
      const broken = breakWriter(resolvedRepo, { force: true, reason: `isolated-ops-${command.kind}:${command.commandId}`, expectId: inspected.id });
      if (broken.status === 'PASS' || broken.leaseRevoked === true) writerFenced = true;
      if (writerFenced && ts.leaseToken) {
        const still = verifyWriter(resolvedRepo, ts.leaseToken);
        if (still.status === 'PASS') writerFenced = false;
      }
    } else if (inspected.held === false) {
      writerFenced = true;
    }

    const baseDetail = {
      taskId, attempt: ts.attempt, sessionId: ts.sessionId, leaseId, envelopeState,
      termination: terminated ? 'host-confirmed' : term.reason || 'host-state-unknown',
    };

    if (!terminated) {
      ts.updatedAt = nowIso();
      appendEvent('stop_unverified', { taskId, attempt: ts.attempt, payload: { commandId: command.commandId, kind: command.kind, terminated: false, writerFenced, reason: term.reason } });
      return { state: 'unknown', reason: term.reason || 'termination-unverified', terminated: false, writerFenced, detail: baseDetail, updatedAt: nowIso() };
    }
    if (!writerFenced) {
      ts.updatedAt = nowIso();
      appendEvent('stop_fence_unverified', { taskId, attempt: ts.attempt, payload: { commandId: command.commandId, kind: command.kind, terminated: true, writerFenced: false } });
      return { state: 'unknown', reason: 'writer-fence-unverified', terminated: true, writerFenced: false, detail: baseDetail, updatedAt: nowIso() };
    }
    if (command.kind === 'stop') {
      ts.status = 'stopped'; ts.updatedAt = nowIso();
      appendEvent('controller_stop_effected', { taskId, attempt: ts.attempt, payload: { commandId: command.commandId, sessionId: ts.sessionId, leaseId } });
      return {
        state: 'effected', reason: 'stopped-and-fenced', terminated: true, writerFenced: true,
        detail: baseDetail, updatedAt: nowIso(),
      };
    }

    // takeover: old attempt terminated and fenced; redispatch attempt N+1 with a fresh lease/session.
    const redispatch = redispatchTask(resolvedRepo, taskId, {
      expectedRevision: ts.baselineHeadSha,
      baselineHeadSha: ts.baselineHeadSha,
      dispatchedBy: safeOwner(entry.hostId),
      authorizationRef: command.commandId,
    });
    if (redispatch.status !== 'PASS') {
      ts.updatedAt = nowIso();
      appendEvent('takeover_redispatch_failed', { taskId, attempt: ts.attempt, payload: { commandId: command.commandId, reason: redispatch.reason || 'unknown' } });
      return { state: 'unknown', reason: `redispatch-failed:${redispatch.reason || 'unknown'}`, terminated: true, writerFenced: true, detail: baseDetail, updatedAt: nowIso() };
    }
    const newAttempt = Number.isInteger(redispatch.attempt) ? redispatch.attempt : ts.attempt + 1;
    const lease2 = acquireWriter(resolvedRepo, WORKER_OWNER);
    if (lease2.status !== 'PASS') {
      ts.updatedAt = nowIso();
      appendEvent('takeover_lease_unavailable', { taskId, attempt: newAttempt, payload: { commandId: command.commandId, reason: lease2.reason || 'unknown' } });
      return { state: 'unknown', reason: `takeover-lease-unavailable:${lease2.reason || 'unknown'}`, terminated: true, writerFenced: true, detail: { ...baseDetail, newAttempt }, updatedAt: nowIso() };
    }
    const claim2 = claimTask(resolvedRepo, taskId, {
      attempt: newAttempt,
      expectedRevision: ts.baselineHeadSha,
      owner: WORKER_OWNER,
      leaseId: lease2.id,
      writerToken: lease2.token,
    });
    if (claim2.status !== 'PASS') {
      breakWriter(resolvedRepo, { force: true, reason: `takeover-claim-failed:${command.commandId}`, expectId: lease2.id });
      ts.updatedAt = nowIso();
      appendEvent('takeover_claim_failed', { taskId, attempt: newAttempt, payload: { commandId: command.commandId, reason: claim2.reason || 'unknown' } });
      return { state: 'unknown', reason: `takeover-claim-failed:${claim2.reason || 'unknown'}`, terminated: true, writerFenced: true, detail: { ...baseDetail, newAttempt }, updatedAt: nowIso() };
    }
    const session2 = await piWeb.createSession(resolvedRepo);
    if (!session2.ok) {
      ts.updatedAt = nowIso();
      appendEvent('takeover_session_failed', { taskId, attempt: newAttempt, payload: { commandId: command.commandId, hostStatus: session2.status } });
      return { state: 'unknown', reason: 'takeover-session-create-failed', terminated: true, writerFenced: true, detail: { ...baseDetail, newAttempt }, updatedAt: nowIso() };
    }
    const prompt2 = `${ts.prompt}\n\nTakeover note (attempt ${newAttempt}): ${String(command.payload.reason || '').trim() || 'controller takeover'}`;
    const send2 = await piWeb.sendCommand(session2.sessionId, buildHostPromptCommand(prompt2));
    const previousLeases = [
      ...(ts.leaseToken ? [{ attempt: ts.attempt, leaseId: ts.leaseId, leaseToken: ts.leaseToken }] : []),
      ...(Array.isArray(ts.previousLeases) ? ts.previousLeases : []),
    ].slice(0, 5);
    const nextTask = {
      ...ts,
      previousLeases,
      attempt: newAttempt,
      sessionId: session2.sessionId,
      model: session2.model,
      leaseId: lease2.id,
      leaseToken: lease2.token,
      prompt: prompt2,
      status: send2.accepted ? 'running' : 'dispatch-unconfirmed',
      dispatchedAt: nowIso(),
      updatedAt: nowIso(),
      lastMessage: null,
      lastError: send2.accepted ? null : `takeover-prompt:${send2.status}`,
    };
    state.tasks[taskId] = nextTask;
    if (!send2.accepted) {
      appendEvent('takeover_dispatch_unconfirmed', { taskId, attempt: newAttempt, payload: { commandId: command.commandId, sessionId: session2.sessionId, status: send2.status } });
      return { state: 'unknown', reason: `takeover-dispatch-unconfirmed:${send2.status}`, terminated: true, writerFenced: true, detail: { ...baseDetail, newAttempt, sessionId: session2.sessionId }, updatedAt: nowIso() };
    }
    appendEvent('takeover_effected', { taskId, attempt: newAttempt, payload: { commandId: command.commandId, previousAttempt: ts.attempt, sessionId: session2.sessionId, leaseId: lease2.id } });
    return {
      state: 'effected', reason: 'takeover-verified', terminated: true, writerFenced: true,
      detail: { taskId, attempt: newAttempt, previousAttempt: ts.attempt, sessionId: session2.sessionId, leaseId: lease2.id, envelopeState: 'dispatched', termination: 'host-confirmed' },
      updatedAt: nowIso(),
    };
  }

  async function executeCommand(rawCommand, entry) {
    const validated = validateControllerCommand(rawCommand);
    if (!validated.ok) return { state: 'rejected', reason: validated.reason };
    const requestedBy = rawCommand?.requestedBy;
    if (!isObj(requestedBy) || requestedBy.role !== 'Controller'
      || requestedBy.clientId !== entry.clientId || requestedBy.hostId !== entry.hostId) {
      return { state: 'rejected', reason: 'identity-mismatch' };
    }
    const command = { ...validated.command, requestedBy: { role: 'Controller', clientId: entry.clientId, hostId: entry.hostId } };
    const fp = commandFingerprint(command);
    const existing = state.commands[command.commandId];
    if (existing) {
      if (existing.commandFingerprint !== fp) return { state: 'rejected', reason: 'idempotency-conflict' };
      return {
        state: existing.state, reason: existing.reason, detail: existing.detail ?? null,
        terminated: existing.terminated === true, writerFenced: existing.writerFenced === true,
        updatedAt: existing.updatedAt, replayed: true,
      };
    }
    if (!entry.allowedKinds.includes(command.kind)) return { state: 'rejected', reason: `grant-kind-denied:${command.kind}` };
    if (!taskAllowed(entry, command.target.taskId)) return { state: 'rejected', reason: 'task-not-authorized' };
    let outcome;
    try {
      if (command.kind === 'propose') outcome = await executePropose(command, entry);
      else if (command.kind === 'message') outcome = await executeMessage(command);
      else if (command.kind === 'stop' || command.kind === 'takeover') outcome = await executeStopOrTakeover(command, entry);
      else outcome = { state: 'unsupported', reason: `${command.kind}-unsupported-by-isolated-ops` };
    } catch (error) {
      outcome = { state: 'unknown', reason: 'authority-error', detail: { message: String(error?.message || error).slice(0, 200) } };
    }
    const receipt = {
      commandId: command.commandId,
      kind: command.kind,
      controller: { clientId: entry.clientId, hostId: entry.hostId },
      taskId: command.target.taskId,
      attempt: command.target.attempt,
      state: outcome.state,
      reason: outcome.reason || null,
      detail: sanitize(outcome.detail ?? null),
      terminated: outcome.terminated === true,
      writerFenced: outcome.writerFenced === true,
      updatedAt: outcome.updatedAt || nowIso(),
    };
    state.commands[command.commandId] = { commandFingerprint: fp, ...receipt };
    trimCommands();
    appendEvent('command_outcome', {
      taskId: command.target.taskId, attempt: command.target.attempt,
      payload: { commandId: command.commandId, kind: command.kind, state: receipt.state, reason: receipt.reason },
    });
    persist();
    return receipt;
  }

  async function buildView(entry, { since = 0, limit = 20 } = {}) {
    await observeAll();
    persist();
    const taskIds = new Set(Object.keys(state.tasks));
    try {
      const envRoot = path.join(dsDir, 'envelopes');
      for (const name of fs.readdirSync(envRoot)) {
        if (fs.existsSync(path.join(envRoot, name, 'task.json'))) taskIds.add(name);
      }
    } catch { /* no envelope dir yet */ }
    const allowedTaskIds = [...taskIds].filter((id) => taskAllowed(entry, id)).sort();
    const tasks = [];
    for (const id of allowedTaskIds.slice(0, limit)) {
      const view = envelopeView(id);
      const ts = state.tasks[id] || {};
      tasks.push({
        taskId: id, id,
        title: `Task ${id}`,
        project: 'isolated-ops-lab',
        status: view?.state || ts.status || 'UNKNOWN',
        attempt: view?.attempt ?? ts.attempt ?? null,
        candidateHead: view?.candidateHeadSha || ts.candidateHeadSha || null,
        candidateTree: view?.candidateTreeSha || ts.candidateTreeSha || null,
        authorization: view?.authorizationRef || null,
        sessionId: ts.sessionId || null,
        observedActive: ts.lastActive ?? null,
        updatedAt: ts.updatedAt || view?.createdAt || null,
      });
    }
    const visibleEvents = Array.isArray(entry.taskIds)
      ? state.events.filter((ev) => ev.taskId === null || entry.taskIds.includes(ev.taskId))
      : state.events;
    const reconciled = reconcileBridgeEvents(visibleEvents, { lastSeq: since, currentAttempt: null });
    const receipts = Object.values(state.commands)
      .filter((c) => Array.isArray(entry.taskIds) ? entry.taskIds.includes(c.taskId) : true)
      .slice(-limit)
      .map((c) => ({ commandId: c.commandId, kind: c.kind, taskId: c.taskId, attempt: c.attempt, state: c.state, reason: c.reason, updatedAt: c.updatedAt }));
    const approvals = Object.values(state.approvals)
      .filter((a) => Array.isArray(entry.taskIds) ? entry.taskIds.includes(a.taskId) : true)
      .slice(-limit)
      .map((a) => ({ approvalId: a.approvalId, action: a.action, taskId: a.taskId, attempt: a.attempt, approvedBy: a.approvedBy, status: a.status, expiresAt: a.expiresAt ?? null, revoked: a.revoked === true, consumedBy: a.consumedBy ?? null }));
    const counts = {
      running: tasks.filter((t) => ['claimed', 'dispatched'].includes(t.status)).length,
      review: tasks.filter((t) => ['verified', 'reviewed'].includes(t.status)).length,
      queued: 0,
      intervention: tasks.filter((t) => state.tasks[t.taskId]?.status === 'stopped').length,
    };
    return {
      ok: true,
      environment: ENV,
      source: 'isolated-ops-lab',
      stateSource: 'isolated-ops-control',
      projects: [],
      tasks,
      counts,
      nodes: [],
      events: reconciled.accepted,
      ignored: reconciled.ignored,
      gaps: reconciled.gaps,
      cursorBeyondRetention: reconciled.cursorBeyondRetention,
      nextCursor: reconciled.nextCursor,
      receipts,
      approvals,
      selectedTaskId: tasks[0]?.taskId ?? null,
      updatedAt: nowIso(),
      lastSyncAt: nowIso(),
    };
  }


  function bearer(req) {
    const auth = req.headers.authorization || '';
    return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  }

  function authenticate(req, kind) {
    const token = bearer(req);
    if (!token) return { ok: false, status: 401, reason: `${kind}-unauthorized` };
    const table = kind === 'controller' ? controllersByToken : approversByToken;
    const entry = table.get(token);
    if (!entry) return { ok: false, status: 401, reason: `${kind}-unauthorized` };
    const headerClient = String(req.headers['x-deepstack-client-id'] || '').trim();
    if (headerClient !== entry.clientId) return { ok: false, status: 401, reason: 'client-identity-mismatch' };
    if (entry.revoked === true) return { ok: false, status: 403, reason: `${kind}-grant-invalid` };
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()) return { ok: false, status: 403, reason: `${kind}-grant-expired` };
    return { ok: true, entry };
  }

  function sendJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async function readBody(req) {
    const chunks = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        const err = new Error('request-too-large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch {
      const err = new Error('invalid-json');
      err.statusCode = 400;
      throw err;
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, environment: ENV });
      return;
    }
    const isApproverRoute = url.pathname === '/v1/approvals' && req.method === 'POST' || url.pathname === '/v1/approvals/revoke';
    const auth = authenticate(req, isApproverRoute ? 'approver' : 'controller');
    if (!auth.ok) { sendJson(res, auth.status, { ok: false, reason: auth.reason }); return; }
    const entry = auth.entry;

    if (req.method === 'GET' && url.pathname === '/v1/status') {
      sendJson(res, 200, {
        status: 'CONNECTED', source: 'isolated-ops-lab', reason: null,
        lastSyncAt: nowIso(), connectionRef: 'isolated-ops-lab', environment: ENV,
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/capabilities') {
      sendJson(res, 200, CAPABILITIES);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/approvals') {
      const list = Object.values(state.approvals)
        .filter((a) => Array.isArray(entry.taskIds) ? entry.taskIds.includes(a.taskId) : true)
        .slice(0, 50)
        .map((a) => sanitize(a));
      sendJson(res, 200, { ok: true, approvals: list });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/view') {
      const limitRaw = Number(url.searchParams.get('limit') || 20);
      const sinceRaw = Number(url.searchParams.get('since') || 0);
      if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 50) { sendJson(res, 400, { ok: false, reason: 'invalid-limit' }); return; }
      if (!Number.isInteger(sinceRaw) || sinceRaw < 0 || sinceRaw > 1_000_000_000) { sendJson(res, 400, { ok: false, reason: 'invalid-cursor' }); return; }
      const view = await serialize(() => buildView(entry, { limit: limitRaw, since: sinceRaw }));
      sendJson(res, 200, view);
      return;
    }
    if (req.method !== 'POST') { sendJson(res, 404, { ok: false, reason: 'not-found' }); return; }
    let body;
    try { body = await readBody(req); } catch (error) {
      sendJson(res, error.statusCode || 400, { ok: false, reason: error.message });
      return;
    }

    if (url.pathname === '/v1/approvals') {
      const result = await serialize(() => {
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId : '';
        const action = body.action;
        const taskId = typeof body.taskId === 'string' ? body.taskId : '';
        const attempt = body.attempt;
        if (!ID_RE.test(approvalId)) return { status: 400, body: { ok: false, reason: 'invalid-approval-id' } };
        if (!['stop', 'takeover'].includes(action)) return { status: 400, body: { ok: false, reason: 'invalid-approval-action' } };
        if (!TASK_ID_RE.test(taskId)) return { status: 400, body: { ok: false, reason: 'invalid-approval-task' } };
        if (!Number.isInteger(attempt) || attempt < 1) return { status: 400, body: { ok: false, reason: 'invalid-approval-attempt' } };
        if (body.expiresAt !== undefined && body.expiresAt !== null && (typeof body.expiresAt !== 'string' || Number.isNaN(Date.parse(body.expiresAt)))) {
          return { status: 400, body: { ok: false, reason: 'invalid-approval-expiry' } };
        }
        if (Array.isArray(entry.taskIds) && !entry.taskIds.includes(taskId)) return { status: 403, body: { ok: false, reason: 'approver-task-not-authorized' } };
        const existing = state.approvals[approvalId];
        if (existing) {
          const same = existing.action === action && existing.taskId === taskId && existing.attempt === attempt;
          if (!same) return { status: 409, body: { ok: false, reason: 'approval-id-conflict' } };
          return { status: 200, body: { ok: true, approval: sanitize(existing), replayed: true } };
        }
        const approval = {
          schema: 1, approvalId, action, taskId, attempt,
          approvedBy: entry.clientId, status: 'approved',
          expiresAt: body.expiresAt ?? null, revoked: false, consumedBy: null,
          createdAt: nowIso(),
        };
        state.approvals[approvalId] = approval;
        appendEvent('approval_recorded', { taskId, attempt, payload: { approvalId, action, approvedBy: entry.clientId } });
        persist();
        return { status: 200, body: { ok: true, approval: sanitize(approval), replayed: false } };
      });
      sendJson(res, result.status, result.body);
      return;
    }
    if (url.pathname === '/v1/approvals/revoke') {
      const result = await serialize(() => {
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId : '';
        const approval = state.approvals[approvalId];
        if (!approval) return { status: 404, body: { ok: false, reason: 'unknown-approval' } };
        approval.revoked = true;
        approval.revokedAt = nowIso();
        approval.revokedBy = entry.clientId;
        appendEvent('approval_revoked', { taskId: approval.taskId, attempt: approval.attempt, payload: { approvalId } });
        persist();
        return { status: 200, body: { ok: true, approval: sanitize(approval) } };
      });
      sendJson(res, result.status, result.body);
      return;
    }
    if (url.pathname === '/v1/inspect') {
      const target = isObj(body.target) ? body.target : null;
      const taskId = typeof target?.taskId === 'string' ? target.taskId : '';
      if (!TASK_ID_RE.test(taskId)) { sendJson(res, 400, { ok: false, reason: 'invalid-target-task' }); return; }
      if (!taskAllowed(entry, taskId)) { sendJson(res, 200, { exists: false, attempt: null, reason: 'task-not-authorized' }); return; }
      const result = await serialize(async () => {
        await observeTask(taskId);
        return inspectTask(taskId);
      });
      sendJson(res, 200, result);
      return;
    }
    if (url.pathname === '/v1/execute') {
      const command = isObj(body.command) ? body.command : null;
      if (!command) { sendJson(res, 200, { state: 'rejected', reason: 'invalid-command', updatedAt: nowIso() }); return; }
      const result = await serialize(() => executeCommand(command, entry));
      sendJson(res, 200, result);
      return;
    }
    if (url.pathname === '/v1/reconcile') {
      const commandId = typeof body.commandId === 'string' ? body.commandId : '';
      if (!ID_RE.test(commandId)) { sendJson(res, 400, { ok: false, reason: 'invalid-command-id' }); return; }
      const result = await serialize(async () => {
        const existing = state.commands[commandId];
        if (existing) {
          if (!taskAllowed(entry, existing.taskId)) return { state: 'rejected', reason: 'task-not-authorized' };
          await observeTask(existing.taskId);
          persist();
          return {
            state: existing.state, reason: existing.reason, detail: existing.detail ?? null,
            terminated: existing.terminated === true, writerFenced: existing.writerFenced === true,
            updatedAt: existing.updatedAt, reconciled: true,
          };
        }
        if (isObj(body.command)) {
          const validated = validateControllerCommand(body.command);
          if (!validated.ok) return { state: 'rejected', reason: validated.reason };
        }
        return { state: 'unknown', reason: 'reconcile-not-found', commandId };
      });
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { ok: false, reason: 'not-found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal-error' });
    });
  });

  return {
    start: () => new Promise((resolve, reject) => {
      const onError = (error) => { server.removeListener('error', onError); reject(error); };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve({ host, port: addr.port, baseUrl: loopbackBaseUrl(host, addr.port) });
      });
    }),
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
    statePath: stateFile,
    capabilities: () => CAPABILITIES,
  };
}
