import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createControllerSdk, createExternalControllerProvider } from '../lib/controller-sdk.mjs';
import { createControllerMcpRouter } from '../adapters/controller-mcp/mcp-stdio-server.mjs';
import { spawnGit } from '../lib/git-env.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTROLLER = { role: 'Controller', clientId: 'ctrl-1', hostId: 'test-host' };

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeProvider({ delayMs = 0, reconcileOutcome = { state: 'unknown', reason: 'still-unknown' } } = {}) {
  const state = { executed: 0, reconciled: 0 };
  const provider = createExternalControllerProvider({
    providerId: 'test-ops',
    transport: {
      enforcesApprovalAuthority: true,
      async capabilities() {
        return { propose: true, message: true, pause: true, resume: true, stop: true, retry: true, takeover: true };
      },
      async status() { return { status: 'CONNECTED', source: 'test', lastSyncAt: null }; },
      async inspectTarget() { return { exists: true, attempt: 1 }; },
      async execute() {
        state.executed += 1;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { state: 'accepted', reason: 'accepted-by-provider' };
      },
      async reconcile() {
        state.reconciled += 1;
        return reconcileOutcome;
      },
    },
  });
  return { provider, state };
}

const command = (overrides = {}) => ({
  commandId: 'cmd-concurrent-1',
  kind: 'message',
  target: { taskId: 'T-1', attempt: 1 },
  payload: { instruction: 'apply once' },
  ...overrides,
});

async function runChild(script, args) {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('P1-01 same SDK instance concurrent same commandId executes provider once', async (t) => {
  const store = tmpDir(t, 'ds-p101-same-');
  const { provider, state } = makeProvider({ delayMs: 60 });
  const sdk = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  const [a, b] = await Promise.all([sdk.submit(command()), sdk.submit(command())]);
  assert.equal(state.executed, 1, 'provider.execute must run exactly once');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.receipt.state, 'accepted');
  assert.equal(b.receipt.state, 'accepted');
  assert.equal(fs.existsSync(path.join(store, 'commands', 'cmd-concurrent-1.json')), true);
});

test('P1-01 two SDK instances sharing state root execute provider once', async (t) => {
  const store = tmpDir(t, 'ds-p101-two-');
  const { provider, state } = makeProvider({ delayMs: 60 });
  const sdk1 = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  const sdk2 = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  const [a, b] = await Promise.all([sdk1.submit(command()), sdk2.submit(command())]);
  assert.equal(state.executed, 1, 'shared store must not duplicate execute');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
});

test('P1-01 cross-process same commandId executes provider once', async (t) => {
  const store = tmpDir(t, 'ds-p101-proc-');
  const counter = path.join(store, 'exec-count.log');
  const script = path.join(store, 'child.mjs');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { createControllerSdk, createExternalControllerProvider } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'controller-sdk.mjs')).href)};
