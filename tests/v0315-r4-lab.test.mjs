import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  createControllerSdk,
  createExternalControllerProvider,
} from '../lib/controller-sdk.mjs';
import { showEnvelope, verifyTask, completeTask } from '../lib/task-envelope.mjs';
import { inspectWriter, verifyWriter } from '../lib/writer-lease.mjs';
import { spawnGit } from '../lib/git-env.mjs';
import { createIsolatedOpsAuthority } from '../adapters/ops-lab/isolated-ops-authority.mjs';
import { createOpsControllerTransport, assertLoopbackHttpUrl } from '../adapters/ops-lab/ops-controller-transport.mjs';
import {
  fetchGitHubIssueView,
  fetchOpsTaskView,
  collectReadonlyTaskViews,
} from '../adapters/ops-lab/readonly-task-views.mjs';

const CTRL_TOKEN = 'ctrl-token-0000000001';
const CTRL2_TOKEN = 'ctrl-token-0000000002';
const APPR_TOKEN = 'approver-token-000001';
const CTRL_IDENTITY = { role: 'Controller', clientId: 'ctrl-1', hostId: 'mac-office' };
const CTRL2_IDENTITY = { role: 'Controller', clientId: 'ctrl-2', hostId: 'mac-office-2' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r4-lab-'));
  assert.equal(spawnGit(['init', '-q'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'r4-test@example.invalid'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'R4 Test'], { cwd: dir }).status, 0);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'sum.mjs'), 'export function sum(a, b) { return a - b; }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# r4 test repo\n', 'utf8');
  assert.equal(spawnGit(['add', '-A'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir }).status, 0);
  return dir;
}

function gitOut(repo, args) {
  const r = spawnGit(args, { cwd: repo });
  return r.status === 0 ? String(r.stdout || '').trim() : null;
}

function commitFix(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content, 'utf8');
  assert.equal(spawnGit(['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', message], { cwd: repo }).status, 0);
  return { head: gitOut(repo, ['rev-parse', 'HEAD']), tree: gitOut(repo, ['rev-parse', 'HEAD^{tree}']) };
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function startMockPiWeb() {
  let sessionSeq = 0;
  const sessions = new Map();
  const hooks = { onPrompt: null, abortClears: true };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    try {
      if (req.method === 'POST' && url.pathname === '/api/agent/new') {
        const body = await readJson(req);
        const id = `pw-${++sessionSeq}`;
        sessions.set(id, { id, cwd: body.cwd, active: false, prompts: [], commands: [], aborts: 0 });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ sessionId: id, model: 'mock-model' }));
        return;
      }
      const match = url.pathname.match(/^\/api\/agent\/([^/]+)$/);
      if (match) {
        const session = sessions.get(decodeURIComponent(match[1]));
        if (!session) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); return; }
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ running: true, state: { isStreaming: session.active, isPromptRunning: session.active } }));
          return;
        }
        if (req.method === 'POST') {
          const cmd = await readJson(req);
          if (cmd.type === 'abort') {
            session.aborts += 1;
            if (hooks.abortClears) session.active = false;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
            return;
          }
          if (cmd.type === 'prompt') {
            session.commands.push(cmd);
            session.prompts.push(String(cmd.message || ''));
            session.active = true;
            if (hooks.onPrompt) await hooks.onPrompt(session, String(cmd.message || ''));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
            return;
          }
          if (cmd.type === 'get_state') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ success: true, state: { isStreaming: session.active } }));
            return;
          }
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sessions,
    hooks,
    finish(id) { const s = sessions.get(id); if (s) s.active = false; },
    async stop() {
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
    },
  };
}

