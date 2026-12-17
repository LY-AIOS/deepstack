#!/usr/bin/env node
/**
 * R4 isolated lab: Mac controller <-> Linux VM worker (vm80) real collaboration evidence.
 *
 * Topology:
 *   Mac controller (Controller SDK + ops-controller-transport)
 *     --ssh -L loopback tunnel--> isolated OPS authority (127.0.0.1 on vm80)
 *        -> Pi-Web 0.22.2 (127.0.0.1 on vm80) -> real model gateway via ssh -R loopback tunnel
 *   OPS authority is the only dispatch/approval/receipt path; Pi-Web/Task Envelope/Writer Lease
 *   remain the execution and authority records on the Linux worker.
 *
 * Requires: clean git worktree, ssh host vm80, vm80 installed Pi-Web 0.22.2 at the default path,
 * Mac model gateway http://127.0.0.1:3425/v1. Writes one JSON report; does not commit anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createControllerSdk, createExternalControllerProvider } from '../../../lib/controller-sdk.mjs';
import { createOpsControllerTransport } from '../../../adapters/ops-lab/ops-controller-transport.mjs';
import { fetchGitHubIssueView, fetchOpsTaskView } from '../../../adapters/ops-lab/readonly-task-views.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
const REMOTE_HOST = 'vm80';
const PIWEB_BIN = '/tmp/r4-lab/piweb/node_modules/@agegr/pi-web/bin/pi-web.js';
const MODEL_GATEWAY = 'http://127.0.0.1:3425/v1';
const CTRL1 = { role: 'Controller', clientId: 'r4-ctrl-1', hostId: 'mac-r4-controller' };
const CTRL2 = { role: 'Controller', clientId: 'r4-ctrl-2', hostId: 'mac-r4-controller-2' };
const tokens = {
  ctrl1: 'r4c1-' + crypto.randomBytes(18).toString('hex'),
  ctrl2: 'r4c2-' + crypto.randomBytes(18).toString('hex'),
  approver: 'r4ap-' + crypto.randomBytes(18).toString('hex'),
};
const checks = [];
function check(scenario, name, pass, observed = undefined) {
  const row = { scenario, name, pass: Boolean(pass), ...(observed !== undefined ? { observed } : {}) };
  checks.push(row);
  return row.pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { out: path.join(ROOT, 'docs/evidence/v0.3.15/r4-lab.json') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = path.resolve(argv[i + 1]);
  }
  return out;
}

function sshExec(remoteCmd, { timeoutMs = 60000, input = undefined } = {}) {
  return spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', REMOTE_HOST, remoteCmd], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, ...(input !== undefined ? { input } : {}),
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function pickRemotePort() {
  const r = sshExec("ss -ltn 2>/dev/null | awk '{print $4}' | grep -oE '[0-9]+$' | sort -n | tr '\\n' ' '", { timeoutMs: 15000 });
  const used = new Set(String(r.stdout || '').split(/\s+/).filter(Boolean).map(Number));
  for (let p = 34625; p < 34660; p += 1) if (!used.has(p)) return p;
  throw new Error('no-free-remote-port');
}

async function waitFor(fn, timeoutMs, label, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`timeout:${label}${lastError ? ':' + lastError.message : ''}`);
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* raw */ }
  return { status: res.status, ok: res.ok, json, text };
}

function makeSdk(transport, identity = CTRL1) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r4-ctrl-store-'));
  const provider = createExternalControllerProvider({ providerId: 'isolated-ops-lab', transport });
  const sdk = createControllerSdk({ provider, identity, storeDir });
  return { sdk, storeDir };
}

function proposeCommand(commandId, taskId, { goal, scope, acceptance }) {
  return { commandId, kind: 'propose', target: { taskId }, payload: { goal, scope, acceptance } };
}

const SIMPLE_FIX = {
  goal: 'Fix src/sum.mjs so that sum(a, b) returns a + b, run the test suite, then commit the change with git. Keep the change minimal and do not modify the tests.',
  scope: 'src/sum.mjs only',
  acceptance: 'node --test passes and the fix is committed',
};

async function approve(baseUrl, approvalId, action, taskId, attempt) {
  const r = await httpJson(`${baseUrl}/v1/approvals`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.approver}`, 'x-deepstack-client-id': 'r4-approver', 'content-type': 'application/json' },
    body: JSON.stringify({ approvalId, action, taskId, attempt }),
  });
  return { status: r.status, ok: r.json?.ok === true, reason: r.json?.reason ?? null };
}

async function startTunnel(authorityPort) {
  const localPort = await freePort();
  const proc = spawn('ssh', [
    '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${authorityPort}`, REMOTE_HOST,
  ], { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  const baseUrl = `http://127.0.0.1:${localPort}`;
  await waitFor(async () => {
    try { const r = await fetch(`${baseUrl}/health`); return r.ok; } catch { return false; }
  }, 15000, 'controller-tunnel');
  return { localPort, baseUrl, proc };
}

