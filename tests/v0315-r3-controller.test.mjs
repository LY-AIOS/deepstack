import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';
import {
  COMMAND_KINDS,
  createControllerSdk,
  createExternalControllerProvider,
  createLocalControllerProvider,
  listLocalTasksAsync,
  resolveDeepstackStateDirAsync,
} from '../lib/controller-sdk.mjs';
import {
  WORKBENCH_TABS,
  normalizeWorkbenchView,
  renderWorkbenchTerminal,
} from '../lib/workbench-view.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTROLLER = { role: 'Controller', clientId: 'ctrl-1', hostId: 'test-host' };
const WORKER = { role: 'Worker', clientId: 'worker-1', hostId: 'test-host', grants: ['*'] };

function makeRepo(prefix = 'ds-r3v15-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(spawnGit(['init', '-q'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'test@example.invalid'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'tester'], { cwd: dir }).status, 0);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  assert.equal(spawnGit(['add', '.'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir }).status, 0);
  return dir;
}

function addEnvelope(repo, taskId, { attempt = 1, status = 'terminal', candidateHead = null, candidateTree = null } = {}) {
  const dsDir = path.join(repo, '.git', 'deepstack');
  const taskDir = path.join(dsDir, 'envelopes', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId, title: `Task ${taskId}`, package: { id: 'pkg-1' } }), 'utf8');
  fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ attempt: 1, class: 'dispatched', baselineHeadSha: 'a'.repeat(40) }), 'utf8');
  if (attempt > 1) {
    fs.writeFileSync(path.join(taskDir, `${attempt}.dispatched.json`), JSON.stringify({ attempt, class: 'dispatched' }), 'utf8');
  }
  if (status === 'terminal') {
    fs.writeFileSync(path.join(taskDir, `${attempt}.terminal.json`), JSON.stringify({
      attempt, class: 'terminal',
      ...(candidateHead ? { candidateHeadSha: candidateHead } : {}),
      ...(candidateTree ? { candidateTreeSha: candidateTree } : {}),
    }), 'utf8');
  }
  return { dsDir, taskDir };
}

function makeTransport(overrides = {}) {
  const state = {
    executed: [],
    reconciled: [],
    inspected: [],
    capabilities: Object.fromEntries(COMMAND_KINDS.map((k) => [k, true])),
    status: { status: 'CONNECTED', source: 'test-control', lastSyncAt: '2026-12-16T00:00:00.000Z', connectionRef: 'lab-dev' },
    inspect: { exists: true, attempt: 2 },
    executeOutcome: { state: 'accepted', reason: 'accepted-by-provider' },
    reconcileOutcome: { state: 'unknown', reason: 'still-unknown' },
    remoteData: null,
  };
  const transport = {
    enforcesApprovalAuthority: true,
    approvalAuthority: true,
    async capabilities() { return state.capabilities; },
    async status() { return state.status; },
    async inspectTarget(target) { state.inspected.push(target); return state.inspect; },
    async execute(command) {
      state.executed.push(command);
      const outcome = typeof state.executeOutcome === 'function' ? state.executeOutcome(command) : state.executeOutcome;
      if (outcome && outcome.throwCode) {
        const error = new Error(outcome.throwCode);
        error.code = outcome.throwCode;
        throw error;
      }
      return outcome;
    },
    async reconcile(commandId, command) {
      state.reconciled.push({ commandId, command });
      const outcome = typeof state.reconcileOutcome === 'function' ? state.reconcileOutcome(commandId) : state.reconcileOutcome;
      if (outcome && outcome.throwCode) {
        const error = new Error(outcome.throwCode);
        error.code = outcome.throwCode;
        throw error;
      }
      return outcome;
    },
    async remoteData() { return state.remoteData; },
    state,
    ...overrides,
  };
  return transport;
}

function makeSdk(storeDir, { transport, identity = CONTROLLER, now, provider } = {}) {
  const resolvedProvider = provider || createExternalControllerProvider({ providerId: 'test-ops', transport: transport || makeTransport() });
  return createControllerSdk({
    provider: resolvedProvider,
    identity,
    storeDir,
    ...(now ? { now } : {}),
  });
}