const store = process.argv[2];
const counter = process.argv[3];
const provider = createExternalControllerProvider({
  providerId: 'test-ops',
  transport: {
    enforcesApprovalAuthority: true,
    async capabilities() { return { message: true }; },
    async status() { return { status: 'CONNECTED', source: 'test', lastSyncAt: null }; },
    async inspectTarget() { return { exists: true, attempt: 1 }; },
    async execute() {
      fs.appendFileSync(counter, process.pid + '\\n');
      await new Promise((r) => setTimeout(r, 150));
      return { state: 'accepted', reason: 'accepted-by-provider' };
    },
    async reconcile() { return { state: 'unknown', reason: 'still-unknown' }; },
  },
});
const sdk = createControllerSdk({ provider, identity: { role: 'Controller', clientId: process.argv[4], hostId: 'host' }, storeDir: store });
const res = await sdk.submit({ commandId: 'cmd-proc-1', kind: 'message', target: { taskId: 'T-1', attempt: 1 }, payload: { instruction: 'apply once' } });
process.stdout.write(JSON.stringify(res));
`, 'utf8');
  const [a, b] = await Promise.all([
    runChild(script, [store, counter, 'proc-same']),
    runChild(script, [store, counter, 'proc-same']),
  ]);
  const lines = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.equal(lines.length, 1, 'cross-process execute must happen once: ' + JSON.stringify({ a, b }));
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
});

test('P1-01 concurrent same commandId different fingerprint rejects conflict without overwrite', async (t) => {
  const store = tmpDir(t, 'ds-p101-conflict-');
  const { provider, state } = makeProvider({ delayMs: 60 });
  const sdk = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  const first = command({ payload: { instruction: 'first content' } });
  const second = command({ payload: { instruction: 'second content' } });
  const [a, b] = await Promise.all([sdk.submit(first), sdk.submit(second)]);
  assert.equal(state.executed, 1, 'only one conflicting command may execute');
  const results = [a, b];
  assert.equal(results.filter((r) => r.ok === true).length, 1);
  const conflict = results.find((r) => r.ok === false);
  assert.ok(conflict, 'one submit must be rejected');
  assert.equal(conflict.receipt.reason, 'idempotency-conflict');
  const stored = JSON.parse(fs.readFileSync(path.join(store, 'commands', 'cmd-concurrent-1.json'), 'utf8'));
  const winner = results.find((r) => r.ok === true);
  assert.equal(stored.receipt.commandFingerprint, winner.receipt.commandFingerprint);
  assert.equal(stored.command.payload.instruction, winner.receipt.payload.instruction);
});

test('P1-01 crash after provider side effect leaves unknown and reconcile does not re-execute', async (t) => {
  const store = tmpDir(t, 'ds-p101-crash-');
  const counter = path.join(store, 'execute.log');
  const script = path.join(store, 'crash.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { createControllerSdk, createExternalControllerProvider } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'controller-sdk.mjs')).href)};
const store = process.argv[2];
const counter = process.argv[3];
const provider = createExternalControllerProvider({
  providerId: 'test-ops',
  transport: {
    enforcesApprovalAuthority: true,
    async capabilities() { return { message: true }; },
    async status() { return { status: 'CONNECTED', source: 'test', lastSyncAt: null }; },
    async inspectTarget() { return { exists: true, attempt: 1 }; },
    async execute() {
      fs.appendFileSync(counter, 'side-effect\\n');
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    },
    async reconcile() { return { state: 'unknown', reason: 'still-unknown' }; },
  },
});
const sdk = createControllerSdk({ provider, identity: { role: 'Controller', clientId: 'crash', hostId: 'host' }, storeDir: store });
await sdk.submit({ commandId: 'cmd-crash-1', kind: 'message', target: { taskId: 'T-1', attempt: 1 }, payload: { instruction: 'side effect once' } });
`, 'utf8');
  const crashed = await runChild(script, [store, counter]);
  assert.notEqual(crashed.code, 0, 'child should be killed mid-execute');
  assert.equal(fs.readFileSync(counter, 'utf8').trim(), 'side-effect');

  const { provider, state } = makeProvider({ reconcileOutcome: { state: 'effected', reason: 'confirmed-remote' } });
  const sdk = createControllerSdk({ provider, identity: { role: 'Controller', clientId: 'crash', hostId: 'host' }, storeDir: store });
  const replay = await sdk.submit(command({ commandId: 'cmd-crash-1', payload: { instruction: 'side effect once' } }));
  assert.equal(state.executed, 0, 'replay after crash must never execute provider again');
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.state, 'unknown', 'interrupted in-flight command must be unknown, not proposed');
  const reconciled = await sdk.reconcile('cmd-crash-1');
  assert.equal(state.executed, 0, 'reconcile must not re-execute write');
  assert.equal(reconciled.receipt.state, 'effected');
  assert.equal(fs.readFileSync(counter, 'utf8').trim(), 'side-effect');
});

function makeStopProvider({ approvalAuthority = false, executeOutcome = { state: 'accepted', reason: 'accepted-by-provider' } } = {}) {
  const state = { executed: 0 };
  const transport = {
    ...(approvalAuthority ? { enforcesApprovalAuthority: true } : {}),
    async capabilities() {
      return { propose: true, message: true, pause: true, resume: true, stop: true, retry: true, takeover: true };
    },
    async status() { return { status: 'CONNECTED', source: 'test', lastSyncAt: null }; },
    async inspectTarget() { return { exists: true, attempt: 1 }; },
    async execute(command) {
      state.executed += 1;
      return typeof executeOutcome === 'function' ? executeOutcome(command) : executeOutcome;
    },
    async reconcile() { return { state: 'unknown', reason: 'still-unknown' }; },
  };
  return { provider: createExternalControllerProvider({ providerId: 'test-ops', transport }), state };
}

