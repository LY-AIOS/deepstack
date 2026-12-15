import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';
import { createOpsPiWebGateway } from '../adapters/mcp-bridge/ops-piweb-gateway.mjs';

// R2-01D counterexamples for the §2D Bridge lifecycle & idempotency verification.
// Existing coverage kept as-is: P0-01..04 (dispatch/stop/review fail-closed), P1-01 (advisor
// budget survives restart), P1-02 (idempotency key binding), P1-10 (corrupt snapshot preserved).
// This file adds the §2D gaps that were not yet counterexampled:
//   - a replayed write with a "lost" receipt returns the cached receipt, never re-dispatches (2),
//   - a restart preserves the dispatch receipt + lifecycle and re-query reflects persisted state (3+4),
//   - concurrent identical write requests cannot mint a second authoritative envelope (1),
//   - a host session with no dispatched prompt is never 'running', before or after restart (6).
// Invariant under test: the bridge snapshot is a receipt/recovery store, never a second task
// authority. The Task Envelope on disk is the only authority; a crash-retry or a concurrent
// replay can never create a second or conflicting envelope. The envelope also gates host dispatch:
// a replayed task_submit never mints a second pi-web session or re-dispatches the prompt — it
// returns the existing state, or fails closed as unconfirmed when the gateway cannot confirm it.