test('R3 Controller SDK: role gate, validation and no Worker grant inheritance', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-sdk-role-'));
  try {
    const transport = makeTransport();
    const workerSdk = makeSdk(tmp, { transport, identity: WORKER });
    const denied = await workerSdk.submit({
      commandId: 'cmd-role-1', kind: 'propose',
      target: { taskId: 'T-1', attempt: null }, payload: { goal: 'g', scope: 's', acceptance: 'a' },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.receipt.state, 'rejected');
    assert.equal(denied.receipt.reason, 'role-not-controller');
    assert.equal(transport.state.executed.length, 0);
    assert.equal(fs.existsSync(path.join(tmp, 'commands')), false, 'role-denied command must not be persisted');

    const sdk = makeSdk(tmp, { transport });
    const bad = [
      [{ commandId: '../evil', kind: 'propose', target: { taskId: 'T-1' }, payload: { goal: 'g' } }, 'invalid-command-id'],
      [{ commandId: 'cmd-bad-1', kind: 'shell', target: { taskId: 'T-1' }, payload: {} }, 'invalid-command-kind'],
      [{ commandId: 'cmd-bad-2', kind: 'propose', target: { taskId: 'T-1', shell: 'rm -rf /' }, payload: { goal: 'g' } }, 'target-not-allowed'],
      [{ commandId: 'cmd-bad-3', kind: 'propose', target: { taskId: 'T-1' }, payload: { goal: 'g', grant: 'admin' } }, 'payload-not-allowed'],
      [{ commandId: 'cmd-bad-4', kind: 'propose', target: { taskId: 'T-1' }, payload: { goal: '' } }, 'empty-goal'],
      [{ commandId: 'cmd-bad-5', kind: 'message', target: { taskId: 'T-1' }, payload: { instruction: 'x' } }, 'attempt-required'],
    ];
    for (const [input, reason] of bad) {
      const res = await sdk.submit(input);
      assert.equal(res.ok, false, reason);
      assert.equal(res.receipt.state, 'rejected', reason);
      assert.equal(res.receipt.reason, reason, reason);
    }
    assert.equal(transport.state.executed.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R3 Controller SDK local provider: proposal/message receipts, idempotency, stale attempt, unsupported decline', async () => {
  const repo = makeRepo('ds-sdk-local-');
  try {
    addEnvelope(repo, 'task-local', { attempt: 2, status: 'dispatched' });
    const dsDir = await resolveDeepstackStateDirAsync(repo);
    const provider = createLocalControllerProvider({ repoRoot: repo, dsDir });
    const sdk = createControllerSdk({ provider, identity: CONTROLLER, storeDir: path.join(dsDir, 'controller') });
    const caps = await sdk.capabilities();
    assert.equal(caps.propose.supported, true);
    assert.equal(caps.message.supported, true);
    assert.equal(caps.pause.supported, false);
    assert.equal(caps.stop.supported, false);
    assert.equal(caps.takeover.supported, false);

    const propose = {
      commandId: 'proposal-1', kind: 'propose',
      target: { taskId: 'T-local-1', projectId: 'proj-a', attempt: null },
      payload: { goal: 'Fix media API', scope: 'only authorized module', acceptance: 'counterexample + tests' },
    };
    const first = await sdk.submit(propose);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.receipt.state, 'accepted');
    assert.equal(first.receipt.reason, 'proposal-recorded-not-dispatched');
    assert.equal(first.replayed, false);
    const proposalFile = path.join(dsDir, 'controller', 'proposals', 'proposal-1.json');
    const proposal = JSON.parse(fs.readFileSync(proposalFile, 'utf8'));
    assert.equal(proposal.status, 'PROPOSED_NOT_DISPATCHED');
    assert.equal(proposal.requestedBy.role, 'Controller');
    assert.match(proposal.note, /not a dispatch/i);

    const replay = await sdk.submit(propose);
    assert.equal(replay.replayed, true);
    assert.equal(replay.receipt.state, 'accepted');
    assert.equal(replay.receipt.commandId, 'proposal-1');

    const conflict = await sdk.submit({ ...propose, payload: { ...propose.payload, goal: 'Different goal' } });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.receipt.state, 'rejected');
    assert.equal(conflict.receipt.reason, 'idempotency-conflict');
    assert.equal(JSON.parse(fs.readFileSync(proposalFile, 'utf8')).goal, 'Fix media API');

    const stale = await sdk.submit({
      commandId: 'msg-stale', kind: 'message', target: { taskId: 'task-local', attempt: 1 },
      payload: { instruction: 'old attempt' },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.receipt.reason, 'stale-attempt');
    assert.equal(stale.receipt.detail.currentAttempt, 2);

    const msg = await sdk.submit({
      commandId: 'msg-1', kind: 'message', target: { taskId: 'task-local', attempt: 2 },
      payload: { instruction: 'reproduce first, then fix' },
    });
    assert.equal(msg.ok, true, JSON.stringify(msg));
    assert.equal(msg.receipt.state, 'accepted');
    assert.equal(msg.receipt.reason, 'message-recorded-local-not-delivered');

    const pause = await sdk.submit({
      commandId: 'pause-1', kind: 'pause', target: { taskId: 'task-local', attempt: 2 }, payload: {},
    });
    assert.equal(pause.ok, false);
    assert.equal(pause.receipt.state, 'unsupported');
    assert.equal(pause.receipt.reason, 'local-provider-cannot-pause-execution');
    const stop = await sdk.submit({
      commandId: 'stop-1', kind: 'stop', target: { taskId: 'task-local', attempt: 2 }, payload: {},
    });
    assert.equal(stop.receipt.state, 'unsupported');

    const page = await sdk.listReceipts({ limit: 2 });
    assert.equal(page.items.length, 2);
    assert.equal(page.total >= 4, true);
    assert.ok(page.nextCursor);
    const page2 = await sdk.listReceipts({ limit: 100, cursor: page.nextCursor });
    assert.equal(page2.items.length >= 2, true);
    assert.equal(page2.nextCursor, null);
    const events = await sdk.listEvents({ limit: 100 });
    assert.ok(events.items.some((e) => e.commandId === 'pause-1' && e.state === 'unsupported'));
    assert.ok(events.items.some((e) => e.commandId === 'proposal-1' && e.state === 'accepted'));

    // reconcile on a non-unknown receipt is a no-op.
    const reconcile = await sdk.reconcile('proposal-1');
    assert.equal(reconcile.ok, true);
    assert.equal(reconcile.reconciled, false);
    assert.equal(reconcile.reason, 'not-unknown');

    const providerSnap = await sdk.snapshot();
    assert.equal(providerSnap.provider.kind, 'local');
    assert.equal(providerSnap.provider.status, 'CONNECTED');
    assert.equal(providerSnap.identity.role, 'Controller');
    const tasks = await listLocalTasksAsync({ repoRoot: repo, dsDir });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].taskId, 'task-local');
    assert.equal(tasks[0].attempt, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 Controller SDK external provider: timeout=>unknown, idempotent replay, reconcile, stale attempt, approval and fencing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-sdk-ext-'));
  try {
    const transport = makeTransport();
    transport.state.inspect = { exists: true, attempt: 3 };
    let tick = 0;
    const sdk = makeSdk(tmp, {
      transport,
      now: () => `2026-12-16T00:00:0${Math.min(9, tick++)}.000Z`,
    });
    const caps = await sdk.capabilities();
    assert.equal(caps.propose.supported, true);
    assert.equal(caps.takeover.supported, true);

    // Stale attempt is rejected before any execute call.
    const stale = await sdk.submit({
      commandId: 'ext-stale', kind: 'message', target: { taskId: 'T-1', attempt: 2 },
      payload: { instruction: 'old' },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.receipt.reason, 'stale-attempt');
    assert.equal(transport.state.executed.length, 0);

    // expected.revision is validated and a stale revision is rejected before execute.
    transport.state.inspect = { exists: true, attempt: 3, revision: 'rev-3' };
    const badRevisionShape = await sdk.submit({
      commandId: 'ext-bad-rev-shape', kind: 'message', target: { taskId: 'T-1', attempt: 3 },
      payload: { instruction: 'bad shape' }, expected: { attempt: 3, revision: { bad: true } },
    });
    assert.equal(badRevisionShape.ok, false);
    assert.equal(badRevisionShape.receipt.reason, 'invalid-expected-revision');
    const staleRevision = await sdk.submit({
      commandId: 'ext-stale-rev', kind: 'message', target: { taskId: 'T-1', attempt: 3 },
      payload: { instruction: 'old rev' }, expected: { attempt: 3, revision: 'rev-2' },
    });
    assert.equal(staleRevision.ok, false);
    assert.equal(staleRevision.receipt.reason, 'stale-revision');
    assert.equal(staleRevision.receipt.detail.currentRevision, 'rev-3');
    const proposeWithRevision = await sdk.submit({
      commandId: 'ext-prop-rev', kind: 'propose', target: { taskId: 'T-1', attempt: null },
      payload: { goal: 'proposal with revision' }, expected: { attempt: null, revision: 'rev-1' },
    });
    assert.equal(proposeWithRevision.ok, false);
    assert.equal(proposeWithRevision.receipt.reason, 'expected-revision-not-applicable');
    assert.equal(transport.state.executed.length, 0);
    transport.state.inspect = { exists: true, attempt: 3 };
    const missingRevision = await sdk.submit({
      commandId: 'ext-missing-rev', kind: 'message', target: { taskId: 'T-1', attempt: 3 },
      payload: { instruction: 'no rev' }, expected: { attempt: 3, revision: 'rev-3' },
    });
    assert.equal(missingRevision.ok, false);
    assert.equal(missingRevision.receipt.reason, 'stale-revision');
    assert.equal(missingRevision.receipt.detail.currentRevision, null);
    assert.equal(transport.state.executed.length, 0);

    // Timeout during execute => UNKNOWN, not failure; replay never re-executes.
    transport.state.executeOutcome = { throwCode: 'ETIMEDOUT' };
    const timeout = await sdk.submit({
      commandId: 'ext-timeout', kind: 'message', target: { taskId: 'T-1', attempt: 3 },
      payload: { instruction: 'apply change' },
    });
    assert.equal(timeout.ok, true);
    assert.equal(timeout.receipt.state, 'unknown');
    assert.equal(timeout.receipt.reason, 'timeout');
    assert.equal(timeout.receipt.stages.submitted, true);
    assert.equal(timeout.receipt.stages.effected, false);
    assert.equal(transport.state.executed.length, 1);
    const replay = await sdk.submit({
      commandId: 'ext-timeout', kind: 'message', target: { taskId: 'T-1', attempt: 3 },
      payload: { instruction: 'apply change' },
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.receipt.state, 'unknown');
    assert.equal(transport.state.executed.length, 1, 'unknown receipt must not auto-retry');

    // Reconcile with same command id; still unknown does not execute again.
    const pending = await sdk.reconcile('ext-timeout');
    assert.equal(pending.receipt.state, 'unknown');
    assert.equal(pending.reconciled, false);
    assert.equal(pending.receipt.reconcileAttempts, 1);
    transport.state.reconcileOutcome = { state: 'effected', reason: 'confirmed-applied', detail: { token: 'secret-value', ok: true } };
    const done = await sdk.reconcile('ext-timeout');
    assert.equal(done.ok, true);
    assert.equal(done.reconciled, true);
    assert.equal(done.receipt.state, 'effected');
    assert.equal(done.receipt.stages.effected, true);
    assert.equal(done.receipt.detail.token, '[redacted]');
    assert.equal(transport.state.executed.length, 1);
    const again = await sdk.reconcile('ext-timeout');
    assert.equal(again.reconciled, false);
    assert.equal(transport.state.reconciled.length, 2);

    // stop requires approval and verified termination.
    transport.state.executeOutcome = { state: 'effected', terminated: false, writerFenced: false };
    const stopNoApproval = await sdk.submit({
      commandId: 'ext-stop-0', kind: 'stop', target: { taskId: 'T-1', attempt: 3 }, payload: {},
    });
    assert.equal(stopNoApproval.ok, false);
    assert.equal(stopNoApproval.receipt.reason, 'approval-required');
    assert.equal(transport.state.executed.length, 1);

    const approval = await sdk.recordApproval({
      approvalId: 'apr-stop-1', action: 'stop', target: { taskId: 'T-1', attempt: 3 }, approvedBy: 'tester',
    });
    assert.equal(approval.ok, true);
    const stopUnverified = await sdk.submit({
      commandId: 'ext-stop-1', kind: 'stop', target: { taskId: 'T-1', attempt: 3 }, payload: {}, approvalId: 'apr-stop-1',
    });
    assert.equal(stopUnverified.ok, true);
    assert.equal(stopUnverified.receipt.state, 'unknown');
    assert.equal(stopUnverified.receipt.reason, 'effect-unverified');
    assert.equal(stopUnverified.receipt.detail.terminated, false);
    assert.equal(transport.state.executed.length, 2);

    transport.state.reconcileOutcome = { state: 'effected', terminated: true, writerFenced: true };
    const stopVerified = await sdk.reconcile('ext-stop-1');
    assert.equal(stopVerified.receipt.state, 'effected');
    assert.equal(stopVerified.receipt.stages.effected, true);

    // takeover additionally requires writer fencing/revocation.
    const takeoverApproval = await sdk.recordApproval({
      approvalId: 'apr-takeover-1', action: 'takeover', target: { taskId: 'T-1', attempt: 3 }, approvedBy: 'tester',
    });
    assert.equal(takeoverApproval.ok, true);
    transport.state.executeOutcome = { state: 'effected', terminated: true, writerFenced: false };
    const takeover = await sdk.submit({
      commandId: 'ext-takeover-1', kind: 'takeover', target: { taskId: 'T-1', attempt: 3 }, payload: {}, approvalId: 'apr-takeover-1',
    });
    assert.equal(takeover.receipt.state, 'unknown');
    assert.equal(takeover.receipt.reason, 'effect-unverified');
    assert.deepEqual(takeover.receipt.detail.required, ['terminated', 'writerFenced']);
    transport.state.reconcileOutcome = { state: 'effected', terminated: true, writerFenced: true };
    const takeoverVerified = await sdk.reconcile('ext-takeover-1');
    assert.equal(takeoverVerified.receipt.state, 'effected');

    // Approval bound to another scope/action is invalid.
    const wrongApproval = await sdk.submit({
      commandId: 'ext-stop-2', kind: 'stop', target: { taskId: 'T-1', attempt: 3 }, payload: {}, approvalId: 'apr-takeover-1',
    });
    assert.equal(wrongApproval.ok, false);
    assert.equal(wrongApproval.receipt.reason, 'approval-invalid');

    const snap = await sdk.snapshot();
    assert.equal(snap.provider.status, 'CONNECTED');
    assert.ok(snap.approvals.length >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R3 Controller CLI: machine-readable status/propose/replay/receipts/unsupported/role gate', async () => {
  const repo = makeRepo('ds-cli-ctrl-');
  try {
    const cli = path.join(ROOT, 'scripts', 'deepstack.mjs');
    const run = (args, env = process.env) => spawnSync(process.execPath, [cli, ...args], {
      cwd: ROOT, encoding: 'utf8', env: { ...cleanGitEnv(env), ...env }, shell: false, timeout: 30000,
    });
    const status = run(['controller', 'status', '--repo', repo, '--json']);
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.provider.kind, 'local');
    assert.equal(statusJson.provider.status, 'CONNECTED');

    const proposeArgs = ['controller', 'propose', '--repo', repo, '--json', '--command-id', 'cli-prop-1',
      '--task', 'T-cli-1', '--goal', 'Fix CLI path', '--scope', 'cli only', '--acceptance', 'tests'];
    const first = run(proposeArgs);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const firstJson = JSON.parse(first.stdout);
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.receipt.state, 'accepted');
    assert.equal(firstJson.replayed, false);

    const replay = run(proposeArgs);
    assert.equal(replay.status, 0);
    const replayJson = JSON.parse(replay.stdout);
    assert.equal(replayJson.replayed, true);
    assert.equal(replayJson.receipt.commandId, 'cli-prop-1');

    const receipts = run(['controller', 'receipts', '--repo', repo, '--json']);
    assert.equal(receipts.status, 0);
    assert.ok(JSON.parse(receipts.stdout).items.some((r) => r.commandId === 'cli-prop-1'));

    const pause = run(['controller', 'pause', '--repo', repo, '--json', '--command-id', 'cli-pause-1',
      '--task', 'T-cli-1', '--attempt', '1']);
    assert.equal(pause.status, 1);
    const pauseJson = JSON.parse(pause.stdout);
    assert.equal(pauseJson.receipt.state, 'unsupported');
    assert.equal(pauseJson.receipt.reason, 'local-provider-cannot-pause-execution');

    const denied = run(['controller', 'propose', '--repo', repo, '--json', '--role', 'Worker',
      '--command-id', 'cli-worker-1', '--task', 'T-w', '--goal', 'x', '--scope', 's', '--acceptance', 'a']);
    assert.equal(denied.status, 1);
    assert.equal(JSON.parse(denied.stdout).receipt.reason, 'role-not-controller');

    const tasks = run(['controller', 'tasks', '--repo', repo, '--json']);
    assert.equal(tasks.status, 0);
    assert.deepEqual(JSON.parse(tasks.stdout).tasks, []);
    const bad = run(['controller', 'reconcile', '--repo', repo, '--json', '--command-id', 'no-such']);
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).reason, 'unknown-command');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function runMcpServer(env, messages, expectedLines) {
  const server = path.join(ROOT, 'adapters', 'controller-mcp', 'mcp-stdio-server.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [server], {
      cwd: ROOT, env: { ...cleanGitEnv(env), ...env }, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(new Error(`mcp timeout; out=${out} err=${err}`));
    }, 15000);
    const tryFinish = () => {
      const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length >= expectedLines && !finished) {
        finished = true;
        clearTimeout(timer);
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        try { resolve(lines.map((line) => JSON.parse(line))); } catch (error) { reject(error); }
      }
    };
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); tryFinish(); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('error', (error) => { if (!finished) { finished = true; clearTimeout(timer); reject(error); } });
    child.on('close', () => { if (!finished) { finished = true; clearTimeout(timer); try { resolve(out.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => JSON.parse(line))); } catch (error) { reject(new Error(`mcp closed early: ${error.message} out=${out} err=${err}`)); } } });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

test('R3 Controller MCP stdio: tool list, real JSON-RPC propose/receipts, role denial', async () => {
  const repo = makeRepo('ds-mcp-ctrl-');
  try {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'controller_propose', arguments: {
        commandId: 'mcp-prop-1', target: { taskId: 'T-mcp-1', projectId: 'p1', attempt: null },
        payload: { goal: 'MCP goal', scope: 'mcp scope', acceptance: 'mcp acceptance' },
      } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'controller_status', arguments: {} } },
    ];
    const replies = await runMcpServer({ DEEPSTACK_CONTROLLER_REPO: repo, DEEPSTACK_CONTROLLER_ROLE: 'Controller' }, messages, 4);
    assert.equal(replies.length, 4);
    assert.equal(replies[0].result.serverInfo.name, 'deepstack-controller');
    const tools = replies[1].result.tools.map((t) => t.name);
    for (const name of ['controller_status', 'controller_propose', 'controller_stop', 'controller_reconcile', 'controller_receipts']) {
      assert.ok(tools.includes(name), name);
    }
    const propose = JSON.parse(replies[2].result.content[0].text);
    assert.equal(propose.ok, true);
    assert.equal(propose.receipt.state, 'accepted');
    assert.equal(propose.receipt.reason, 'proposal-recorded-not-dispatched');
    const status = JSON.parse(replies[3].result.content[0].text);
    assert.equal(status.provider.kind, 'local');
    assert.ok(status.receipts.some((r) => r.commandId === 'mcp-prop-1'));

    const denied = await runMcpServer({ DEEPSTACK_CONTROLLER_REPO: repo, DEEPSTACK_CONTROLLER_ROLE: 'Worker' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'controller_message', arguments: {
        commandId: 'mcp-msg-denied', target: { taskId: 'T-mcp-1', attempt: 1 }, payload: { instruction: 'x' },
      } } },
    ], 1);
    assert.equal(denied[0].result.isError, true);
    const deniedBody = JSON.parse(denied[0].result.content[0].text);
    assert.equal(deniedBody.receipt.reason, 'role-not-controller');

    // A non-git directory without state must be rejected without writing any stray directory.
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mcp-nogit-'));
    try {
      const noState = await runMcpServer({ DEEPSTACK_CONTROLLER_REPO: nonGit, DEEPSTACK_CONTROLLER_ROLE: 'Controller' }, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'controller_propose', arguments: {
          commandId: 'mcp-nogit-1', target: { taskId: 'T-nogit', attempt: null }, payload: { goal: 'g', scope: '', acceptance: '' },
        } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'controller_status', arguments: {} } },
      ], 2);
      const proposeNoState = JSON.parse(noState[0].result.content[0].text);
      assert.equal(proposeNoState.ok, false);
      assert.equal(proposeNoState.reason, 'repository-state-dir-unavailable');
      const statusNoState = JSON.parse(noState[1].result.content[0].text);
      assert.equal(statusNoState.stateAvailable, false);
      assert.deepEqual(fs.readdirSync(nonGit), [], 'rejected MCP call must not create stray files');
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 Workbench shared projection: deterministic local/terminal semantics, mismatch, stale and connector visibility', () => {
  const treeA = 'e4f5a6b'.padEnd(40, '1');
  const treeB = '000ffff'.padEnd(40, '2');
  const base = {
    now: '2026-12-16T00:00:00.000Z',
    version: '0.3.15',
    locale: 'zh',
    host: 'pi-web',
    repoRoot: '/repo',
    sessionId: 'sess-1',
    mode: 'observe',
    modelReference: 'host:model',
    lease: { status: 'LOCKED', held: true, owner: 'agent-1' },
    envelope: { taskId: 'task-1', status: 'terminal', attempt: 1, candidateHead: 'a1b2c3d'.padEnd(40, '0'), candidateTree: treeA, taskSessionBound: true },
    verification: {
      ci: 'UNKNOWN', ciRawStatus: 'PASS', ciBinding: 'stale-tree',
      review: 'UNKNOWN', reviewRawStatus: 'PASS', reviewBinding: 'stale-tree',
      formalAcceptance: 'NOT_QUALIFIED',
      ciRecord: { rawStatus: 'PASS', status: 'UNKNOWN', binding: 'stale-tree', candidateTree: treeB, commitSha: 'a1b2c3d'.padEnd(40, '0'), runId: 12 },
      reviewRecord: { status: 'UNKNOWN', rawStatus: 'PASS', binding: 'stale-tree', candidateTree: treeB, reviewerClientId: 'rev-1', reviewerHostId: 'minimax-code', evidenceGrade: 'experimental-isolated-lab' },
    },
    recovery: { stateReadable: true, executionReconciled: 'ACTIVE', storageSettled: true, problemCodes: [], next: [] },
    performance: { toolCalls: 18 },
    advisor: {
      mode: 'bounded-auto', owner: 'native', model: 'host:advisor', intervalSteps: 10, finalReview: true,
      steps: 7, callsUsed: 2, callsKnown: true, maxCalls: 3, pending: { active: false }, lastOutcome: { status: 'NO_CONCERNS' }, history: [],
    },
    settings: {
      connectors: { github: false, ops: false },
      model: { reference: 'host:model', known: true },
      configSources: [{ layer: 'project', path: '/repo/deepstack.config.json', present: true }],
      profile: '/repo', configState: 'VALID', build: { version: '0.3.15', manifestSha256: 'abc123' },
    },
    insights: { tokens: { mainInput: 24800, mainOutput: 3200, totalCost: null, cacheHitRate: null }, runtimeSeconds: 272, checkpoint: 'SETTLED', usageSource: 'host-usage' },
    tasks: {
      session: [{ taskId: 'task-1', status: 'terminal', attempt: 1, bound: true }],
      local: [{ taskId: 'task-0', status: 'dispatched', attempt: 2, bound: false }],
      issues: [{ taskId: 'issue-1', status: 'dispatched', attempt: 1 }],
      ops: [{ taskId: 'ops-1', status: 'dispatched', attempt: 1 }],
    },
    controller: { configured: false, provider: { id: 'none', kind: 'none', status: 'DISCONNECTED' }, identity: null, capabilities: null, receipts: [] },
  };

  const view1 = normalizeWorkbenchView(base);
  const view2 = normalizeWorkbenchView(JSON.parse(JSON.stringify(base)));
  assert.deepEqual(view1, view2, 'same fixture must normalize deterministically');
  assert.deepEqual(view1.tabs, WORKBENCH_TABS);
  assert.deepEqual(WORKBENCH_TABS, ['overview', 'tasks', 'collaboration', 'quality', 'insights']);
  assert.equal(view1.semantic.ciRaw, 'PASS');
  assert.equal(view1.semantic.ciEffective, 'UNKNOWN');
  assert.equal(view1.semantic.evidenceMismatch, true);
  assert.equal(view1.local.quality.mismatch.detected, true);
  assert.equal(view1.local.quality.mismatch.currentTree, treeA);
  assert.equal(view1.local.quality.mismatch.evidenceTree, treeB);
  assert.equal(view1.semantic.formalAcceptance, 'NOT_QUALIFIED');
  assert.deepEqual(view1.local.tasks.sources.filter((s) => s.visible).map((s) => s.id), ['session', 'local']);
  assert.equal(view1.local.tasks.items.issues.length, 0);
  assert.equal(view1.local.tasks.items.ops.length, 0);
  assert.equal(view1.local.insights.metrics.mainInput, 24800);
  assert.equal(view1.local.insights.metrics.totalCost, null, 'missing metric stays null');
  assert.equal(view1.local.insights.metrics.cacheHitRate, null);
  assert.equal(view1.identity.role, 'Local developer');
  assert.equal(view1.identity.controllerRole, null);

  const withConnectors = normalizeWorkbenchView({ ...base, settings: { ...base.settings, connectors: { github: true, ops: true } } });
  assert.deepEqual(withConnectors.local.tasks.sources.filter((s) => s.visible).map((s) => s.id), ['session', 'local', 'issues', 'ops']);
  assert.equal(withConnectors.local.tasks.items.issues.length, 1);
  assert.equal(withConnectors.local.tasks.items.ops.length, 1);

  const advisorWaiting = normalizeWorkbenchView({
    ...base,
    advisor: { ...base.advisor, pending: { active: true, trigger: 'every-n-steps', waitedSeconds: 8, since: '2026-12-16T00:00:00.000Z', requestId: 'adv-1' } },
  });
  assert.equal(advisorWaiting.states.advisorWaiting, true);
  assert.equal(advisorWaiting.local.collaboration.advisor.pending.waitedSeconds, 8);

  // Terminal renderer reflects the same normalized semantics.
  const terminal = renderWorkbenchTerminal(view1, { locale: 'zh' });
  assert.match(terminal, /task-1/);
  assert.match(terminal, /CI: UNKNOWN/);
  assert.match(terminal, /Evidence mismatch: YES/);
  assert.match(terminal, /NOT_QUALIFIED/);
  assert.match(terminal, /24800/);
  assert.match(terminal, /cost=—/);

  // Disconnected remote view: cached states never shown as live.
  const remoteCached = {
    projects: [{ id: 'p1', name: 'Project A', status: 'RUNNING', host: 'MCode CLI', attempt: 1 }],
    tasks: [{ id: 'T-1', title: 'Blocked', project: 'p1', status: 'BLOCKED', attempt: 1, blockReason: 'x', host: 'MCode CLI' }],
    counts: { running: 3, intervention: 1, queued: 8, review: 2 },
    quality: { candidateHead: 'a'.repeat(40), candidateTree: 'b'.repeat(40), checks: [{ id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' }] },
    nodes: [{ id: 'w1', label: 'Worker A', host: 'MCode CLI', status: 'ONLINE', heartbeatSeconds: 5 }],
  };
  const disconnected = normalizeWorkbenchView({
    ...base,
    viewMode: 'remote',
    controller: { configured: true, provider: { id: 'ops', kind: 'external', status: 'DISCONNECTED', lastSyncAt: '2026-12-16T00:00:00.000Z' }, identity: { role: 'Controller', clientId: 'c1', hostId: 'pi-web' }, capabilities: { propose: { supported: true } }, receipts: [] },
    remoteData: remoteCached,
  });
  assert.equal(disconnected.remote.connection.fresh, false);
  assert.equal(disconnected.remote.connection.stale, true);
  assert.equal(disconnected.states.stale, true);
  assert.deepEqual(disconnected.remote.overview.counts, { running: null, intervention: null, queued: null, review: null });
  assert.equal(disconnected.remote.tasks.items.length, 0);
  assert.equal(disconnected.remote.overview.projects[0].status, 'UNKNOWN');
  assert.equal(disconnected.remote.overview.projects[0].stale, true);
  assert.equal(disconnected.remote.collaboration.writer, 'UNKNOWN');
  assert.equal(disconnected.remote.quality.checks.find((c) => c.id === 'ci').status, 'UNKNOWN');
  assert.equal(Object.values(disconnected.remote.capabilities).every((c) => c.supported === false), true);
  assert.equal(disconnected.remote.settings.control.writesAllowed, false);

  // Connected remote view with an unknown receipt.
  const connected = normalizeWorkbenchView({
    ...base,
    viewMode: 'remote',
    controller: {
      configured: true,
      provider: { id: 'ops', kind: 'external', status: 'CONNECTED', source: 'ops-lab', lastSyncAt: '2026-12-16T00:00:00.000Z', connectionRef: 'development', environment: 'isolated-experimental-lab' },
      identity: { role: 'Controller', clientId: 'controller-1', hostId: 'pi-web' },
      capabilities: Object.fromEntries(COMMAND_KINDS.map((k) => [k, { supported: true }])),
      receipts: [{
        commandId: 'cmd-unknown-1', kind: 'stop', state: 'unknown', reason: 'timeout',
        target: { taskId: 'T-2', attempt: 2 },
        stages: { submittedAt: '2026-12-16T00:00:00.000Z', acceptedAt: null, deliveredAt: null, effectedAt: null },
        history: [{ state: 'proposed', at: '2026-12-16T00:00:00.000Z' }, { state: 'unknown', at: '2026-12-16T00:00:05.000Z', reason: 'timeout' }],
        reconcileAttempts: 0,
      }],
      approvals: [{ approvalId: 'apr-1', action: 'stop', status: 'approved' }],
    },
    remoteData: {
      ...remoteCached,
      updatedAt: '2026-12-16T00:00:00.000Z',
      quality: { candidateHead: 'a'.repeat(40), candidateTree: 'b'.repeat(40), checks: [{ id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' }, { id: 'review', status: 'REWORK_REQUIRED', rawStatus: 'REWORK_REQUIRED', binding: 'bound' }, { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority' }], link: 'https://example.invalid/evidence' },
    },
  });
  assert.equal(connected.remote.connection.fresh, true);
  assert.equal(connected.remote.identity.role, 'Controller');
  assert.equal(connected.semantic.controllerRole, 'Controller');
  assert.equal(connected.remote.tasks.items.length, 1);
  assert.equal(connected.states.commandUnknown, true);
  assert.equal(connected.unknownReceipt.commandId, 'cmd-unknown-1');
  assert.equal(connected.unknownReceipt.stages.submitted, true);
  assert.equal(connected.unknownReceipt.stages.accepted, false);
  assert.equal(connected.remote.settings.control.writesAllowed, true);
  assert.equal(connected.remote.overview.counts.intervention, 1);
  const remoteTerminal = renderWorkbenchTerminal(connected, { locale: 'en' });
  assert.match(remoteTerminal, /cmd-unknown-1/);
  assert.match(remoteTerminal, /state=unknown/);
  assert.match(remoteTerminal, /delivered=no/);
});

test('R3 Workbench projection: unbound, stale or conflicting PASS is never current PASS (local and remote)', () => {
  const treeA = 'e4f5a6b'.padEnd(40, '1');
  const treeB = '000ffff'.padEnd(40, '2');
  const localBase = {
    now: '2026-12-16T00:00:00.000Z', version: '0.3.15', host: 'pi-web', repoRoot: '/repo', sessionId: 'sess-1',
    envelope: { taskId: 'task-1', title: 'Task', status: 'terminal', attempt: 1, candidateHead: 'a'.repeat(40), candidateTree: treeA, taskSessionBound: true },
    lease: { status: 'LOCKED', held: true, owner: 'agent-1' },
    settings: { connectors: { github: false, ops: false } },
  };

  // Local upstream already said PASS, but binding is unverified/unbound => downgrade both checks.
  const localUnbound = normalizeWorkbenchView({
    ...localBase,
    quality: {
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'unverified-tree' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'unbound-external' },
    },
  });
  const localCi = localUnbound.local.quality.checks.find((c) => c.id === 'ci');
  const localReview = localUnbound.local.quality.checks.find((c) => c.id === 'review');
  assert.equal(localCi.status, 'UNKNOWN');
  assert.equal(localCi.rawStatus, 'PASS');
  assert.equal(localReview.status, 'UNKNOWN');
  assert.equal(localReview.rawStatus, 'PASS');
  assert.equal(localUnbound.local.quality.mismatch.detected, true);
  assert.ok(localUnbound.local.quality.warnings.includes('evidence-mismatch'));
  assert.ok(localUnbound.local.quality.warnings.includes('historical-ci-pass-not-current'));
  assert.equal(localUnbound.semantic.evidenceMismatch, true);
  assert.notEqual(localUnbound.local.overview.stage.verification, 'done');
  assert.notEqual(localUnbound.local.overview.stage.review, 'done');

  // Bound PASS stays PASS; a conflicting evidence tree downgrades only the conflicting check.
  const localBound = normalizeWorkbenchView({
    ...localBase,
    quality: {
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
    },
  });
  assert.equal(localBound.local.quality.checks.find((c) => c.id === 'ci').status, 'PASS');
  assert.equal(localBound.local.quality.mismatch.detected, false);
  const callerDeclared = normalizeWorkbenchView({
    ...localBase,
    quality: {
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
    },
    verification: { reviewRecord: { status: 'PASS', rawStatus: 'PASS', binding: 'bound', identityTrust: 'caller-declared' } },
  });
  assert.equal(callerDeclared.local.quality.checks.find((c) => c.id === 'review').status, 'PASS');
  assert.ok(callerDeclared.local.quality.warnings.includes('review-identity-caller-declared'));
  assert.equal(callerDeclared.local.quality.formalAcceptance, 'NOT_QUALIFIED');
  const localTreeConflict = normalizeWorkbenchView({
    ...localBase,
    quality: {
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
    },
    verification: { reviewRecord: { rawStatus: 'PASS', status: 'PASS', binding: 'bound', candidateTree: treeB } },
  });
  assert.equal(localTreeConflict.local.quality.checks.find((c) => c.id === 'review').status, 'UNKNOWN');
  assert.equal(localTreeConflict.local.quality.mismatch.detected, true);
  assert.notEqual(localTreeConflict.local.overview.stage.review, 'done');
  const localEvidenceTreeConflict = normalizeWorkbenchView({
    ...localBase,
    quality: {
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
    },
    evidence: { tree: treeB },
  });
  assert.equal(localEvidenceTreeConflict.local.quality.checks.find((c) => c.id === 'ci').status, 'UNKNOWN');
  assert.equal(localEvidenceTreeConflict.local.quality.checks.find((c) => c.id === 'ci').rawStatus, 'PASS');
  assert.equal(localEvidenceTreeConflict.local.quality.checks.find((c) => c.id === 'review').status, 'UNKNOWN');
  assert.equal(localEvidenceTreeConflict.local.quality.mismatch.detected, true);
  assert.equal(localEvidenceTreeConflict.local.quality.mismatch.effectiveStatus, 'UNKNOWN');
  assert.ok(localEvidenceTreeConflict.local.quality.warnings.includes('evidence-mismatch'));

  // Connected remote view with unbound and stale PASS must also fail closed.
  const controller = {
    configured: true,
    provider: { id: 'ops', kind: 'external', status: 'CONNECTED', lastSyncAt: '2026-12-16T00:00:00.000Z' },
    identity: { role: 'Controller', clientId: 'controller-1', hostId: 'pi-web' },
    capabilities: Object.fromEntries(COMMAND_KINDS.map((k) => [k, { supported: true }])),
  };
  const remoteBound = normalizeWorkbenchView({
    ...localBase, viewMode: 'remote', controller,
    remoteData: {
      updatedAt: '2026-12-16T00:00:00.000Z',
      quality: { candidateTree: treeA, checks: [
        { id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
        { id: 'review', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
      ] },
    },
  });
  assert.equal(remoteBound.remote.quality.checks.find((c) => c.id === 'ci').status, 'PASS');
  assert.equal(remoteBound.remote.quality.mismatch.detected, false);
  assert.equal(remoteBound.states.evidenceMismatch, false);

  for (const binding of ['bound', 'unbound-external', 'unverified-tree', 'stale-tree']) {
    const remoteBad = normalizeWorkbenchView({
      ...localBase, viewMode: 'remote', controller,
      remoteData: {
        updatedAt: '2026-12-16T00:00:00.000Z',
        quality: { candidateTree: treeA, evidenceTree: treeB, checks: [
          { id: 'ci', status: 'PASS', rawStatus: 'PASS', binding },
          { id: 'review', status: 'PASS', rawStatus: 'PASS', binding },
        ] },
      },
    });
    const rCi = remoteBad.remote.quality.checks.find((c) => c.id === 'ci');
    const rReview = remoteBad.remote.quality.checks.find((c) => c.id === 'review');
    assert.equal(rCi.status, 'UNKNOWN', binding);
    assert.equal(rCi.rawStatus, 'PASS', binding);
    assert.equal(rReview.status, 'UNKNOWN', binding);
    assert.equal(remoteBad.remote.quality.mismatch.detected, true, binding);
    assert.equal(remoteBad.remote.quality.mismatch.effectiveStatus, 'UNKNOWN', binding);
    assert.ok(remoteBad.remote.quality.mismatch.reasons.includes('candidate-tree-mismatch'), binding);
    assert.ok(remoteBad.remote.quality.evidenceWarnings.includes('evidence-mismatch'), binding);
    assert.equal(remoteBad.states.evidenceMismatch, true, binding);
    const terminal = renderWorkbenchTerminal(remoteBad, { locale: 'en' });
    assert.match(terminal, /CI: UNKNOWN/);
    assert.match(terminal, /EVIDENCE_MISMATCH/);
  }

  // Bound remote PASS with a matching candidate tree stays PASS.
  const remoteMatch = normalizeWorkbenchView({
    ...localBase, viewMode: 'remote', controller,
    remoteData: {
      updatedAt: '2026-12-16T00:00:00.000Z',
      quality: { candidateTree: treeA, evidenceTree: treeA, checks: [
        { id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
        { id: 'review', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
      ] },
    },
  });
  assert.equal(remoteMatch.remote.quality.checks.find((c) => c.id === 'ci').status, 'PASS');
  assert.equal(remoteMatch.remote.quality.mismatch.detected, false);
  assert.equal(remoteMatch.states.evidenceMismatch, false);
});

async function openPiWebWorkbench(repo, options = {}) {
  const cmds = new Map();
  const emitted = [];
  const ext = createDeepStackExtension({
    version: '0.3.15',
    deepstackRoot: ROOT,
    ...options,
  });
  ext.register({
    on: () => {},
    registerCommand: (name, def) => cmds.set(name, def),
    registerTool: () => {},
    events: { emit: (ch, data) => emitted.push({ ch, data }) },
  });
  let claim = null;
  let closeUi = null;
  const handler = cmds.get('deepstack').handler('', {
    mode: 'tui',
    cwd: repo,
    sessionId: 'sess-piweb-r3',
    sessionManager: { getSessionId: () => 'sess-piweb-r3' },
    ui: {
      custom: (factory) => new Promise((resolve) => {
        const comp = factory({ requestRender: () => {} }, {}, {}, resolve);
        closeUi = () => comp.handleInput('q');
        claim = emitted.find((e) => e.ch === 'pi-web/v1/claim-ui') || null;
      }),
    },
  });
  for (let i = 0; i < 600 && !claim; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(claim, 'Pi-Web workbench claim must be emitted');
  return {
    claim,
    close: async () => {
      try { closeUi?.(); } catch { /* ignore */ }
      await Promise.race([handler, new Promise((resolve) => setTimeout(resolve, 1000))]);
    },
  };
}

async function waitFor(predicate, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('R3 Pi-Web controller integration: injected provider, receipts, confirmation gate, reconcile, view modes and connector prefs', async () => {
  const repo = makeRepo('ds-piweb-ctrl-');
  let wb = null;
  try {
    addEnvelope(repo, 'task-ui', { attempt: 2, status: 'terminal', candidateHead: 'c'.repeat(40), candidateTree: 'd'.repeat(40) });
    const transport = makeTransport();
    transport.state.inspect = { exists: true, attempt: 2 };
    transport.state.remoteData = {
      updatedAt: '2026-12-16T00:00:00.000Z',
      projects: [{ id: 'p1', name: 'Project A', status: 'RUNNING', host: 'MCode CLI', attempt: 2 }],
      tasks: [{ id: 'T-2', title: 'Media API', project: 'Project A', status: 'BLOCKED', attempt: 2, blockReason: 'range unclear', host: 'MCode CLI', authorization: 'supplement allowed' }],
      counts: { running: 1, intervention: 1, queued: 0, review: 0 },
      quality: { candidateHead: 'c'.repeat(40), candidateTree: 'd'.repeat(40), checks: [{ id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' }, { id: 'review', status: 'REWORK_REQUIRED', rawStatus: 'REWORK_REQUIRED', binding: 'bound' }, { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority' }] },
    };
    wb = await openPiWebWorkbench(repo, { controllerProvider: transport, controllerProviderId: 'ops-test' });
    const p0 = wb.claim.data.props();
    assert.ok(p0.view, 'props.view must carry the normalized Workbench V2 view');
    assert.equal(p0.view.schema, 2);
    assert.deepEqual(p0.view.tabs, WORKBENCH_TABS);
    assert.equal(p0.view.identity.role, 'Local developer');
    assert.equal(p0.view.identity.controllerRole, 'Controller');
    assert.equal(p0.view.local.tasks.sources.find((s) => s.id === 'issues').visible, false);
    assert.equal(p0.view.remote.connection.status, 'CONNECTED');
    assert.equal(p0.view.remote.identity.role, 'Controller');
    assert.equal(p0.view.remote.tasks.items.length, 1);

    // Propose via deterministic message; host ignores any client-supplied role/grants.
    wb.claim.data.onMessage({
      type: 'controller-command', commandId: 'ui-prop-1', kind: 'propose', role: 'Worker',
      target: { taskId: 'T-ui-1', projectId: 'p1', attempt: null },
      payload: { goal: 'Fix something', scope: 'only p1', acceptance: 'tests pass' },
    });
    await waitFor(() => wb.claim.data.props().view.receipts.some((r) => r.commandId === 'ui-prop-1'), 8000, 'propose receipt');
    assert.equal(transport.state.executed.length, 1);
    assert.equal(transport.state.executed[0].requestedBy.role, 'Controller');
    assert.equal(transport.state.executed[0].requestedBy.clientId, 'pi-web:sess-piweb-r3');
    const p1 = wb.claim.data.props();
    const propReceipt = p1.view.receipts.find((r) => r.commandId === 'ui-prop-1');
    assert.equal(propReceipt.state, 'accepted');

    // Unconfirmed stop is rejected at the host gate and never reaches the provider.
    const rejectedBefore = p1.rejectedUiMessages;
    wb.claim.data.onMessage({
      type: 'controller-command', commandId: 'ui-stop-0', kind: 'stop', target: { taskId: 'T-2', attempt: 2 }, payload: {},
    });
    await waitFor(() => wb.claim.data.props().rejectedUiMessages > rejectedBefore, 5000, 'stop confirmation rejection');
    assert.equal(transport.state.executed.filter((c) => c.kind === 'stop').length, 0);

    // Confirmed stop records an approval and submits; provider accepts (still NOT "stopped").
    transport.state.executeOutcome = { state: 'accepted', reason: 'stop-request-accepted' };
    wb.claim.data.onMessage({
      type: 'controller-command', commandId: 'ui-stop-1', kind: 'stop', confirmed: true,
      target: { taskId: 'T-2', attempt: 2 }, payload: {},
    });
    await waitFor(() => wb.claim.data.props().view.receipts.some((r) => r.commandId === 'ui-stop-1'), 8000, 'stop receipt');
    const stopExec = transport.state.executed.find((c) => c.kind === 'stop');
    assert.ok(stopExec, 'stop reached provider');
    assert.equal(stopExec.approvalId, 'apr-ui-stop-1');

    // Unknown receipt and reconcile with same ID (no resend).
    transport.state.executeOutcome = { throwCode: 'ETIMEDOUT' };
    wb.claim.data.onMessage({
      type: 'controller-command', commandId: 'ui-msg-unknown', kind: 'message',
      target: { taskId: 'T-2', attempt: 2 }, payload: { instruction: 'reproduce first' },
    });
    await waitFor(() => wb.claim.data.props().view.receipts.some((r) => r.commandId === 'ui-msg-unknown'), 8000, 'unknown receipt');
    let pUnknown = wb.claim.data.props();
    assert.equal(pUnknown.view.states.commandUnknown, true);
    assert.equal(pUnknown.view.receipts.find((r) => r.commandId === 'ui-msg-unknown').state, 'unknown');
    const execCountBefore = transport.state.executed.filter((c) => c.commandId === 'ui-msg-unknown').length;
    transport.state.reconcileOutcome = { state: 'effected', reason: 'confirmed' };
    wb.claim.data.onMessage({ type: 'controller-reconcile', commandId: 'ui-msg-unknown' });
    await waitFor(() => wb.claim.data.props().view.receipts.find((r) => r.commandId === 'ui-msg-unknown')?.state === 'effected', 8000, 'reconciled receipt');
    assert.equal(transport.state.executed.filter((c) => c.commandId === 'ui-msg-unknown').length, execCountBefore);

    // Forged/invalid UI messages are rejected and counted.
    const rej2 = wb.claim.data.props().rejectedUiMessages;
    wb.claim.data.onMessage({ type: 'controller-command', commandId: '../bad', kind: 'propose', target: { taskId: 'x' }, payload: { goal: 'x' } });
    wb.claim.data.onMessage({ type: 'set-view-mode', viewMode: 'admin' });
    wb.claim.data.onMessage({ type: 'controller-set-provider', provider: 'production' });
    await waitFor(() => wb.claim.data.props().rejectedUiMessages >= rej2 + 3, 5000, 'invalid messages rejected');

    // View-mode and connector preferences persist; viewMode never mutates Controller identity.
    wb.claim.data.onMessage({ type: 'set-view-mode', viewMode: 'remote' });
    wb.claim.data.onMessage({ type: 'set-connectors', connectors: { github: true, ops: false } });
    await waitFor(() => {
      const p = wb.claim.data.props();
      return p.view.viewMode === 'remote' && p.view.local.tasks.sources.find((s) => s.id === 'issues').visible === true;
    }, 5000, 'prefs applied');
    const prefsPath = path.join(repo, '.git', 'deepstack', 'workbench-prefs.json');
    const prefs = await waitFor(() => {
      try {
        const data = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
        return data.viewMode === 'remote' && data.connectors?.github === true ? data : null;
      } catch { return null; }
    }, 5000, 'prefs written');
    assert.equal(prefs.viewMode, 'remote');
    assert.deepEqual(prefs.connectors, { github: true, ops: false });
    const pRemote = wb.claim.data.props();
    assert.equal(pRemote.view.identity.localRole, 'Local developer');
    assert.equal(pRemote.view.identity.controllerRole, 'Controller');
    assert.equal(pRemote.view.identity.role, 'Controller');
    assert.equal(pRemote.view.remote.identity.role, 'Controller');
    assert.equal(pRemote.view.local.tasks.sources.find((s) => s.id === 'ops').visible, false);
  } finally {
    await wb?.close?.();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 Pi-Web local control provider prefs: opt-in local controller creates real proposal receipts', async () => {
  const repo = makeRepo('ds-piweb-local-');
  let wb = null;
  try {
    addEnvelope(repo, 'task-local-ui', { attempt: 1, status: 'dispatched' });
    wb = await openPiWebWorkbench(repo, {});
    const p0 = wb.claim.data.props();
    assert.equal(p0.view.remote.connection.status, 'DISCONNECTED');
    assert.equal(p0.view.remote.identity.role, null);
    assert.equal(p0.view.settings.connectors.github.enabled, false);

    wb.claim.data.onMessage({ type: 'controller-set-provider', provider: 'local' });
    await waitFor(() => wb.claim.data.props().view.remote.connection.providerId === 'local', 8000, 'local provider active');
    const p1 = wb.claim.data.props();
    assert.equal(p1.view.remote.connection.status, 'CONNECTED');
    assert.equal(p1.view.remote.identity.role, 'Controller');
    assert.equal(p1.view.remote.capabilities.propose.supported, true);
    assert.equal(p1.view.remote.capabilities.stop.supported, false);

    wb.claim.data.onMessage({
      type: 'controller-command', commandId: 'ui-local-prop', kind: 'propose',
      target: { taskId: 'T-local-ui', projectId: 'current', attempt: null },
      payload: { goal: 'Local proposal', scope: 'local only', acceptance: 'tests' },
    });
    await waitFor(() => wb.claim.data.props().view.receipts.some((r) => r.commandId === 'ui-local-prop'), 8000, 'local receipt');
    const receipt = wb.claim.data.props().view.receipts.find((r) => r.commandId === 'ui-local-prop');
    assert.equal(receipt.state, 'accepted');
    assert.equal(receipt.reason, 'proposal-recorded-not-dispatched');
    const proposal = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'deepstack', 'controller', 'proposals', 'ui-local-prop.json'), 'utf8'));
    assert.equal(proposal.status, 'PROPOSED_NOT_DISPATCHED');
    const prefs = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'deepstack', 'workbench-prefs.json'), 'utf8'));
    assert.equal(prefs.controlProvider, 'local');
  } finally {
    await wb?.close?.();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 Workbench V2 source contract: self-contained web module with five tabs, settings, modes and focus-safe shell', () => {
  const src = fs.readFileSync(path.join(ROOT, 'extensions', 'deepstack-pi', 'web', 'workbench.js'), 'utf8');
  assert.equal(/\bimport\s+/.test(src), false, 'workbench.js must stay import-free');
  assert.ok(src.includes('const I18N = {'));
  for (const token of ['data-mode-view', 'data-tab', 'ds-settings-btn', 'data-focus-key', 'data-evidence-mismatch', 'data-advisor-waiting', 'data-unknown-receipt', 'data-stale-banner', 'data-modal', 'Normalize', 'normalizeWorkbenchView']) {
    if (token === 'Normalize' || token === 'normalizeWorkbenchView') continue;
    assert.ok(src.includes(token), `missing workbench contract token: ${token}`);
  }
  // No fabricated progress/chart markup, and no hardcoded OPS subtitle for the local provider.
  assert.equal(/<progress|ds-progress-bar|canvas|chart\.js/i.test(src), false);
  assert.equal(/OPS · \$\{dd\.connected\}/.test(src), false);
  assert.ok(src.includes('providerLabel'));
  // Five main tabs + independent settings entry in both dictionaries.
  for (const lang of ['zh', 'en']) {
    assert.ok(src.includes(`${lang}:`));
  }
  for (const tab of ['overview', 'tasks', 'collaboration', 'quality', 'insights']) {
    assert.ok(src.includes(`${tab}:`), tab);
  }
});

test('R3 Pi-Web managed install stages self-contained web assets with a webBase override', () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r3-web-install-'));
  try {
    const res = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'deepstack.mjs'), 'install', '--host', 'pi-web',
      '--agent-dir', agentDir, '--source-root', ROOT, '--apply', '--compact',
    ], { cwd: ROOT, encoding: 'utf8', shell: false, timeout: 60_000 });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    const stagedWeb = path.join(targetDir, 'web', 'workbench.js');
    assert.equal(fs.existsSync(stagedWeb), true, 'loader target must carry web/workbench.js');
    assert.equal(
      fs.readFileSync(stagedWeb, 'utf8'),
      fs.readFileSync(path.join(ROOT, 'extensions', 'deepstack-pi', 'web', 'workbench.js'), 'utf8'),
    );
    const loader = fs.readFileSync(path.join(targetDir, 'index.js'), 'utf8');
    assert.ok(loader.includes('"webBase":"./web"'), 'installed loader must override webBase to ./web');
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