async function killTunnel(tunnel) {
  if (!tunnel?.proc) return;
  try { tunnel.proc.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(250);
  try { tunnel.proc.kill('SIGKILL'); } catch { /* ignore */ }
}

async function startLab({ name, modelId, sourceRoot, rport }) {
  const workdir = `/tmp/r4-lab/run-${name}-${Date.now()}`;
  const remoteCmd = `env R4_CTRL_TOKEN='${tokens.ctrl1}' R4_CTRL2_TOKEN='${tokens.ctrl2}' R4_APPROVER_TOKEN='${tokens.approver}' node '${sourceRoot}/docs/evidence/v0.3.15/r4-remote-worker.mjs' --workdir '${workdir}' --source-root '${sourceRoot}' --model '${modelId}' --model-base-url 'http://127.0.0.1:${rport}/v1' --piweb-bin '${PIWEB_BIN}'`;
  const proc = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', REMOTE_HOST, remoteCmd], {
    stdio: ['ignore', 'pipe', 'pipe'], shell: false,
  });
  let stdoutBuf = '';
  let stderrBuf = '';
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('R4_READY ')) {
        try { readyResolve(JSON.parse(line.slice('R4_READY '.length))); } catch (error) { readyReject(error); }
      }
    }
  });
  proc.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); if (stderrBuf.length > 20000) stderrBuf = stderrBuf.slice(-20000); });
  proc.on('exit', (code) => { readyReject(new Error(`remote-worker-exited:${code}:${stderrBuf.slice(-400)}`)); });
  const ready = await Promise.race([
    readyPromise,
    (async () => { await sleep(45000); throw new Error(`remote-worker-ready-timeout:${stderrBuf.slice(-400)}`); })(),
  ]);
  const tunnel = await startTunnel(ready.authorityPort);
  const transport = createOpsControllerTransport({ baseUrl: tunnel.baseUrl, token: tokens.ctrl1, clientId: CTRL1.clientId, hostId: CTRL1.hostId, timeoutMs: 20000 });
  const transport2 = createOpsControllerTransport({ baseUrl: tunnel.baseUrl, token: tokens.ctrl2, clientId: CTRL2.clientId, hostId: CTRL2.hostId, timeoutMs: 20000 });
  return { name, modelId, sourceRoot, workdir, ready, proc, tunnel, transport, transport2, baseUrl: tunnel.baseUrl, repo: ready.repoRoot, piwebPort: ready.piWebPort };
}

async function stopLab(lab, { keepWorkdir = false } = {}) {
  try { await killTunnel(lab.tunnel); } catch { /* ignore */ }
  try { lab.proc?.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(300);
  sshExec(`kill ${lab.ready.piwebPid} ${lab.ready.workerPid} 2>/dev/null; sleep 0.4; kill -9 ${lab.ready.piwebPid} ${lab.ready.workerPid} 2>/dev/null; true`, { timeoutMs: 15000 });
  if (!keepWorkdir) sshExec(`rm -rf '${lab.workdir}'`, { timeoutMs: 20000 });
}

function remoteInspect(lab, taskId, { runTests = false, probeWrite = false, piwebPort = false } = {}) {
  const args = ['--source-root', lab.sourceRoot, '--repo', lab.repo, '--task', taskId];
  if (runTests) args.push('--run-tests');
  if (probeWrite) args.push('--probe-write');
  if (piwebPort) args.push('--piweb-port', String(lab.piwebPort));
  const cmd = `node '${lab.sourceRoot}/docs/evidence/v0.3.15/r4-remote-inspect.mjs' ${args.map((a) => `'${a}'`).join(' ')}`;
  const r = sshExec(cmd, { timeoutMs: 90000 });
  const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('R4_INSPECT '));
  if (!line) throw new Error(`remote-inspect-failed:${String(r.stderr || '').slice(0, 300)}`);
  return JSON.parse(line.slice('R4_INSPECT '.length));
}

function waitRemoteShell(lab, condition, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const cmd = `cd '${lab.repo}' && (${condition})`;
      const r = sshExec(cmd, { timeoutMs: 15000 });
      if (r.status === 0) { resolve({ ok: true, elapsedMs: Date.now() - started, observedAt: new Date().toISOString() }); return; }
      if (Date.now() - started > timeoutMs) { resolve({ ok: false, elapsedMs: Date.now() - started }); return; }
      setTimeout(tick, 1200);
    };
    tick();
  });
}