const WORKER = { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' };

function makeTempGitRepo(prefix = 'ds-r2-01d-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(spawnGit(['init', '-q'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'test@example.invalid'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'tester'], { cwd: dir }).status, 0);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  assert.equal(spawnGit(['add', '.'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir }).status, 0);
  return dir;
}

async function makeStub(opts = {}) {
  const state = { sent: [], newBody: null, running: !!opts.stillRunning, aborted: 0, newCount: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/api/agent/new' && req.method === 'POST') {
        state.newCount += 1;
        state.newBody = body;
        return json(200, { success: true, sessionId: 'pw-s1', model: { provider: 'mock', modelId: 'm1' } });
      }
      if (req.url === '/api/agent/pw-s1' && req.method === 'POST') {
        state.sent.push(body);
        if (body?.type === 'prompt') {
          state.running = true;
          return json(200, { success: true, data: { queued: false } });
        }
        if (body?.type === 'abort') {
          state.aborted += 1;
          if (!opts.stillRunning) state.running = false;
          return json(200, { success: true, data: null });
        }
        return json(200, { success: true, data: {} });
      }
      if (req.url?.startsWith('/api/agent/pw-s1?') && req.method === 'GET') {
        return json(200, { running: state.running, state: { isStreaming: state.running, isPromptRunning: state.running } });
      }
      if (req.url?.startsWith('/api/agent/pw-s1/lease')) return json(200, { success: true, running: state.running });
      if (req.url?.startsWith('/api/agent/pw-s1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end();
        return;
      }
      return json(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, port: server.address().port };
}

function makeGateway(repo, port) {
  return createOpsPiWebGateway({
    repoRoot: repo,
    piWebBaseUrl: `http://127.0.0.1:${port}`,
    clients: { tokWorker: { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' } },
    grants: { gWorker: { repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] } },
  });
}

async function harness(opts = {}) {
  const repo = makeTempGitRepo();
  const stub = await makeStub(opts);
  const gateway = makeGateway(repo, stub.port);
  await gateway.start();
  return {
    repo, stub, gateway,
    teardown: async () => {
      await gateway.stop().catch(() => {});
      await new Promise((resolve) => stub.server.close(resolve));
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

function callOn(gateway, tool, extra) {
  return gateway.handleToolCall(
    { tool, requestId: extra.requestId || `req-${Math.random().toString(16).slice(2)}`, ...extra },
    WORKER,
  );
}

function envelopeIds(repo) {
  const root = path.join(repo, '.git', 'deepstack', 'envelopes');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((name) => {
    try { return fs.statSync(path.join(root, name)).isDirectory(); } catch { return false; }
  });
}

const submitBody = (requestId, extra = {}) => ({
  requestId,
  taskId: 'task-r1',
  prompt: 'do the thing',
  authorization: { grantId: 'gWorker' },
  ...extra,
});

test('R2-01D a replayed write returns the cached receipt instead of re-dispatching', async () => {
  const h = await harness();
  try {
    const first = await callOn(h.gateway, 'task_submit', submitBody('req-replay-1'));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.deduplicated, false);
    const dispatchesAfterFirst = h.stub.state.sent.length;
    assert.ok(dispatchesAfterFirst >= 1, 'the first submit must dispatch the prompt once');

    const replay = await callOn(h.gateway, 'task_submit', submitBody('req-replay-1'));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true, 'a replay must return the cached receipt');
    assert.equal(h.stub.state.sent.length, dispatchesAfterFirst, 'a replay must not re-dispatch to the host');

    // A replay with different content under the same requestId is a conflict, not a silent overwrite.
    const conflict = await callOn(h.gateway, 'task_submit', submitBody('req-replay-1', { prompt: 'a different instruction' }));
    assert.equal(conflict.status, 409, 'same requestId with different content must conflict');
    assert.match(String(conflict.body.reason), /idempotency-key-conflict/);
  } finally {
    await h.teardown();
  }
});

test('R2-01D a restart preserves the dispatch receipt and lifecycle; re-query reflects persisted state', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const first = await callOn(h.gateway, 'task_submit', submitBody('req-rst'));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.lifecyclePhase, 'running');

    await h.gateway.stop();
    restarted = makeGateway(h.repo, h.stub.port);
    await restarted.start();

    const status = await callOn(restarted, 'task_status', { requestId: 'q-rst', taskId: 'task-r1' });
    assert.equal(status.status, 200, 'a restarted gateway must still know the dispatched task');
    assert.equal(status.body.lifecyclePhase, 'running', 'lifecycle must survive the restart from the snapshot');
    assert.equal(status.body.sse, 'idle', 'no SSE watch survives a restart');

    const replay = await callOn(restarted, 'task_submit', submitBody('req-rst'));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true, 'the dispatch receipt must survive the restart');
    assert.equal(h.stub.state.sent.length, 1, 'the post-restart replay must not re-dispatch');

    assert.deepEqual(envelopeIds(h.repo), ['task-r1'], 'exactly one authoritative envelope');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R2-01D concurrent identical writes dispatch the prompt at most once', async () => {
  const h = await harness();
  try {
    const results = await Promise.allSettled([
      callOn(h.gateway, 'task_submit', submitBody('req-conc')),
      callOn(h.gateway, 'task_submit', submitBody('req-conc')),
    ]);
    assert.equal(envelopeIds(h.repo).length, 1, 'concurrent identical writes must not create a second envelope');
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const ok = fulfilled.filter((r) => r.value.status === 200);
    assert.ok(ok.length >= 1, 'at least one concurrent write must succeed');
    for (const r of fulfilled) {
      assert.ok(r.value.status === 200 || r.value.status === 409, `unexpected status ${r.value.status}`);
    }
    // §2D: the envelope lock makes exactly one caller the dispatcher; the concurrent duplicate sees
    // replayed:true and is refused a second host dispatch. It fails closed (unconfirmed) instead of
    // re-executing, so the host receives the prompt exactly once.
    assert.equal(h.stub.state.sent.length, 1, 'a concurrent duplicate must not re-dispatch the prompt');
    assert.equal(h.stub.state.newCount, 1, 'a concurrent duplicate must not create a second host session');
  } finally {
    await h.teardown();
  }
});

test('R2-01D a crash that loses the receipt fails closed as unconfirmed and never re-dispatches', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const first = await callOn(h.gateway, 'task_submit', submitBody('req-crash'));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(h.stub.state.sent.length, 1, 'the first submit dispatches the prompt once');

    // Simulate the §2D crash window: the external operations (envelope, session, prompt) happened,
    // but the receipt snapshot was never persisted. Removing bridge-state.json leaves the envelope +
    // bridge-session.json on disk with no receipt — the recoverable-but-unconfirmed state.
    fs.rmSync(path.join(h.repo, '.git', 'deepstack', 'bridge-state.json'), { force: true });
    await h.gateway.stop();
    restarted = makeGateway(h.repo, h.stub.port);
    await restarted.start();

    const replay = await callOn(restarted, 'task_submit', submitBody('req-crash'));
    // The authority invariant holds: the identical replay is an idempotent envelope replay, never a second envelope.
    assert.deepEqual(envelopeIds(h.repo), ['task-r1'], 'a crash-retry must not mint a second envelope');
    assert.equal(replay.status, 409, 'a crash-replay with a lost receipt must fail closed, not re-dispatch');
    assert.equal(replay.body.reason, 'task-already-dispatched-unconfirmed');
    assert.ok(replay.body.reconciliation, 'the unconfirmed response must carry a reconciliation hint');
    // §2D: with the receipt lost the bridge cannot confirm whether the prior attempt already dispatched,
    // so it must NOT re-dispatch. It fails closed as unconfirmed and points the caller at reconciliation.
    assert.equal(h.stub.state.sent.length, 1, 'a crash-replay must not re-dispatch the prompt');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R2-01D normal host completion is never fabricated as a terminal phase by the bridge', async () => {
  const h = await harness();
  try {
    const res = await callOn(h.gateway, 'task_submit', submitBody('req-done'));
    assert.equal(res.body.lifecyclePhase, 'running');
    // The host SSE stream carries raw events; even when it ends the bridge records evidence but
    // must NOT infer a terminal phase. Formal acceptance is OPS/review-side, never bridge-invented.
    const status = await callOn(h.gateway, 'task_status', { requestId: 'q-done', taskId: 'task-r1' });
    assert.equal(status.status, 200);
    assert.equal(status.body.lifecyclePhase, 'running', 'the bridge must not fabricate completion from host activity');
    assert.ok(status.body.validLifecyclePhases.includes('formally_accepted'), 'formal acceptance is the acceptance terminal and is OPS-side');
    for (const informal of ['completed', 'succeeded', 'terminal', 'finished']) {
      assert.ok(!status.body.validLifecyclePhases.includes(informal), 'no informal completion phase may exist: ' + informal);
    }
  } finally {
    await h.teardown();
  }
});