test('P1-02 model-declared approvedBy records only a non-authoritative request and cannot execute stop/takeover', async (t) => {
  const store = tmpDir(t, 'ds-p102-model-');
  const { provider, state } = makeStopProvider({ approvalAuthority: false });
  const sdk = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  const approval = await sdk.recordApproval({
    approvalId: 'apr-model-1', action: 'stop', target: { taskId: 'T-1', attempt: 1 }, approvedBy: 'human-admin',
  });
  assert.equal(approval.ok, true);
  assert.equal(approval.approval.status, 'requested');
  assert.equal(approval.approval.approvedBy, null);
  assert.equal(approval.approval.claimedApprovedBy, 'human-admin');
  assert.equal(approval.authoritative, false);
  const stop = await sdk.submit({
    commandId: 'cmd-model-stop-1', kind: 'stop', target: { taskId: 'T-1', attempt: 1 },
    payload: { reason: 'self-approved' }, approvalId: 'apr-model-1',
  });
  assert.equal(stop.ok, false);
  assert.equal(stop.receipt.state, 'rejected');
  assert.equal(stop.receipt.reason, 'approval-authority-required');
  assert.equal(state.executed, 0, 'non-authoritative provider must not receive stop');
  const takeoverApproval = await sdk.recordApproval({
    approvalId: 'apr-model-2', action: 'takeover', target: { taskId: 'T-1', attempt: 1 }, approvedBy: 'human-admin',
  });
  assert.equal(takeoverApproval.approval.status, 'requested');
  const takeover = await sdk.submit({
    commandId: 'cmd-model-takeover-1', kind: 'takeover', target: { taskId: 'T-1', attempt: 1 },
    payload: { reason: 'self-approved' }, approvalId: 'apr-model-2',
  });
  assert.equal(takeover.receipt.reason, 'approval-authority-required');
  assert.equal(state.executed, 0);
});

test('P1-02 tampered local approved file is not authorization; remote authority rejection is final', async (t) => {
  const store = tmpDir(t, 'ds-p102-tamper-');
  fs.mkdirSync(path.join(store, 'approvals'), { recursive: true });
  const approvedLocal = {
    schema: 1, approvalId: 'apr-tampered', action: 'stop', taskId: 'T-1', attempt: 1,
    approvedBy: 'human-admin', status: 'approved', requestedBy: CONTROLLER, createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(store, 'approvals', 'apr-tampered.json'), JSON.stringify(approvedLocal));

  const localOnly = makeStopProvider({ approvalAuthority: false });
  const sdkLocal = createControllerSdk({ provider: localOnly.provider, identity: CONTROLLER, storeDir: store });
  const rejected = await sdkLocal.submit({
    commandId: 'cmd-tamper-local-1', kind: 'stop', target: { taskId: 'T-1', attempt: 1 },
    payload: { reason: 'local approved only' }, approvalId: 'apr-tampered',
  });
  assert.equal(rejected.receipt.reason, 'approval-authority-required');
  assert.equal(localOnly.state.executed, 0);

  const remoteNo = makeStopProvider({ approvalAuthority: true, executeOutcome: { state: 'rejected', reason: 'approval-invalid' } });
  const sdkRemote = createControllerSdk({ provider: remoteNo.provider, identity: CONTROLLER, storeDir: store });
  const remoteRejected = await sdkRemote.submit({
    commandId: 'cmd-tamper-remote-1', kind: 'stop', target: { taskId: 'T-1', attempt: 1 },
    payload: { reason: 'remote unapproved' }, approvalId: 'apr-tampered',
  });
  assert.equal(remoteRejected.ok, false);
  assert.equal(remoteRejected.receipt.state, 'rejected');
  assert.equal(remoteRejected.receipt.reason, 'approval-invalid');
  assert.equal(remoteNo.state.executed, 1, 'request reached remote authority for its own independent decision');
});