async function pollTaskView(transport, since, predicate, timeoutMs = 45000) {
  return waitFor(async () => {
    const view = await transport.taskView({ since, limit: 20 });
    return predicate(view) ? view : null;
  }, timeoutMs, 'task-view-condition', 1000);
}

function receiptSummary(receipt) {
  return {
    commandId: receipt?.commandId ?? null,
    state: receipt?.state ?? null,
    reason: receipt?.reason ?? null,
    stages: receipt?.stages ?? null,
    detail: receipt?.detail ?? null,
    terminated: receipt?.terminated === true || undefined,
    writerFenced: receipt?.writerFenced === true || undefined,
  };
}

async function scenarioA(sourceRoot, rport) {
  const lab = await startLab({ name: 'a', modelId: 'deepseek/deepseek-flash', sourceRoot, rport });
  const out = { modelId: 'deepseek/deepseek-flash', modelIdentity: 'magpie/deepseek/deepseek-flash', taskId: 'T-R4-A' };
  try {
    const { sdk } = makeSdk(lab.transport, CTRL1);
    const proposeRes = await sdk.submit(proposeCommand('r4-a-propose-1', 'T-R4-A', SIMPLE_FIX));
    out.propose = receiptSummary(proposeRes.receipt);
    check('A', 'propose delivered to real Linux Pi-Web session', proposeRes.ok && proposeRes.receipt.state === 'delivered' && Boolean(proposeRes.receipt.detail?.sessionId), out.propose);
    const sessionId = proposeRes.receipt.detail?.sessionId ?? null;

    const msgRes = await sdk.submit({
      commandId: 'r4-a-message-1', kind: 'message', target: { taskId: 'T-R4-A', attempt: 1 },
      payload: { instruction: 'Also create NOTES.md at the repository root containing exactly the single line R4_INTERVENTION_TOKEN_7f3a, then commit it too.' },
    });
    out.intervention = receiptSummary(msgRes.receipt);
    check('A', 'intervention message delivered before disconnect', msgRes.ok && msgRes.receipt.state === 'delivered', out.intervention);

    const viewBefore = await lab.transport.taskView({ since: 0, limit: 20 });
    const cursor = viewBefore.nextCursor;
    out.beforeDisconnect = { cursor, events: viewBefore.events.map((e) => ({ seq: e.seq, type: e.type })), tasks: viewBefore.tasks };
    out.sessionId = sessionId;

    await killTunnel(lab.tunnel);
    const down = await waitFor(async () => {
      try { await fetch(`${lab.baseUrl}/health`); return false; } catch { return true; }
    }, 5000, 'controller-disconnected', 100);
    out.disconnectedAt = new Date().toISOString();
    check('A', 'controller link actually disconnected', down === true, { localPort: lab.tunnel.localPort, healthReachable: !down });

    const completed = await waitRemoteShell(lab, "test -f NOTES.md && grep -q 'a + b' src/sum.mjs && [ -z \"$(git status --porcelain)\" ]", 120000);
    out.completedWhileDisconnected = completed;
    out.completionObservedAt = new Date().toISOString();
    check('A', 'authorized Linux task continued and finished while controller was disconnected', completed.ok === true, { elapsedMs: completed.elapsedMs });

    const tunnel2 = await startTunnel(lab.ready.authorityPort);
    lab.tunnel = tunnel2;
    const transport2 = createOpsControllerTransport({ baseUrl: tunnel2.baseUrl, token: tokens.ctrl1, clientId: CTRL1.clientId, hostId: CTRL1.hostId, timeoutMs: 20000 });
    out.reconnected = { localPort: tunnel2.localPort, at: new Date().toISOString() };
    const viewAfter = await pollTaskView(transport2, cursor, (v) => v.tasks[0]?.status === 'executed', 45000);
    out.afterReconnect = {
      cursor,
      nextCursor: viewAfter.nextCursor,
      events: viewAfter.events.map((e) => ({ seq: e.seq, type: e.type })),
      gaps: viewAfter.gaps,
      cursorBeyondRetention: viewAfter.cursorBeyondRetention,
      tasks: viewAfter.tasks,
    };
    check('A', 'reconnect resumes from cursor with no gaps and completed candidate visible', viewAfter.events.length > 0 && viewAfter.gaps.length === 0 && viewAfter.tasks[0]?.status === 'executed' && Boolean(viewAfter.tasks[0]?.candidateHead), { gapCount: viewAfter.gaps.length, task: viewAfter.tasks[0] });
    const replaySdk = makeSdk(transport2, CTRL1).sdk;
    const replayPropose = await replaySdk.submit(proposeCommand('r4-a-propose-1', 'T-R4-A', SIMPLE_FIX));
    const replayMessage = await replaySdk.submit({
      commandId: 'r4-a-message-1', kind: 'message', target: { taskId: 'T-R4-A', attempt: 1 },
      payload: { instruction: 'Also create NOTES.md at the repository root containing exactly the single line R4_INTERVENTION_TOKEN_7f3a, then commit it too.' },
    });
    const viewAfterReplay = await transport2.taskView({ since: viewAfter.nextCursor, limit: 20 });
    out.replay = {
      proposeState: replayPropose.receipt.state,
      messageState: replayMessage.receipt.state,
      newEventsAfterReplay: viewAfterReplay.events.length,
      cursorAdvanced: viewAfterReplay.nextCursor !== viewAfter.nextCursor,
    };
    check('A', 'idempotent command replay reuses stored receipts without re-execution', replayPropose.receipt.state === 'delivered' && replayMessage.receipt.state === 'delivered' && viewAfterReplay.events.length === 0 && viewAfterReplay.nextCursor === viewAfter.nextCursor, out.replay);

    const inspect = remoteInspect(lab, 'T-R4-A', { runTests: true, piwebPort: true });
    out.inspect = inspect;
    check('A', 'both real instructions consumed (fix committed + intervention token file committed)', inspect.git.sumFile?.includes('a + b') && inspect.git.notesFile === 'R4_INTERVENTION_TOKEN_7f3a' && inspect.git.commitCount >= 2, { commitCount: inspect.git.commitCount, log: inspect.git.log, notes: inspect.git.notesFile });
    check('A', 'candidate bound to attempt 1 tree and envelope verifies', inspect.envelope?.state === 'executed' && inspect.envelope?.candidateTreeSha === inspect.git.tree && inspect.verify?.status === 'PASS' && inspect.envelope.evidenceRefs.every((r) => r.endsWith('@' + inspect.git.tree)), { state: inspect.envelope?.state, tree: inspect.git.tree, verify: inspect.verify });
    check('A', 'tests pass after real model task and lease is released', inspect.tests?.exitCode === 0 && inspect.lease.held === false, { tests: inspect.tests, lease: inspect.lease });
    out.sessionInactive = inspect.piweb;

    const badTransport = createOpsControllerTransport({ baseUrl: tunnel2.baseUrl, token: 'r4-wrong-token-0000000000', clientId: CTRL1.clientId, hostId: CTRL1.hostId, timeoutMs: 5000 });
    const badExec = await badTransport.execute({ ...proposeCommand('r4-a-bad', 'T-R4-BAD', SIMPLE_FIX), requestedBy: CTRL1 });
    const ctrlApprove = await httpJson(`${tunnel2.baseUrl}/v1/approvals`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.ctrl1}`, 'x-deepstack-client-id': CTRL1.clientId, 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId: 'r4-a-self-approve', action: 'stop', taskId: 'T-R4-A', attempt: 1 }),
    });
    out.securityNegatives = { wrongToken: badExec, controllerApproval: { status: ctrlApprove.status, reason: ctrlApprove.json?.reason ?? null } };
    check('A', 'wrong controller token rejected and controller cannot self-approve', badExec.state === 'rejected' && badExec.reason === 'controller-unauthorized' && ctrlApprove.status === 401 && ctrlApprove.json?.reason === 'approver-unauthorized', out.securityNegatives);
    return out;
  } finally {
    await stopLab(lab);
  }
}

async function scenarioB(sourceRoot, rport) {
  const lab = await startLab({ name: 'b', modelId: 'auto/minimax-m4', sourceRoot, rport });
  const out = { modelId: 'auto/minimax-m4', modelIdentity: 'magpie/auto/minimax-m4', taskId: 'T-R4-B' };
  try {
    const sdk1 = makeSdk(lab.transport, CTRL1).sdk;
    const sdk2 = makeSdk(lab.transport2, CTRL2).sdk;
    const slowGoal = 'Create docs/part-01.md through docs/part-06.md one file at a time. Each file must contain a short migration checklist with 10 numbered items. After all six files exist, commit all of them with git. Do not modify src/ or test/.';
    const proposeRes = await sdk1.submit(proposeCommand('r4-b-propose-1', 'T-R4-B', {
      goal: slowGoal, scope: 'docs/ only', acceptance: 'six committed files and node --test still passes',
    }));
    out.propose = receiptSummary(proposeRes.receipt);
    check('B', 'slow real MiniMax task delivered to Linux worker', proposeRes.ok && proposeRes.receipt.state === 'delivered', out.propose);

    for (const id of ['r4-b-approve-a', 'r4-b-approve-b']) {
      const a = await approve(lab.baseUrl, id, 'stop', 'T-R4-B', 1);
      check('B', 'approver registered ' + id, a.ok, a);
    }
    const sdk1Approval = await sdk1.recordApproval({ approvalId: 'r4-b-approve-a', action: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, approvedBy: 'r4-approver' });
    const sdk2Approval = await sdk2.recordApproval({ approvalId: 'r4-b-approve-b', action: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, approvedBy: 'r4-approver' });
    check('B', 'controller-local approvals recorded', sdk1Approval.ok && sdk2Approval.ok, { sdk1: sdk1Approval.ok, sdk2: sdk2Approval.ok });

    const [stopA, stopB] = await Promise.all([
      sdk1.submit({ commandId: 'r4-b-stop-a', kind: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, payload: { reason: 'controller A stop' }, approvalId: 'r4-b-approve-a' }),
      sdk2.submit({ commandId: 'r4-b-stop-b', kind: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, payload: { reason: 'controller B stop' }, approvalId: 'r4-b-approve-b' }),
    ]);
    const results = [receiptSummary(stopA.receipt), receiptSummary(stopB.receipt)];
    out.dualControllerRace = results;
    const effected = results.filter((r) => r.state === 'effected');
    const rejected = results.filter((r) => r.state === 'rejected');
    check('B', 'two controllers racing stop: exactly one effected, one rejected', effected.length === 1 && rejected.length === 1 && effected[0].state === 'effected' && effected[0].detail?.termination === 'host-confirmed', results);
    const rawStopA = await lab.transport.execute({ commandId: 'r4-b-stop-a', kind: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, payload: { reason: 'controller A stop' }, expected: { attempt: 1 }, approvalId: 'r4-b-approve-a', requestedBy: CTRL1 });
    const rawStopB = await lab.transport2.execute({ commandId: 'r4-b-stop-b', kind: 'stop', target: { taskId: 'T-R4-B', attempt: 1 }, payload: { reason: 'controller B stop' }, expected: { attempt: 1 }, approvalId: 'r4-b-approve-b', requestedBy: CTRL2 });
    out.authorityRawReceipts = [rawStopA, rawStopB].map((r) => ({ state: r.state, reason: r.reason, terminated: r.terminated === true, writerFenced: r.writerFenced === true, replayed: r.replayed === true }));
    const rawEffected = [rawStopA, rawStopB].find((r) => r.state === 'effected');
    check('B', 'authority raw stop receipt reports terminated + writerFenced (replayed, no re-execution)', Boolean(rawEffected) && rawEffected.terminated === true && rawEffected.writerFenced === true && rawEffected.replayed === true, out.authorityRawReceipts);

    const afterStopMsg = await sdk1.submit({
      commandId: 'r4-b-msg-after-stop', kind: 'message', target: { taskId: 'T-R4-B', attempt: 1 },
      payload: { instruction: 'must not reach stopped worker' },
    });
    out.postStopMessage = receiptSummary(afterStopMsg.receipt);
    check('B', 'message after stop is rejected (no resurrected worker)', afterStopMsg.ok === false && afterStopMsg.receipt.reason === 'attempt-not-active', out.postStopMessage);

    const inspect = remoteInspect(lab, 'T-R4-B', { probeWrite: true, piwebPort: true, runTests: false });
    out.inspect = inspect;
    const oldChecks = inspect.oldWriterChecks || [];
    check('B', 'termination verified and writer fenced (old lease credential rejected)', inspect.lease.held === false && oldChecks.length >= 1 && oldChecks.every((c) => c.verifyStatus === 'FAIL') && inspect.staleWriterWrite?.status === 'FAIL', { lease: inspect.lease, oldChecks, staleWriterWrite: inspect.staleWriterWrite });
    check('B', 'envelope records stopped attempt 1 with bound evidence', inspect.envelope?.state === 'executed' && inspect.envelope?.resultStatus === 'stopped' && inspect.envelope?.evidenceRefs?.length >= 1, { envelope: inspect.envelope });
    check('B', 'Pi-Web host confirms no active run after stop', inspect.piweb?.isStreaming === false || inspect.piweb?.isPromptRunning === false || inspect.piweb?.running === false, inspect.piweb);
    return out;
  } finally {
    await stopLab(lab);
  }
}

async function scenarioC(sourceRoot, rport) {
  const lab = await startLab({ name: 'c', modelId: 'auto/minimax-m4', sourceRoot, rport });
  const out = { modelId: 'auto/minimax-m4', modelIdentity: 'magpie/auto/minimax-m4', taskId: 'T-R4-C' };
  try {
    const sdk = makeSdk(lab.transport, CTRL1).sdk;
    const proposeRes = await sdk.submit(proposeCommand('r4-c-propose-1', 'T-R4-C', SIMPLE_FIX));
    out.propose = receiptSummary(proposeRes.receipt);
    const firstSessionId = proposeRes.receipt.detail?.sessionId ?? null;
    check('C', 'MiniMax task attempt 1 delivered', proposeRes.ok && proposeRes.receipt.state === 'delivered', out.propose);

    const pre = await approve(lab.baseUrl, 'r4-c-approve-take', 'takeover', 'T-R4-C', 1);
    check('C', 'takeover approval registered', pre.ok, pre);
    const local = await sdk.recordApproval({ approvalId: 'r4-c-approve-take', action: 'takeover', target: { taskId: 'T-R4-C', attempt: 1 }, approvedBy: 'r4-approver' });
    check('C', 'controller-local takeover approval recorded', local.ok, { ok: local.ok, reason: local.reason ?? null });

    const beforeInspect = remoteInspect(lab, 'T-R4-C', { piwebPort: false });
    out.preTakeoverState = beforeInspect.stateTask ?? null;
    out.preTakeoverOldWriter = beforeInspect.oldWriterChecks ?? [];
    check('C', 'old attempt holds a live lease before takeover', beforeInspect.stateTask?.attempt === 1 && beforeInspect.oldWriterChecks?.some((c) => c.verifyStatus === 'PASS'), { stateTask: beforeInspect.stateTask, oldWriterChecks: beforeInspect.oldWriterChecks });

    const takeRes = await sdk.submit({
      commandId: 'r4-c-take-1', kind: 'takeover', target: { taskId: 'T-R4-C', attempt: 1 },
      payload: { reason: 'worker stalled; redispatch' }, approvalId: 'r4-c-approve-take',
    });
    out.takeover = receiptSummary(takeRes.receipt);
    const secondSessionId = takeRes.receipt.detail?.sessionId ?? null;
    check('C', 'takeover verified termination + fencing and redispatched attempt 2 with fresh session', takeRes.ok && takeRes.receipt.state === 'effected' && takeRes.receipt.detail?.termination === 'host-confirmed' && takeRes.receipt.detail?.attempt === 2 && Boolean(secondSessionId) && secondSessionId !== firstSessionId, { ...out.takeover, firstSessionId, secondSessionId });
    const rawTake = await lab.transport.execute({ commandId: 'r4-c-take-1', kind: 'takeover', target: { taskId: 'T-R4-C', attempt: 1 }, payload: { reason: 'worker stalled; redispatch' }, expected: { attempt: 1 }, approvalId: 'r4-c-approve-take', requestedBy: CTRL1 });
    out.authorityRawTakeover = { state: rawTake.state, reason: rawTake.reason, terminated: rawTake.terminated === true, writerFenced: rawTake.writerFenced === true, replayed: rawTake.replayed === true };
    check('C', 'authority raw takeover receipt reports terminated + writerFenced (replayed, no re-execution)', rawTake.state === 'effected' && rawTake.terminated === true && rawTake.writerFenced === true && rawTake.replayed === true, out.authorityRawTakeover);

    const staleMsg = await sdk.submit({
      commandId: 'r4-c-msg-stale-1', kind: 'message', target: { taskId: 'T-R4-C', attempt: 1 },
      payload: { instruction: 'stale attempt 1 must be rejected' },
    });
    out.staleAttemptCommand = receiptSummary(staleMsg.receipt);
    check('C', 'old authorization/attempt rejected after redispatch', staleMsg.ok === false && staleMsg.receipt.reason === 'stale-attempt', out.staleAttemptCommand);

    const completed = await waitRemoteShell(lab, "grep -q 'a + b' src/sum.mjs && [ -z \"$(git status --porcelain)\" ] && [ \"$(git rev-list --count HEAD)\" -ge 2 ]", 150000);
    out.attempt2Completed = completed;
    check('C', 'redistributed attempt 2 completed a real commit in repo', completed.ok === true, completed);
    const view = await pollTaskView(lab.transport, 0, (v) => v.tasks[0]?.attempt === 2 && v.tasks[0]?.status === 'executed', 45000);
    out.afterAttempt2 = { tasks: view.tasks, events: view.events.map((e) => ({ seq: e.seq, type: e.type })) };

    const inspect = remoteInspect(lab, 'T-R4-C', { runTests: true, piwebPort: true, probeWrite: false });
    out.inspect = inspect;
    check('C', 'attempt 2 candidate tree bound and envelope verifies', inspect.envelope?.attempt === 2 && inspect.envelope?.state === 'executed' && inspect.envelope?.candidateTreeSha === inspect.git.tree && inspect.verify?.status === 'PASS', { envelope: inspect.envelope, tree: inspect.git.tree, verify: inspect.verify });
    check('C', 'old writer lease credential rejected after redispatch', (inspect.oldWriterChecks || []).some((c) => c.attempt === 1 && c.verifyStatus === 'FAIL') && inspect.lease.held === false, { oldWriterChecks: inspect.oldWriterChecks, lease: inspect.lease });
    check('C', 'tests pass after takeover redispatch and lease released', inspect.tests?.exitCode === 0 && inspect.lease.held === false, inspect.tests);
    return out;
  } finally {
    await stopLab(lab);
  }
}

async function scenarioD(sourceRoot, rport) {
  const lab = await startLab({ name: 'd', modelId: 'group/gm', sourceRoot, rport });
  const out = { modelId: 'group/gm', modelIdentity: 'magpie/group/gm', taskId: 'T-R4-D' };
  try {
    const sdk = makeSdk(lab.transport, CTRL1).sdk;
    const proposeRes = await sdk.submit(proposeCommand('r4-d-propose-1', 'T-R4-D', SIMPLE_FIX));
    out.propose = receiptSummary(proposeRes.receipt);
    check('D', 'local authorized model task delivered', proposeRes.ok && proposeRes.receipt.state === 'delivered', out.propose);
    const completed = await waitRemoteShell(lab, "grep -q 'a + b' src/sum.mjs && [ -z \"$(git status --porcelain)\" ] && [ \"$(git rev-list --count HEAD)\" -ge 2 ]", 120000);
    out.completed = completed;
    const view = await pollTaskView(lab.transport, 0, (v) => v.tasks[0]?.status === 'executed', 45000);
    out.after = { tasks: view.tasks };
    const inspect = remoteInspect(lab, 'T-R4-D', { runTests: true });
    out.inspect = { envelope: inspect.envelope, verify: inspect.verify, lease: inspect.lease, tests: inspect.tests, git: inspect.git };
    check('D', 'local model task produced bound candidate and passing tests', completed.ok === true && inspect.envelope?.state === 'executed' && inspect.verify?.status === 'PASS' && inspect.tests?.exitCode === 0, { envelope: inspect.envelope, verify: inspect.verify, tests: inspect.tests });

    const opsView = await fetchOpsTaskView({ baseUrl: lab.baseUrl, token: tokens.ctrl1, clientId: CTRL1.clientId, limit: 5 });
    out.opsTaskView = { ok: opsView.ok, status: opsView.status, reason: opsView.reason ?? null, count: opsView.items.length, items: opsView.items, nextCursor: opsView.nextCursor ?? null };
    check('D', 'read-only bounded OPS task view available', opsView.ok === true && opsView.status === 'AVAILABLE' && opsView.items.length >= 1 && opsView.items.length <= 5 && !JSON.stringify(opsView).includes(tokens.ctrl1), out.opsTaskView);
    return out;
  } finally {
    await stopLab(lab);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  const candidateSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const candidateTree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const branch = spawnSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const report = {
    schema: 1,
    stage: 'R4',
    kind: 'isolated-ops-lab-real-host',
    observedAt: new Date().toISOString(),
    authority: 'experimental-isolated-lab',
    evidenceAuthority: 'experimental-isolated-lab',
    productionChanged: false,
    candidateSha,
    candidateTree,
    branch,
    workingTreeClean: status.status === 0 && String(status.stdout || '').trim() === '',
    host: { platform: process.platform, arch: process.arch, node: process.version, hostname: os.hostname() },
    remoteHost: { sshHost: REMOTE_HOST, description: 'Linux worker host with isolated Pi-Web 0.22.2 + isolated OPS authority' },
    topology: 'Mac Controller SDK -> ssh -L loopback tunnel -> isolated OPS authority (vm80 127.0.0.1) -> Pi-Web 0.22.2 (vm80 127.0.0.1) -> ssh -R loopback tunnel -> Mac model gateway 127.0.0.1:3425',
    modelGateway: { baseUrl: MODEL_GATEWAY, configuredModelIds: ['deepseek/deepseek-flash', 'auto/minimax-m4', 'group/gm'] },
    scenarios: {},
    checks,
    summary: null,
    result: 'FAIL',
    ok: false,
    residual: [],
  };
  if (!report.workingTreeClean) {
    report.blockedReasons = ['working tree is dirty; commit candidate before running the lab'];
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
    console.error('R4_LAB_BLOCKED dirty working tree');
    process.exit(2);
  }

  const remoteHostInfo = sshExec('hostname; uname -sr; node --version; grep -m1 version /tmp/r4-lab/piweb/node_modules/@agegr/pi-web/package.json', { timeoutMs: 20000 });
  report.remoteHost.details = String(remoteHostInfo.stdout || '').trim().split('\n');
  report.remoteHost.sshStatus = remoteHostInfo.status;
  report.remoteHost.piwebVersionLine = report.remoteHost.details.find((line) => line.includes('version')) ?? null;
  const gatewayCheck = await httpJson(MODEL_GATEWAY + '/models');
  report.modelGateway.reachable = gatewayCheck.ok;
  if (gatewayCheck.ok && Array.isArray(gatewayCheck.json?.data)) {
    const ids = new Set(gatewayCheck.json.data.map((m) => m.id));
    report.modelGateway.presentIds = ['deepseek/deepseek-flash', 'auto/minimax-m4', 'group/gm'].filter((id) => ids.has(id));
  }

  const srcDir = `/tmp/r4-lab/src-${candidateSha.slice(0, 12)}`;
  const tarFile = path.join(os.tmpdir(), `r4-src-${candidateSha.slice(0, 12)}.tar`);
  const archive = spawnSync('git', ['archive', '--format=tar', '-o', tarFile, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (archive.status !== 0) throw new Error('git-archive-failed');
  const tarBuf = fs.readFileSync(tarFile);
  fs.rmSync(tarFile, { force: true });
  const copy = sshExec(`rm -rf '${srcDir}' && mkdir -p '${srcDir}' && tar -xf - -C '${srcDir}'`, { timeoutMs: 120000, input: tarBuf });
  if (copy.status !== 0) throw new Error(`source-copy-failed:${String(copy.stderr || '').slice(0, 200)}`);
  report.sourceSnapshot = { remoteDir: srcDir, fromCommit: candidateSha };

  const rport = pickRemotePort();
  const modelTunnel = spawn('ssh', [
    '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-R', `127.0.0.1:${rport}:127.0.0.1:3425`, REMOTE_HOST,
  ], { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  await waitFor(() => {
    const r = sshExec(`curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${rport}/v1/models`, { timeoutMs: 10000 });
    return r.status === 0 && String(r.stdout || '').trim() === '200';
  }, 20000, 'model-reverse-tunnel');
  report.modelReverseTunnel = { remoteLoopbackPort: rport, reachable: true };

  try {
    for (const [name, fn] of [['A', scenarioA], ['B', scenarioB], ['C', scenarioC], ['D', scenarioD]]) {
      try {
        report.scenarios[name] = await fn(srcDir, rport);
        report.scenarios[name].result = 'COMPLETED';
      } catch (error) {
        report.scenarios[name] = { error: String(error?.message || error).slice(0, 600), result: 'ERROR' };
        check(name, 'scenario completed without harness error', false, report.scenarios[name].error);
      }
    }
    const ghToken = spawnSync('gh', ['auth', 'token'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    const token = ghToken.status === 0 ? String(ghToken.stdout || '').trim() : '';
    if (token) {
      const ghView = await fetchGitHubIssueView({ repo: 'LY-AIOS/deepstack', token, limit: 5 });
      report.readonlyGitHubView = {
        ok: ghView.ok, status: ghView.status, reason: ghView.reason ?? null,
        count: ghView.items.length, ids: ghView.items.map((i) => i.id), truncated: ghView.truncated,
      };
      check('views', 'real read-only bounded GitHub issue view', ghView.ok === true && ghView.status === 'AVAILABLE' && ghView.items.length > 0 && ghView.items.length <= 5 && !JSON.stringify(ghView).includes(token), report.readonlyGitHubView);
    } else {
      report.readonlyGitHubView = { ok: false, status: 'BLOCKED', reason: 'gh-auth-token-unavailable' };
      check('views', 'real read-only bounded GitHub issue view', false, report.readonlyGitHubView);
    }
  } finally {
    try { modelTunnel.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(250);
    try { modelTunnel.kill('SIGKILL'); } catch { /* ignore */ }
    sshExec(`rm -rf '${srcDir}'`, { timeoutMs: 20000 });
  }

  const total = checks.length;
  const passed = checks.filter((c) => c.pass).length;
  report.checks = checks;
  report.summary = { total, passed, failed: total - passed, scenarioResults: Object.fromEntries(Object.entries(report.scenarios).map(([k, v]) => [k, v.result])) };
  report.result = passed === total && total > 0 && Object.values(report.scenarios).every((s) => s.result === 'COMPLETED') ? 'PASS' : 'FAIL';
  report.ok = report.result === 'PASS';
  report.residual = [
    'Isolated experimental OPS authority adapter (adapters/ops-lab) is not production AIOS-OPS; production OPS/Managed authority remains NOT_QUALIFIED and was not touched.',
    'Lab authority holds the worker Writer Lease token in 0600 .git/deepstack state so a restart can fence/complete; production host must own lease handling.',
    'Real model task evidence is n=1 per scenario on one Linux worker host (vm80); no general model-quality claim.',
    'Pi-Web 0.22.2 and model gateway are the current configured artifacts on this host; version drift is possible.',
  ];
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, result: report.result, summary: report.summary, out: args.out }));
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  console.error('R4_LAB_ERROR', String(error?.stack || error));
  process.exit(1);
});