test('R2-01D a session with no dispatched prompt is never running, before or after restart', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const res = await callOn(h.gateway, 'task_submit', {
      requestId: 'req-noprompt', taskId: 'task-np', authorization: { grantId: 'gWorker' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.lifecyclePhase, 'dispatched', 'a session without a prompt is not running');
    assert.equal(res.body.promptDispatched, false);

    await h.gateway.stop();
    restarted = makeGateway(h.repo, h.stub.port);
    await restarted.start();
    const status = await callOn(restarted, 'task_status', { requestId: 'q-np', taskId: 'task-np' });
    assert.equal(status.status, 200);
    assert.equal(status.body.lifecyclePhase, 'dispatched', 'restart must not upgrade an undispatched session to running');
    assert.equal(status.body.sse, 'idle');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

// A real host (ZCode over MCP stdio) serialised cursor 0 as the string "0" and got a 400
// invalid-event-cursor, because the integer check ran before anything normalised the field.
test('numeric fields arriving as strings are normalised, not rejected', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-gw-num-'));
  const git = (args) => spawnGit(args, { cwd: dir, env: cleanGitEnv() });
  git(['init']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git(['add', '.']);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init']);

  const gateway = createOpsPiWebGateway({
    repoRoot: dir,
    piWebBaseUrl: 'http://127.0.0.1:8787',
    clients: { t: { clientId: 'c', hostId: 'h' } },
  });
  const client = { clientId: 'c', hostId: 'h' };
  try {
    // "0" must pass validation; the task is unknown, so the correct answer is 404, not 400.
    const asString = await gateway.handleToolCall({ tool: 'events_poll', requestId: 'probe-str', taskId: 'missing', cursor: '0' }, client);
    assert.equal(asString.status, 404, 'a stringified cursor must reach the handler');
    assert.match(String(asString.body.reason), /^unknown-task/, 'the cursor itself must not be the reason');

    const asNumber = await gateway.handleToolCall({ tool: 'events_poll', requestId: 'probe-num', taskId: 'missing', cursor: 0 }, client);
    assert.equal(asNumber.status, 404);

    // Garbage must still be refused.
    for (const bad of ['1.5', '-1', '', 'abc']) {
      const refused = await gateway.handleToolCall({ tool: 'events_poll', requestId: `probe-bad-${bad}`, taskId: 'missing', cursor: bad }, client);
      assert.equal(refused.status, 400, `cursor ${JSON.stringify(bad)} must be rejected`);
      assert.equal(refused.body.reason, 'invalid-event-cursor');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The standalone launcher (adapters/mcp-bridge/serve-gateway.mjs) needs a stable URL for a
// host's MCP entry, so start() must honour an explicit port while keeping the ephemeral
// default that every other caller relies on.
test('gateway start binds an explicit port and keeps port 0 ephemeral', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-gw-port-'));
  const git = (args) => spawnGit(args, { cwd: dir, env: cleanGitEnv() });
  git(['init']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git(['add', '.']);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'init']);

  const ephemeral = createOpsPiWebGateway({
    repoRoot: dir,
    piWebBaseUrl: 'http://127.0.0.1:8787',
    clients: { t: { clientId: 'c', hostId: 'h' } },
  });
  const first = await ephemeral.start();
  assert.ok(first.port > 0, 'the default start still yields a real ephemeral port');
  await ephemeral.stop();

  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const wantedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const fixed = createOpsPiWebGateway({
    repoRoot: dir,
    piWebBaseUrl: 'http://127.0.0.1:8787',
    clients: { t: { clientId: 'c', hostId: 'h' } },
  });
  try {
    const bound = await fixed.start({ port: wantedPort });
    assert.equal(bound.port, wantedPort, 'an explicit port must be honoured, not replaced by an ephemeral one');
    assert.equal(bound.baseUrl, `http://127.0.0.1:${wantedPort}`);
  } finally {
    await fixed.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