test('P1-02 local request mismatch, expiry, revocation and reuse are rejected before execute', async (t) => {
  const store = tmpDir(t, 'ds-p102-checks-');
  const { provider, state } = makeStopProvider({ approvalAuthority: true });
  const sdk = createControllerSdk({ provider, identity: CONTROLLER, storeDir: store });
  await sdk.recordApproval({ approvalId: 'apr-stop-1', action: 'stop', target: { taskId: 'T-1', attempt: 1 } });
  const wrongTask = await sdk.submit({
    commandId: 'cmd-wrong-task-1', kind: 'stop', target: { taskId: 'T-2', attempt: 1 },
    payload: { reason: 'wrong task' }, approvalId: 'apr-stop-1',
  });
  assert.equal(wrongTask.receipt.reason, 'approval-invalid');
  const wrongAttempt = await sdk.submit({
    commandId: 'cmd-wrong-attempt-1', kind: 'stop', target: { taskId: 'T-1', attempt: 2 },
    payload: { reason: 'old attempt' }, approvalId: 'apr-stop-1',
  });
  assert.equal(wrongAttempt.receipt.reason, 'approval-invalid');
  const wrongAction = await sdk.submit({
    commandId: 'cmd-wrong-action-1', kind: 'takeover', target: { taskId: 'T-1', attempt: 1 },
    payload: { reason: 'wrong action' }, approvalId: 'apr-stop-1',
  });
  assert.equal(wrongAction.receipt.reason, 'approval-invalid');
  assert.equal(state.executed, 0);

  const approvalsDir = path.join(store, 'approvals');
  fs.mkdirSync(approvalsDir, { recursive: true });
  fs.writeFileSync(path.join(approvalsDir, 'apr-expired.json'), JSON.stringify({
    schema: 1, approvalId: 'apr-expired', action: 'stop', taskId: 'T-1', attempt: 1,
    status: 'requested', requestedBy: CONTROLLER, expiresAt: '2020-01-01T00:00:00.000Z', createdAt: '2020-01-01T00:00:00.000Z',
  }));
  fs.writeFileSync(path.join(approvalsDir, 'apr-revoked.json'), JSON.stringify({
    schema: 1, approvalId: 'apr-revoked', action: 'stop', taskId: 'T-1', attempt: 1,
    status: 'requested', requestedBy: CONTROLLER, revoked: true, createdAt: '2020-01-01T00:00:00.000Z',
  }));
  fs.writeFileSync(path.join(approvalsDir, 'apr-consumed.json'), JSON.stringify({
    schema: 1, approvalId: 'apr-consumed', action: 'stop', taskId: 'T-1', attempt: 1,
    status: 'requested', requestedBy: CONTROLLER, consumedBy: 'cmd-other', createdAt: '2020-01-01T00:00:00.000Z',
  }));
  for (const [approvalId, reason] of [['apr-expired', 'approval-expired'], ['apr-revoked', 'approval-revoked'], ['apr-consumed', 'approval-consumed']]) {
    const res = await sdk.submit({
      commandId: 'cmd-' + approvalId, kind: 'stop', target: { taskId: 'T-1', attempt: 1 },
      payload: { reason: approvalId }, approvalId,
    });
    assert.equal(res.receipt.reason, reason, approvalId);
  }
  assert.equal(state.executed, 0);
});

test('P1-02 Worker/Advisor cannot impersonate Controller or approver; MCP approval is request-only', async (t) => {
  const repo = tmpDir(t, 'ds-p102-mcp-');
  assert.equal(spawnGit(['init', '-q'], { cwd: repo }).status, 0);
  const store = tmpDir(t, 'ds-p102-store-');
  for (const role of ['Worker', 'Advisor']) {
    const { provider, state } = makeStopProvider({ approvalAuthority: true });
    const sdk = createControllerSdk({ provider, identity: { role, clientId: 'x', hostId: 'h' }, storeDir: store });
    const rec = await sdk.recordApproval({ approvalId: 'apr-role-' + role, action: 'stop', target: { taskId: 'T-1', attempt: 1 }, approvedBy: 'human-admin' });
    assert.equal(rec.ok, false);
    assert.equal(rec.reason, 'role-not-controller');
    const sub = await sdk.submit({
      commandId: 'cmd-role-' + role, kind: 'stop', target: { taskId: 'T-1', attempt: 1 },
      payload: { reason: 'impersonate' }, approvalId: 'apr-role-' + role,
    });
    assert.equal(sub.ok, false);
    assert.equal(sub.receipt.reason, 'role-not-controller');
    assert.equal(state.executed, 0);
  }
  const router = createControllerMcpRouter({ repoRoot: repo });
  const listed = await router({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(listed.result.tools.some((tool) => tool.name === 'controller_approval'));
  const recorded = await router({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'controller_approval', arguments: { approvalId: 'apr-mcp-model', action: 'stop', taskId: 'T-1', attempt: 1, approvedBy: 'human-admin' } },
  });
  const approvalPayload = JSON.parse(recorded.result.content[0].text);
  assert.equal(approvalPayload.ok, true);
  assert.equal(approvalPayload.approval.status, 'requested');
  assert.equal(approvalPayload.approval.approvedBy, null);
  assert.equal(approvalPayload.authoritative, false);
  const workerRouter = createControllerMcpRouter({ repoRoot: repo, identity: { role: 'Worker', clientId: 'worker-mcp', hostId: 'h' } });
  const denied = await workerRouter({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'controller_approval', arguments: { approvalId: 'apr-mcp-worker', action: 'stop', taskId: 'T-1', attempt: 1, approvedBy: 'human-admin' } },
  });
  const deniedPayload = JSON.parse(denied.result.content[0].text);
  assert.equal(deniedPayload.ok, false);
  assert.equal(deniedPayload.reason, 'role-not-controller');
});