function makeSdk(transport, storeDir, identity = CTRL_IDENTITY) {
  const provider = createExternalControllerProvider({ providerId: 'isolated-ops-lab', transport });
  return createControllerSdk({ provider, identity, storeDir });
}

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r4-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makeLab(t, overrides = {}) {
  const repo = makeRepo();
  const mock = await startMockPiWeb();
  const authority = createIsolatedOpsAuthority({
    repoRoot: repo,
    piWebBaseUrl: mock.baseUrl,
    controllers: [
      { token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' },
      { token: CTRL2_TOKEN, clientId: 'ctrl-2', hostId: 'mac-office-2' },
      ...(overrides.controllers || []),
    ],
    approvers: [{ token: APPR_TOKEN, clientId: 'approver-1', hostId: 'approver-host' }],
    observeGraceMs: 5,
    pollIntervalMs: 5,
    terminationTimeoutMs: 300,
    ...overrides,
    ...(overrides.controllers ? { controllers: overrides.controllers } : {}),
  });
  const started = await authority.start();
  t.after(async () => {
    await authority.stop();
    await mock.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const transport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office', timeoutMs: 4000 });
  const transport2 = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL2_TOKEN, clientId: 'ctrl-2', hostId: 'mac-office-2', timeoutMs: 4000 });
  const storeDir = tempStore(t);
  const sdk = makeSdk(transport, storeDir);
  return { repo, mock, authority, baseUrl: started.baseUrl, transport, transport2, sdk, storeDir };
}

async function approve(baseUrl, body) {
  const res = await fetch(`${baseUrl}/v1/approvals`, {
    method: 'POST',
    headers: { authorization: `Bearer ${APPR_TOKEN}`, 'x-deepstack-client-id': 'approver-1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function proposeInput(commandId, taskId, extra = {}) {
  return {
    commandId,
    kind: 'propose',
    target: { taskId },
    payload: { goal: 'Fix src/sum.mjs so sum(a, b) returns a + b', scope: 'src/sum.mjs only', acceptance: 'node --test passes' },
    ...extra,
  };
}

test('R4 isolated authority: propose dispatches real instruction, records candidate evidence and replays idempotently', async (t) => {
  const lab = await makeLab(t);
  const res = await lab.sdk.submit(proposeInput('cmd-propose-1', 'T-1'));
  assert.equal(res.ok, true, JSON.stringify(res.receipt));
  assert.equal(res.receipt.state, 'delivered');
  assert.equal(res.receipt.stages.delivered, true);
  assert.equal(lab.mock.sessions.size, 1, 'one real worker session created');
  const session = [...lab.mock.sessions.values()][0];
  assert.match(session.prompts[0], /Fix src\/sum\.mjs/);
  assert.match(session.prompts[0], /Scope: src\/sum\.mjs only/);
  assert.match(session.prompts[0], /commit the result with git/);
  const dispatched = showEnvelope(lab.repo, 'T-1');
  assert.equal(dispatched.status, 'PASS');
  assert.equal(dispatched.view.state, 'claimed');
  assert.equal(dispatched.view.attempt, 1);

  const commit = commitFix(lab.repo, 'src/sum.mjs', 'export function sum(a, b) { return a + b; }\n', 'fix sum');
  lab.mock.finish(session.id);
  await sleep(20);
  const view = await lab.transport.taskView({ since: 0, limit: 20 });
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].taskId, 'T-1');
  assert.equal(view.tasks[0].status, 'executed');
  assert.equal(view.tasks[0].candidateHead, commit.head);
  assert.equal(view.tasks[0].candidateTree, commit.tree);
  assert.ok(view.events.some((ev) => ev.type === 'worker_candidate_recorded'));
  const env = showEnvelope(lab.repo, 'T-1');
  assert.equal(env.view.state, 'executed');
  assert.equal(env.view.candidateHeadSha, commit.head);
  assert.equal(env.view.candidateTreeSha, commit.tree);
  assert.ok(env.view.evidenceRefs.some((ref) => ref.endsWith(`@${commit.tree}`)));
  const verified = verifyTask(lab.repo, 'T-1', { verifyGitObjects: true });
  assert.equal(verified.status, 'PASS', JSON.stringify(verified));
  assert.equal(inspectWriter(lab.repo).held, false, 'completed task releases its writer lease');

  const replaySameStore = await lab.sdk.submit(proposeInput('cmd-propose-1', 'T-1'));
  assert.equal(replaySameStore.replayed, true);
  assert.equal(replaySameStore.receipt.state, 'delivered');
  const sdk2 = makeSdk(lab.transport, tempStore(t));
  const replayFreshStore = await sdk2.submit(proposeInput('cmd-propose-1', 'T-1'));
  assert.equal(replayFreshStore.receipt.state, 'delivered');
  assert.equal(lab.mock.sessions.size, 1, 'idempotent replay must not create a second worker session');
  const directReplay = await lab.transport.execute({
    commandId: 'cmd-propose-1', kind: 'propose', target: { taskId: 'T-1', attempt: null },
    payload: { goal: 'Fix src/sum.mjs so sum(a, b) returns a + b', scope: 'src/sum.mjs only', acceptance: 'node --test passes' },
    expected: { attempt: null }, approvalId: null,
    requestedBy: { role: 'Controller', clientId: 'ctrl-1', hostId: 'mac-office' },
  });
  assert.equal(directReplay.replayed, true, 'authority-level replay is explicit even when the Controller store is fresh');
  assert.equal(directReplay.state, 'delivered');
});

test('R4 isolated authority: stop requires approval, verifies termination and fences stale writer', async (t) => {
  const lab = await makeLab(t);
  const proposed = await lab.sdk.submit(proposeInput('cmd-propose-stop', 'T-stop'));
  assert.equal(proposed.receipt.state, 'delivered');
  const session = [...lab.mock.sessions.values()][0];
  assert.equal(session.active, true);
  const stateAfterPropose = JSON.parse(fs.readFileSync(path.join(lab.repo, '.git', 'deepstack', 'ops-lab-state.json'), 'utf8'));
  const oldToken = stateAfterPropose.tasks['T-stop'].leaseToken;
  const oldLeaseId = stateAfterPropose.tasks['T-stop'].leaseId;
  assert.equal(verifyWriter(lab.repo, oldToken).status, 'PASS');

  const noApproval = await lab.sdk.submit({
    commandId: 'cmd-stop-noapproval', kind: 'stop', target: { taskId: 'T-stop', attempt: 1 },
    payload: { reason: 'no approval' },
  });
  assert.equal(noApproval.ok, false);
  assert.equal(noApproval.receipt.reason, 'approval-required');
  assert.equal(session.aborts, 0);

  const approverResult = await approve(lab.baseUrl, { approvalId: 'apr-stop-1', action: 'stop', taskId: 'T-stop', attempt: 1 });
  assert.equal(approverResult.status, 200);
  const localApproval = await lab.sdk.recordApproval({
    approvalId: 'apr-stop-1', action: 'stop', target: { taskId: 'T-stop', attempt: 1 }, approvedBy: 'approver-1',
  });
  assert.equal(localApproval.ok, true, JSON.stringify(localApproval));

  const stopped = await lab.sdk.submit({
    commandId: 'cmd-stop-1', kind: 'stop', target: { taskId: 'T-stop', attempt: 1 },
    payload: { reason: 'operator stop' }, approvalId: 'apr-stop-1',
  });
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.receipt.state, 'effected');
  assert.equal(stopped.receipt.stages.effected, true);
  assert.equal(session.aborts, 1);
  assert.equal(session.active, false);
  assert.equal(inspectWriter(lab.repo).held, false, 'writer lease must be fenced');
  assert.equal(verifyWriter(lab.repo, oldToken).status, 'FAIL', 'old writer credential must be rejected');
  const oldLeaseWrite = completeTask(lab.repo, 'T-stop', {
    attempt: 1, expectedRevision: gitOut(lab.repo, ['rev-parse', 'HEAD~0']),
    candidateHeadSha: gitOut(lab.repo, ['rev-parse', 'HEAD']), candidateTreeSha: gitOut(lab.repo, ['rev-parse', 'HEAD^{tree}']),
    evidenceRefs: [`lab:stale@${gitOut(lab.repo, ['rev-parse', 'HEAD^{tree}'])}`], resultStatus: 'completed',
    leaseId: oldLeaseId, writerToken: oldToken,
  });
  assert.equal(oldLeaseWrite.status, 'FAIL');
  const env = showEnvelope(lab.repo, 'T-stop');
  assert.equal(env.view.state, 'executed');
  assert.equal(env.view.resultStatus, 'stopped');
  assert.match(env.view.stopReason, /controller-stop/);

  const replay = await lab.sdk.submit({
    commandId: 'cmd-stop-1', kind: 'stop', target: { taskId: 'T-stop', attempt: 1 },
    payload: { reason: 'operator stop' }, approvalId: 'apr-stop-1',
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.state, 'effected');
  assert.equal(session.aborts, 1, 'replay must not re-execute stop');
  const postStopMessage = await lab.sdk.submit({
    commandId: 'cmd-msg-after-stop', kind: 'message', target: { taskId: 'T-stop', attempt: 1 },
    payload: { instruction: 'must not reach a stopped session' },
  });
  assert.equal(postStopMessage.ok, false);
  assert.equal(postStopMessage.receipt.reason, 'attempt-not-active');
  assert.equal(session.prompts.length, 1);
});

test('R4 isolated authority: message intervention while active uses Pi-Web followUp and is really consumed', async (t) => {
  const lab = await makeLab(t);
  const proposed = await lab.sdk.submit(proposeInput('cmd-propose-msg', 'T-msg'));
  assert.equal(proposed.receipt.state, 'delivered');
  const session = [...lab.mock.sessions.values()][0];
  assert.equal(session.active, true);
  let followUpPrompt = null;
  lab.mock.hooks.onPrompt = async (s, message) => {
    if (message.includes('R4_INTERVENTION_TOKEN')) {
      followUpPrompt = message;
      const commit = commitFix(lab.repo, 'NOTES.md', 'R4_INTERVENTION_TOKEN_7f3a\n', 'add intervention notes');
      s.followUpHead = commit.head;
      s.active = false;
    }
  };
  const intervention = await lab.sdk.submit({
    commandId: 'cmd-msg-followup', kind: 'message', target: { taskId: 'T-msg', attempt: 1 },
    payload: { instruction: 'Also create NOTES.md with R4_INTERVENTION_TOKEN_7f3a and commit it.' },
  });
  assert.equal(intervention.ok, true, JSON.stringify(intervention));
  assert.equal(intervention.receipt.state, 'delivered');
  assert.equal(session.commands.length, 2);
  assert.equal(session.commands[1].streamingBehavior, 'followUp');
  assert.equal(session.commands[1].type, 'prompt');
  assert.match(followUpPrompt, /R4_INTERVENTION_TOKEN_7f3a/);
  await sleep(20);
  const view = await lab.transport.taskView({ since: 0, limit: 20 });
  assert.equal(view.tasks[0].status, 'executed');
  assert.equal(view.tasks[0].candidateHead, session.followUpHead);
  assert.ok(fs.existsSync(path.join(lab.repo, 'NOTES.md')));
  assert.ok(view.events.some((ev) => ev.type === 'controller_message_delivered'));
});

test('R4 isolated authority: takeover fences attempt 1, redispatches attempt 2, rejects stale attempt/old lease', async (t) => {
  const lab = await makeLab(t);
  const baseTree = gitOut(lab.repo, ['rev-parse', 'HEAD^{tree}']);
  const proposed = await lab.sdk.submit(proposeInput('cmd-propose-take', 'T-take'));
  assert.equal(proposed.receipt.state, 'delivered');
  const firstSession = [...lab.mock.sessions.values()][0];
  const stateAfterPropose = JSON.parse(fs.readFileSync(path.join(lab.repo, '.git', 'deepstack', 'ops-lab-state.json'), 'utf8'));
  const oldToken = stateAfterPropose.tasks['T-take'].leaseToken;
  const oldLeaseId = stateAfterPropose.tasks['T-take'].leaseId;
  await approve(lab.baseUrl, { approvalId: 'apr-take-1', action: 'takeover', taskId: 'T-take', attempt: 1 });
  await lab.sdk.recordApproval({ approvalId: 'apr-take-1', action: 'takeover', target: { taskId: 'T-take', attempt: 1 }, approvedBy: 'approver-1' });

  const taken = await lab.sdk.submit({
    commandId: 'cmd-take-1', kind: 'takeover', target: { taskId: 'T-take', attempt: 1 },
    payload: { reason: 'worker stalled' }, approvalId: 'apr-take-1',
  });
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.equal(taken.receipt.state, 'effected');
  assert.equal(taken.receipt.stages.effected, true);
  assert.equal(taken.receipt.detail.terminated, undefined); // detail keeps provider fields
  assert.equal(firstSession.aborts, 1);
  assert.equal(firstSession.active, false);
  assert.equal(lab.mock.sessions.size, 2, 'fresh worker session for attempt 2');
  const secondSession = [...lab.mock.sessions.values()][1];
  assert.match(secondSession.prompts[0], /Takeover note \(attempt 2\): worker stalled/);
  assert.equal(inspectWriter(lab.repo).held, true, 'new attempt holds a fresh lease');
  assert.equal(verifyWriter(lab.repo, oldToken).status, 'FAIL', 'old writer credential fenced');
  const envAfterTake = showEnvelope(lab.repo, 'T-take');
  assert.equal(envAfterTake.view.attempt, 2);
  assert.equal(envAfterTake.view.state, 'claimed');
  assert.notEqual(envAfterTake.view.leaseId, oldLeaseId);

  const staleMessage = await lab.sdk.submit({
    commandId: 'cmd-msg-stale', kind: 'message', target: { taskId: 'T-take', attempt: 1 },
    payload: { instruction: 'old attempt must not receive this' },
  });
  assert.equal(staleMessage.ok, false);
  assert.equal(staleMessage.receipt.reason, 'stale-attempt');
  assert.equal(secondSession.prompts.length, 1);
  const staleComplete = completeTask(lab.repo, 'T-take', {
    attempt: 2, expectedRevision: gitOut(lab.repo, ['rev-parse', 'HEAD']),
    candidateHeadSha: gitOut(lab.repo, ['rev-parse', 'HEAD']), candidateTreeSha: baseTree,
    evidenceRefs: [`lab:stale@${baseTree}`], resultStatus: 'completed', leaseId: oldLeaseId, writerToken: oldToken,
  });
  assert.equal(staleComplete.status, 'FAIL');

  const commit = commitFix(lab.repo, 'src/sum.mjs', 'export function sum(a, b) { return a + b; }\n', 'attempt 2 fix');
  lab.mock.finish(secondSession.id);
  await sleep(20);
  const view = await lab.transport.taskView({ since: 0, limit: 20 });
  assert.equal(view.tasks[0].status, 'executed');
  assert.equal(view.tasks[0].attempt, 2);
  assert.equal(view.tasks[0].candidateHead, commit.head);
  const envDone = showEnvelope(lab.repo, 'T-take');
  assert.equal(envDone.view.candidateTreeSha, commit.tree);
  assert.ok(envDone.view.evidenceRefs.some((ref) => ref.endsWith(`@${commit.tree}`)));
});

test('R4 isolated authority: two controllers conflict and only one effect wins', async (t) => {
  const lab = await makeLab(t);
  const proposed = await lab.sdk.submit(proposeInput('cmd-propose-race', 'T-race'));
  assert.equal(proposed.receipt.state, 'delivered');
  const sdk2 = makeSdk(lab.transport2, tempStore(t), CTRL2_IDENTITY);
  await approve(lab.baseUrl, { approvalId: 'apr-race-a', action: 'stop', taskId: 'T-race', attempt: 1 });
  await approve(lab.baseUrl, { approvalId: 'apr-race-b', action: 'stop', taskId: 'T-race', attempt: 1 });
  await lab.sdk.recordApproval({ approvalId: 'apr-race-a', action: 'stop', target: { taskId: 'T-race', attempt: 1 }, approvedBy: 'approver-1' });
  await sdk2.recordApproval({ approvalId: 'apr-race-b', action: 'stop', target: { taskId: 'T-race', attempt: 1 }, approvedBy: 'approver-1' });
  const [a, b] = await Promise.all([
    lab.sdk.submit({ commandId: 'cmd-race-a', kind: 'stop', target: { taskId: 'T-race', attempt: 1 }, payload: { reason: 'controller A stop' }, approvalId: 'apr-race-a' }),
    sdk2.submit({ commandId: 'cmd-race-b', kind: 'stop', target: { taskId: 'T-race', attempt: 1 }, payload: { reason: 'controller B stop' }, approvalId: 'apr-race-b' }),
  ]);
  const effected = [a, b].filter((r) => r.receipt.state === 'effected');
  const rejected = [a, b].filter((r) => r.receipt.state === 'rejected');
  assert.equal(effected.length, 1, JSON.stringify([a.receipt, b.receipt]));
  assert.equal(rejected.length, 1, JSON.stringify([a.receipt, b.receipt]));
  assert.ok(['attempt-not-active', 'stale-attempt', 'stale-revision'].includes(rejected[0].receipt.reason));
  assert.equal([...lab.mock.sessions.values()][0].aborts, 1, 'only one stop termination executed');

  // Same approval consumed by a racing different command is rejected; replay keeps the original receipt.
  const proposed2 = await lab.sdk.submit(proposeInput('cmd-propose-race2', 'T-race2'));
  assert.equal(proposed2.receipt.state, 'delivered');
  await approve(lab.baseUrl, { approvalId: 'apr-race-shared', action: 'stop', taskId: 'T-race2', attempt: 1 });
  await lab.sdk.recordApproval({ approvalId: 'apr-race-shared', action: 'stop', target: { taskId: 'T-race2', attempt: 1 }, approvedBy: 'approver-1' });
  await sdk2.recordApproval({ approvalId: 'apr-race-shared', action: 'stop', target: { taskId: 'T-race2', attempt: 1 }, approvedBy: 'approver-1' });
  const [c, d] = await Promise.all([
    lab.sdk.submit({ commandId: 'cmd-shared-c', kind: 'stop', target: { taskId: 'T-race2', attempt: 1 }, payload: { reason: 'shared approval C' }, approvalId: 'apr-race-shared' }),
    sdk2.submit({ commandId: 'cmd-shared-d', kind: 'stop', target: { taskId: 'T-race2', attempt: 1 }, payload: { reason: 'shared approval D' }, approvalId: 'apr-race-shared' }),
  ]);
  assert.equal([c, d].filter((r) => r.receipt.state === 'effected').length, 1, JSON.stringify([c.receipt, d.receipt]));
  const denied = [c, d].find((r) => r.receipt.state !== 'effected');
  assert.ok(['approval-consumed', 'attempt-not-active'].includes(denied.receipt.reason), JSON.stringify(denied.receipt));
});

test('R4 isolated authority: reconnect cursor, idempotent reconciliation and restart persistence', async (t) => {
  const repo = makeRepo();
  const mock = await startMockPiWeb();
  const authorityConfig = {
    repoRoot: repo, piWebBaseUrl: mock.baseUrl,
    controllers: [{ token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' }],
    approvers: [{ token: APPR_TOKEN, clientId: 'approver-1', hostId: 'approver-host' }],
    observeGraceMs: 5, pollIntervalMs: 5, terminationTimeoutMs: 300,
  };
  let authority = createIsolatedOpsAuthority(authorityConfig);
  let started = await authority.start();
  t.after(async () => {
    try { await authority.stop(); } catch {}
    await mock.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  let transport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' });
  const sdk = makeSdk(transport, tempStore(t));
  const first = await sdk.submit(proposeInput('cmd-propose-conn', 'T-conn'));
  assert.equal(first.receipt.state, 'delivered');
  const firstView = await transport.taskView({ since: 0, limit: 20 });
  assert.ok(firstView.nextCursor >= 2);
  assert.ok(firstView.events.some((ev) => ev.type === 'prompt_dispatched'));

  const conflict = await transport.execute({
    commandId: 'cmd-propose-conn', kind: 'propose', target: { taskId: 'T-conn', attempt: null },
    payload: { goal: 'a different instruction' }, expected: { attempt: null }, approvalId: null,
    requestedBy: { role: 'Controller', clientId: 'ctrl-1', hostId: 'mac-office' },
  });
  assert.equal(conflict.state, 'rejected');
  assert.equal(conflict.reason, 'idempotency-conflict');
  assert.equal(mock.sessions.size, 1);

  const reconciled = await transport.reconcile('cmd-propose-conn');
  assert.equal(reconciled.state, 'delivered');
  assert.equal(reconciled.reconciled, true);
  const missing = await transport.reconcile('cmd-missing-1');
  assert.equal(missing.state, 'unknown');
  assert.equal(missing.reason, 'reconcile-not-found');

  // Simulate a controller reconnect / authority restart: no task cancellation, replay from disk.
  await authority.stop();
  authority = createIsolatedOpsAuthority(authorityConfig);
  started = await authority.start();
  transport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' });
  const session = [...mock.sessions.values()][0];
  assert.equal(session.active, true, 'disconnect/restart must not cancel the authorized Linux task');
  const sdkAfterRestart = makeSdk(transport, tempStore(t));
  const replay = await sdkAfterRestart.submit(proposeInput('cmd-propose-conn', 'T-conn'));
  assert.equal(replay.receipt.state, 'delivered');
  assert.equal(mock.sessions.size, 1, 'restart replay must not create a new session');
  const directReplay = await transport.execute({
    commandId: 'cmd-propose-conn', kind: 'propose', target: { taskId: 'T-conn', attempt: null },
    payload: { goal: 'Fix src/sum.mjs so sum(a, b) returns a + b', scope: 'src/sum.mjs only', acceptance: 'node --test passes' },
    expected: { attempt: null }, approvalId: null,
    requestedBy: { role: 'Controller', clientId: 'ctrl-1', hostId: 'mac-office' },
  });
  assert.equal(directReplay.replayed, true, 'restart replay comes from persisted authority receipts');

  const commit = commitFix(repo, 'src/sum.mjs', 'export function sum(a, b) { return a + b; }\n', 'post-restart fix');
  mock.finish(session.id);
  await sleep(20);
  const after = await transport.taskView({ since: firstView.nextCursor, limit: 20 });
  assert.ok(after.events.length > 0, 'new events since the reconnected cursor');
  assert.ok(after.events.every((ev) => ev.seq > firstView.nextCursor));
  assert.equal(after.tasks[0].status, 'executed');
  assert.equal(after.tasks[0].candidateHead, commit.head);
  assert.equal(verifyTask(repo, 'T-conn', { verifyGitObjects: true }).status, 'PASS');
});

test('R4 isolated authority: bounded event retention exposes cursor gaps instead of silent loss', async (t) => {
  const lab = await makeLab(t, { maxEvents: 4 });
  const proposed = await lab.sdk.submit(proposeInput('cmd-propose-gap', 'T-gap'));
  assert.equal(proposed.receipt.state, 'delivered');
  for (let i = 1; i <= 4; i += 1) {
    const msg = await lab.sdk.submit({
      commandId: `cmd-gap-msg-${i}`, kind: 'message', target: { taskId: 'T-gap', attempt: 1 },
      payload: { instruction: `supplementary instruction ${i}` },
    });
    assert.equal(msg.receipt.state, 'delivered');
  }
  const view = await lab.transport.taskView({ since: 0, limit: 20 });
  assert.ok(view.events.length > 0 && view.events.length <= 4);
  assert.ok(view.events[0].seq > 1, 'oldest events were bounded away');
  assert.ok(view.gaps.length >= 1, JSON.stringify(view.gaps));
  assert.equal(view.gaps[0].from, 1);
  assert.ok(view.nextCursor >= 8);
  const beyond = await lab.transport.taskView({ since: view.nextCursor + 50, limit: 20 });
  assert.equal(beyond.cursorBeyondRetention, true);
  assert.equal(beyond.events.length, 0);
});

test('R4 security negatives: auth, identity, grants, scope, validation, loopback and environment guards', async (t) => {
  assert.throws(() => assertLoopbackHttpUrl('http://10.1.2.3:8791'), /loopback-host-required/);
  assert.throws(() => assertLoopbackHttpUrl('http://localhost:8791'), /loopback-host-required/);
  assert.throws(() => assertLoopbackHttpUrl('https://127.0.0.1:8791'), /loopback-http-required/);
  assert.throws(() => createOpsControllerTransport({ baseUrl: 'http://10.1.2.3:8791', token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'h' }), /loopback-host-required/);
  assert.throws(() => createOpsControllerTransport({ baseUrl: 'http://127.0.0.1:8791', token: 'short', clientId: 'ctrl-1', hostId: 'h' }), /controller-token-too-short/);
  assert.throws(() => createIsolatedOpsAuthority({ repoRoot: '/tmp/x', piWebBaseUrl: 'http://127.0.0.1:1', environment: 'production', controllers: [{ token: CTRL_TOKEN, clientId: 'c', hostId: 'h' }], approvers: [{ token: APPR_TOKEN, clientId: 'a', hostId: 'h' }] }), /environment-not-admitted/);
  assert.throws(() => createIsolatedOpsAuthority({ repoRoot: '/tmp/x', piWebBaseUrl: 'http://127.0.0.1:1', host: '0.0.0.0', controllers: [{ token: CTRL_TOKEN, clientId: 'c', hostId: 'h' }], approvers: [{ token: APPR_TOKEN, clientId: 'a', hostId: 'h' }] }), /loopback-host-required/);
  assert.throws(() => createIsolatedOpsAuthority({ repoRoot: '/tmp/x', piWebBaseUrl: 'http://127.0.0.1:1', controllers: [{ token: CTRL_TOKEN, clientId: 'c', hostId: 'h' }], approvers: [{ token: CTRL_TOKEN, clientId: 'a', hostId: 'h' }] }), /duplicate-client-token/);

  const repo = makeRepo();
  const mock = await startMockPiWeb();
  const labAuthority = createIsolatedOpsAuthority({
    repoRoot: repo, piWebBaseUrl: mock.baseUrl,
    controllers: [
      { token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' },
      { token: 'ctrl-expired-token-01', clientId: 'ctrl-exp', hostId: 'h', expiresAt: '2020-01-01T00:00:00.000Z' },
      { token: 'ctrl-revoked-token-01', clientId: 'ctrl-rev', hostId: 'h', revoked: true },
      { token: 'ctrl-scoped-token-0001', clientId: 'ctrl-scoped', hostId: 'h', taskIds: ['T-allowed'] },
    ],
    approvers: [{ token: APPR_TOKEN, clientId: 'approver-1', hostId: 'approver-host' }],
    observeGraceMs: 5, pollIntervalMs: 5, terminationTimeoutMs: 300,
  });
  const started = await labAuthority.start();
  t.after(async () => { await labAuthority.stop(); await mock.stop(); fs.rmSync(repo, { recursive: true, force: true }); });

  const badTransport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: 'wrong-token-0000000000', clientId: 'ctrl-1', hostId: 'mac-office' });
  const badExec = await badTransport.execute(proposeInput('cmd-bad-token-1', 'T-x'));
  assert.equal(badExec.state, 'rejected');
  assert.equal(badExec.reason, 'controller-unauthorized');
  assert.equal((await badTransport.status()).status, 'DISCONNECTED');

  const mismatch = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-2', hostId: 'mac-office' });
  const mismatchExec = await mismatch.execute(proposeInput('cmd-mismatch-1', 'T-x'));
  assert.equal(mismatchExec.reason, 'client-identity-mismatch');
  const expired = createOpsControllerTransport({ baseUrl: started.baseUrl, token: 'ctrl-expired-token-01', clientId: 'ctrl-exp', hostId: 'h' });
  assert.equal((await expired.execute(proposeInput('cmd-exp-1', 'T-x'))).reason, 'controller-grant-expired');
  const revoked = createOpsControllerTransport({ baseUrl: started.baseUrl, token: 'ctrl-revoked-token-01', clientId: 'ctrl-rev', hostId: 'h' });
  assert.equal((await revoked.execute(proposeInput('cmd-rev-1', 'T-x'))).reason, 'controller-grant-invalid');

  const ctrlApprove = await fetch(`${started.baseUrl}/v1/approvals`, {
    method: 'POST',
    headers: { authorization: `Bearer ${CTRL_TOKEN}`, 'x-deepstack-client-id': 'ctrl-1', 'content-type': 'application/json' },
    body: JSON.stringify({ approvalId: 'apr-self', action: 'stop', taskId: 'T-x', attempt: 1 }),
  });
  assert.equal(ctrlApprove.status, 401);
  const ctrlApproveBody = await ctrlApprove.json();
  assert.equal(ctrlApproveBody.reason, 'approver-unauthorized');

  const scoped = createOpsControllerTransport({ baseUrl: started.baseUrl, token: 'ctrl-scoped-token-0001', clientId: 'ctrl-scoped', hostId: 'h' });
  const scopedExec = await scoped.execute({
    ...proposeInput('cmd-scope-1', 'T-denied'),
    requestedBy: { role: 'Controller', clientId: 'ctrl-scoped', hostId: 'h' },
  });
  assert.equal(scopedExec.state, 'rejected');
  assert.equal(scopedExec.reason, 'task-not-authorized');
  assert.equal(mock.sessions.size, 0);

  const transport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' });
  const raw = (over = {}) => ({
    commandId: 'cmd-validation-1', kind: 'propose', target: { taskId: 'T-v' },
    payload: { goal: 'valid goal' }, expected: { attempt: null }, approvalId: null,
    requestedBy: { role: 'Controller', clientId: 'ctrl-1', hostId: 'mac-office' }, ...over,
  });
  assert.equal((await transport.execute(raw({ kind: 'shell' }))).reason, 'invalid-command-kind');
  assert.equal((await transport.execute(raw({ payload: { goal: 'g', cmd: 'rm -rf /' } }))).reason, 'payload-not-allowed');
  assert.equal((await transport.execute(raw({ payload: { goal: 'g'.repeat(2001) } }))).reason, 'payload-too-large');
  assert.equal((await transport.execute(raw({ expected: { attempt: null, revision: 'rev-1' }, commandId: 'cmd-validation-2' }))).reason, 'expected-revision-not-applicable');
  const spoof = await transport.execute(raw({ commandId: 'cmd-spoof-1', requestedBy: { role: 'Controller', clientId: 'ctrl-2', hostId: 'mac-office-2' } }));
  assert.equal(spoof.reason, 'identity-mismatch');
  assert.equal(mock.sessions.size, 0, 'rejected commands never create worker sessions');

  const sdk = makeSdk(transport, tempStore(t));
  const proposed = await sdk.submit(proposeInput('cmd-secret-propose', 'T-secret'));
  assert.equal(proposed.receipt.state, 'delivered');
  const view = await transport.taskView({ since: 0, limit: 20 });
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes(CTRL_TOKEN), false, 'controller token must not leak into view');
  assert.equal(serialized.includes(APPR_TOKEN), false, 'approver token must not leak into view');
  assert.equal(serialized.includes('leaseToken'), false, 'worker lease token must not leak into view');
});

test('R4 readonly task views: bounded GitHub/OPS views, explicit failures and no secret leakage', async (t) => {
  const githubIssues = [
    { number: 44, title: 'v0.3.15 R4 — isolated OPS', state: 'open', labels: [{ name: 'type:task' }, { name: 'priority:P1' }], updated_at: '2026-12-16T10:00:00Z', html_url: 'https://github.com/LY-AIOS/deepstack/issues/44', body: 'secret body text' },
    { number: 45, title: 'PR should be filtered', state: 'open', labels: [], updated_at: '2026-12-16T09:00:00Z', pull_request: { url: 'x' } },
    { number: 43, title: 'x'.repeat(300), state: 'closed', labels: [], updated_at: '2026-12-15T09:00:00Z' },
  ];
  const fakeGithubFetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/LY-AIOS\/deepstack\/issues\?/);
    assert.match(String(init.headers.authorization || ''), /^Bearer /);
    return new Response(JSON.stringify(githubIssues), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const gh = await fetchGitHubIssueView({ repo: 'LY-AIOS/deepstack', token: 'test-token-value', limit: 5, fetchImpl: fakeGithubFetch });
  assert.equal(gh.ok, true);
  assert.equal(gh.status, 'AVAILABLE');
  assert.equal(gh.items.length, 2);
  assert.equal(gh.items[0].id, '44');
  assert.equal(gh.items[0].body, undefined);
  assert.equal(gh.items[1].title.length, 160);
  assert.ok(gh.items[0].labels.length <= 5);
  assert.equal((await fetchGitHubIssueView({ repo: 'bad repo', fetchImpl: fakeGithubFetch })).reason, 'invalid-repository');
  const authFail = await fetchGitHubIssueView({ repo: 'LY-AIOS/deepstack', fetchImpl: async () => new Response('{}', { status: 401 }) });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.reason, 'auth-required');
  const rateLimited = await fetchGitHubIssueView({ repo: 'LY-AIOS/deepstack', fetchImpl: async () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) });
  assert.equal(rateLimited.reason, 'rate-limited');
  const netFail = await fetchGitHubIssueView({ repo: 'LY-AIOS/deepstack', fetchImpl: async () => { throw new Error('boom'); } });
  assert.equal(netFail.reason, 'network');
  assert.equal((await fetchOpsTaskView({ baseUrl: 'http://10.0.0.2:1', token: 't', clientId: 'c' })).reason, 'loopback-base-url-required');

  const repo = makeRepo();
  const mock = await startMockPiWeb();
  const authority = createIsolatedOpsAuthority({
    repoRoot: repo, piWebBaseUrl: mock.baseUrl,
    controllers: [{ token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' }],
    approvers: [{ token: APPR_TOKEN, clientId: 'approver-1', hostId: 'approver-host' }],
    observeGraceMs: 5, pollIntervalMs: 5, terminationTimeoutMs: 300,
  });
  const started = await authority.start();
  t.after(async () => { await authority.stop(); await mock.stop(); fs.rmSync(repo, { recursive: true, force: true }); });
  const transport = createOpsControllerTransport({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', hostId: 'mac-office' });
  const sdk = makeSdk(transport, tempStore(t));
  await sdk.submit(proposeInput('cmd-view-propose', 'T-view'));
  await sdk.submit(proposeInput('cmd-view-propose-2', 'T-view-2'));
  const opsView = await fetchOpsTaskView({ baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', limit: 1 });
  assert.equal(opsView.ok, true);
  assert.equal(opsView.items.length, 1);
  assert.equal(opsView.items[0].source, 'ops');
  assert.equal(opsView.items[0].title.length <= 160, true);
  assert.equal(JSON.stringify(opsView).includes(CTRL_TOKEN), false);
  const opsBad = await fetchOpsTaskView({ baseUrl: started.baseUrl, token: 'wrong-token-0000000000', clientId: 'ctrl-1' });
  assert.equal(opsBad.ok, false);
  assert.equal(opsBad.reason, 'auth-required');
  const collected = await collectReadonlyTaskViews({
    github: { repo: 'LY-AIOS/deepstack', token: 'test-token-value', fetchImpl: fakeGithubFetch },
    ops: { baseUrl: started.baseUrl, token: CTRL_TOKEN, clientId: 'ctrl-1', limit: 2 },
    limit: 2,
  });
  assert.equal(collected.limit, 2);
  assert.ok(collected.items.length <= 4);
  assert.equal(collected.sources.github.ok, true);
  assert.equal(collected.sources.ops.ok, true);
});

test('R5 P1-02 approval authenticity: local request alone cannot stop; remote mismatch/expiry/revocation/reuse rejected', async (t) => {
  const lab = await makeLab(t);
  lab.mock.hooks.abortClears = false;
  const prop = await lab.sdk.submit(proposeInput('cmd-appr-propose', 'T-appr'));
  assert.equal(prop.receipt.state, 'delivered');
  const session = [...lab.mock.sessions.values()][0];
  const requestApproval = async (approvalId, action = 'stop') => lab.sdk.recordApproval({
    approvalId, action, target: { taskId: 'T-appr', attempt: 1 }, approvedBy: 'human-admin',
  });
  const stopCmd = (commandId, approvalId) => ({
    commandId, kind: 'stop', target: { taskId: 'T-appr', attempt: 1 },
    payload: { reason: 'stop request' }, approvalId,
  });

  // Local request exists, remote approver never approved it.
  const reqLocalOnly = await requestApproval('apr-local-only');
  assert.equal(reqLocalOnly.approval.status, 'requested');
  const localOnly = await lab.sdk.submit(stopCmd('cmd-local-only', 'apr-local-only'));
  assert.equal(localOnly.receipt.state, 'rejected');
  assert.equal(localOnly.receipt.reason, 'approval-invalid');
  assert.equal(session.aborts, 0);

  // Remote approval exists but for a different action.
  await requestApproval('apr-wrong-action', 'stop');
  const wrongActionApproval = await approve(lab.baseUrl, { approvalId: 'apr-wrong-action', action: 'takeover', taskId: 'T-appr', attempt: 1 });
  assert.equal(wrongActionApproval.status, 200);
  const wrongAction = await lab.sdk.submit(stopCmd('cmd-wrong-action', 'apr-wrong-action'));
  assert.equal(wrongAction.receipt.reason, 'approval-invalid');

  // Remote approval exists but for a different attempt.
  await requestApproval('apr-wrong-attempt', 'stop');
  const wrongAttemptApproval = await approve(lab.baseUrl, { approvalId: 'apr-wrong-attempt', action: 'stop', taskId: 'T-appr', attempt: 2 });
  assert.equal(wrongAttemptApproval.status, 200);
  const wrongAttempt = await lab.sdk.submit(stopCmd('cmd-wrong-attempt', 'apr-wrong-attempt'));
  assert.equal(wrongAttempt.receipt.reason, 'approval-invalid');

  // Remote approval expired.
  await requestApproval('apr-expired', 'stop');
  const expiredApproval = await approve(lab.baseUrl, {
    approvalId: 'apr-expired', action: 'stop', taskId: 'T-appr', attempt: 1, expiresAt: '2020-01-01T00:00:00.000Z',
  });
  assert.equal(expiredApproval.status, 200);
  const expired = await lab.sdk.submit(stopCmd('cmd-expired', 'apr-expired'));
  assert.equal(expired.receipt.reason, 'approval-expired');

  // Remote approval revoked after being recorded.
  await requestApproval('apr-revoked', 'stop');
  const revokedApproval = await approve(lab.baseUrl, { approvalId: 'apr-revoked', action: 'stop', taskId: 'T-appr', attempt: 1 });
  assert.equal(revokedApproval.status, 200);
  const revoke = await fetch(`${lab.baseUrl}/v1/approvals/revoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${APPR_TOKEN}`, 'x-deepstack-client-id': 'approver-1', 'content-type': 'application/json' },
    body: JSON.stringify({ approvalId: 'apr-revoked' }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await revoke.json()).approval.revoked, true);
  const revoked = await lab.sdk.submit(stopCmd('cmd-revoked', 'apr-revoked'));
  assert.equal(revoked.receipt.reason, 'approval-revoked');

  // Remote approval is single-use even when the first attempt result is UNKNOWN.
  await requestApproval('apr-reuse', 'stop');
  const reuseApproval = await approve(lab.baseUrl, { approvalId: 'apr-reuse', action: 'stop', taskId: 'T-appr', attempt: 1 });
  assert.equal(reuseApproval.status, 200);
  const first = await lab.sdk.submit(stopCmd('cmd-reuse-1', 'apr-reuse'));
  assert.equal(first.receipt.state, 'unknown');
  assert.equal(session.aborts, 1, 'only the approved command reached termination');
  const second = await lab.sdk.submit(stopCmd('cmd-reuse-2', 'apr-reuse'));
  assert.equal(second.receipt.state, 'rejected');
  assert.equal(second.receipt.reason, 'approval-consumed');
  assert.equal(session.aborts, 1, 'reused approval must not terminate again');

  // Approver credentials cannot invoke controller execution routes.
  const approverExecute = await fetch(`${lab.baseUrl}/v1/execute`, {
    method: 'POST',
    headers: { authorization: `Bearer ${APPR_TOKEN}`, 'x-deepstack-client-id': 'approver-1', 'content-type': 'application/json' },
    body: JSON.stringify({ command: stopCmd('cmd-approver-exec', 'apr-reuse') }),
  });
  assert.equal(approverExecute.status, 401);
  assert.equal((await approverExecute.json()).reason, 'controller-unauthorized');
});
