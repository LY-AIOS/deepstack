import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';
import { createOpsPiWebGateway } from '../adapters/mcp-bridge/ops-piweb-gateway.mjs';

// R1 counterexamples for P0-01..P0-04.
// Every assertion here encodes a host-verified fact from @agegr/pi-web route source:
//   POST /api/agent/new        { cwd, type: 'prompt', message }  -> real dispatch
//   POST /api/agent/[id]       { type: 'prompt' | 'abort' | 'get_state' }
//   GET  /api/agent/[id]       { running }
// There is no pause command and no resume command: both must be declined, never faked.

function makeTempGitRepo(prefix = 'ds-r1-') {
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
  const state = { sent: [], newBody: null, running: !!opts.stillRunning, aborted: 0 };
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
        state.newBody = body;
        return json(200, { success: true, sessionId: 'pw-s1', model: { provider: 'mock', modelId: 'm1' } });
      }
      if (req.url === '/api/agent/pw-s1' && req.method === 'POST') {
        state.sent.push(body);
        if (body?.type === 'prompt') {
          if (opts.promptFails) return json(500, { error: 'boom', code: 'prompt_rejected', accepted: false });
          state.running = true;
          return json(200, { success: true, data: { queued: false } });
        }
        if (body?.type === 'abort') {
          state.aborted += 1;
          if (opts.abortFails) return json(500, { error: 'abort failed' });
          if (!opts.stillRunning) state.running = false;
          return json(200, { success: true, data: null });
        }
        return json(200, { success: true, data: {} });
      }
      if (req.url?.startsWith('/api/agent/pw-s1?') && req.method === 'GET') {
        // pi-web answers { running: true } for any live wrapper; the run state is inside get_state.
        return json(200, { running: true, state: { isStreaming: state.running, isPromptRunning: state.running } });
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

async function harness(opts = {}) {
  const repo = makeTempGitRepo();
  const stub = await makeStub(opts);
  const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo, env: cleanGitEnv() }).stdout.trim();
  const gateway = createOpsPiWebGateway({
    repoRoot: repo,
    piWebBaseUrl: `http://127.0.0.1:${stub.port}`,
    clients: {
      tokWorker: { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
      tokReviewer: { hostId: 'minimax', clientId: 'reviewer-1', role: 'Reviewer' },
      tokPeer: { hostId: 'antigravity', clientId: 'peer-9', role: 'Reviewer' },
    },
    grants: {
      gWorker: { repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
      gReviewer: { repo, clientId: 'reviewer-1', allowedTools: ['review_submit'] },
      gPeerReview: { repo, clientId: 'peer-9', allowedTools: ['review_submit'] },
    },
  });
  const gw = await gateway.start();
  const call = (tool, extra, token = 'tokWorker') =>
    gateway.handleToolCall({ tool, requestId: extra.requestId || `req-${Math.random().toString(16).slice(2)}`, ...extra }, {
      hostId: token === 'tokReviewer' ? 'minimax' : token === 'tokPeer' ? 'antigravity' : 'zcode',
      clientId: token === 'tokReviewer' ? 'reviewer-1' : token === 'tokPeer' ? 'peer-9' : 'worker-1',
      role: token === 'tokWorker' ? 'Worker' : 'Reviewer',
    });
  return {
    repo, head, stub, gw, call, gateway,
    submit: (extra = {}) => call('task_submit', { authorization: { grantId: 'gWorker' }, taskId: 'task-r1', ...extra }),
    teardown: async () => {
      await gateway.stop().catch(() => {});
      await new Promise((resolve) => stub.server.close(resolve));
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

test('P0-01 task_submit must actually send the prompt before reporting running', async () => {
  const h = await harness();
  try {
    const res = await h.submit({ prompt: 'inspect the failing test' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.promptDispatched, true, 'prompt dispatch must be reported');
    assert.equal(res.body.lifecyclePhase, 'running');
    const promptPosts = h.stub.state.sent.filter((b) => b?.type === 'prompt');
    assert.equal(promptPosts.length, 1, 'exactly one real prompt POST to the pi-web session');
    assert.deepEqual(promptPosts[0], { type: 'prompt', message: 'inspect the failing test' });
  } finally {
    await h.teardown();
  }
});

test('P0-01 a task with no prompt, or a rejected prompt, is never marked running', async () => {
  const noPrompt = await harness();
  try {
    const res = await noPrompt.submit({});
    assert.notEqual(res.body.lifecyclePhase, 'running', 'no prompt was sent, so it cannot be running');
    assert.equal(res.body.promptDispatched, false);
    assert.equal(noPrompt.stub.state.sent.filter((b) => b?.type === 'prompt').length, 0);
  } finally {
    await noPrompt.teardown();
  }

  const rejected = await harness({ promptFails: true });
  try {
    const res = await rejected.submit({ prompt: 'do the thing' });
    assert.notEqual(res.status, 200, 'a rejected prompt is not a successful dispatch');
    assert.notEqual(res.body.lifecyclePhase, 'running');
  } finally {
    await rejected.teardown();
  }
});

test('P0-02 task_message builds the host command itself and rejects client injection', async () => {
  const h = await harness();
  try {
    await h.submit({ prompt: 'start' });

    const msgBase = { taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gWorker' } };
    const inject = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-inj', ...msgBase, message: 'hi', command: { type: 'exec', cmd: 'rm -rf /' } },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(inject.status, 200, 'client-supplied host commands must be rejected');
    assert.equal(h.stub.state.sent.filter((b) => b?.type === 'exec').length, 0);

    const ok = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-msg-ok', ...msgBase, message: '  look at src/a.mjs  ' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    const prompts = h.stub.state.sent.filter((b) => b?.type === 'prompt');
    assert.deepEqual(prompts[prompts.length - 1], { type: 'prompt', message: 'look at src/a.mjs' });

    const missingAttempt = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-no-attempt', taskId: 'task-r1', authorization: { grantId: 'gWorker' }, message: 'x' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(missingAttempt.status, 200, 'a message without attempt must be rejected');

    const staleAttempt = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-stale', ...msgBase, attempt: 7, message: 'x' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.equal(staleAttempt.status, 409);

    const empty = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-empty', ...msgBase, message: '   ' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.equal(empty.status, 400);

    const unknown = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-unknown', taskId: 'task-nope', attempt: 1, authorization: { grantId: 'gWorker' }, message: 'x' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.equal(unknown.status, 404);
  } finally {
    await h.teardown();
  }
});

test('P0-02 a host-rejected message never reports success', async () => {
  const h = await harness({ promptFails: true });
  try {
    await h.submit({ prompt: 'start' }).catch(() => {});
    const res = await h.gateway.handleToolCall(
      { tool: 'task_message', requestId: 'req-rej', taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gWorker' }, message: 'x' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(res.status, 200);
    assert.notEqual(res.body.ok, true);
  } finally {
    await h.teardown();
  }
});

test('P0-03 pause/stop/resume states come from the host, never from the request', async () => {
  const h = await harness();
  try {
    await h.submit({ prompt: 'start' });
    const base = { taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gWorker' } };

    const pause = await h.gateway.handleToolCall(
      { tool: 'task_control', requestId: 'req-pause', ...base, action: 'pause' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(pause.status, 200, 'pi-web has no pause command: it must be declined');
    assert.notEqual(pause.body.lifecyclePhase, 'stopped');

    const resume = await h.gateway.handleToolCall(
      { tool: 'task_control', requestId: 'req-resume', ...base, action: 'resume' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(resume.status, 200, 'resume without a real host续行 must be declined');

    const stop = await h.gateway.handleToolCall(
      { tool: 'task_control', requestId: 'req-stop', ...base, action: 'stop' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    assert.equal(stop.body.lifecyclePhase, 'stopped');
    assert.ok(h.stub.state.aborted >= 1, 'stop must send a real abort');
  } finally {
    await h.teardown();
  }
});

test('P0-03 a failed or unconfirmed stop is UNKNOWN with a reconciliation entry', async () => {
  const failing = await harness({ abortFails: true });
  try {
    await failing.submit({ prompt: 'start' });
    const res = await failing.gateway.handleToolCall(
      { tool: 'task_control', requestId: 'req-stop-fail', taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gWorker' }, action: 'stop' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(res.body.lifecyclePhase, 'stopped', 'a failed abort is not a stop');
    assert.equal(res.body.lifecyclePhase !== 'stopped', true);
    assert.ok(res.body.lifecyclePhase === 'unknown' || res.body.lifecyclePhase === 'blocked', 'unknown/blocked phase');
    assert.notEqual(res.status, 200);
    assert.ok(res.body.reconciliation, 'must offer a reconciliation entry');
  } finally {
    await failing.teardown();
  }

  const still = await harness({ stillRunning: true });
  try {
    await still.submit({ prompt: 'start' });
    const res = await still.gateway.handleToolCall(
      { tool: 'task_control', requestId: 'req-stop-still', taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gWorker' }, action: 'stop' },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(res.body.lifecyclePhase, 'stopped', 'still running after abort is not stopped');
  } finally {
    await still.teardown();
  }
});

test('P0-04 review_submit fails closed without verdict, evidence and a real separate reviewer', async () => {
  const h = await harness();
  try {
    await h.submit({ prompt: 'start' });
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: h.repo, env: cleanGitEnv() }).stdout.trim();
    const base = { taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gReviewer' }, candidateSha: head };
    const reviewer = { hostId: 'minimax', clientId: 'reviewer-1', role: 'Reviewer' };

    const noVerdict = await h.gateway.handleToolCall({ tool: 'review_submit', requestId: 'rv-1', ...base }, reviewer);
    assert.equal(noVerdict.status, 400, 'a missing verdict must be rejected, never defaulted to PASS');

    const noEvidence = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-2', ...base, reviewStatus: 'PASS' },
      reviewer,
    );
    assert.equal(noEvidence.status, 400, 'PASS without evidence must be rejected');

    const noCandidate = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-2b', taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gReviewer' }, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'sess-peer', evidenceRefs: ['x'] } },
      reviewer,
    );
    assert.equal(noCandidate.status, 400, 'R2-01B: a missing candidate identity must be rejected, never defaulted to HEAD');

    const staleAttempt = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-3', ...base, attempt: 9, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'sess-peer', evidenceRefs: ['x'] } },
      reviewer,
    );
    assert.equal(staleAttempt.status, 409);

    const wrongSha = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-4', taskId: 'task-r1', attempt: 1, authorization: { grantId: 'gReviewer' }, candidateSha: 'deadbeef', reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'sess-peer', evidenceRefs: ['x'] } },
      reviewer,
    );
    assert.equal(wrongSha.status, 409, 'a review bound to another candidate must be rejected');

    const selfReview = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-5', ...base, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'pw-s1', evidenceRefs: ['x'] } },
      reviewer,
    );
    assert.equal(selfReview.status, 403, 'the executor session reviewing itself is not independent');

    const workerAsReviewer = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-6', ...base, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'sess-peer', evidenceRefs: ['x'] } },
      { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
    );
    assert.notEqual(workerAsReviewer.status, 200, 'a Worker identity cannot submit a review');

    const good = await h.gateway.handleToolCall(
      { tool: 'review_submit', requestId: 'rv-7', ...base, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'sess-peer', evidenceRefs: ['node --test tests/r1-bridge-p0.test.mjs'] } },
      reviewer,
    );
    assert.equal(good.status, 200, JSON.stringify(good.body));
    // R2-01B: envelope vocabulary + caller-declared trust labels, candidate tree bound.
    assert.equal(good.body.review.independence, 'separate-session');
    assert.equal(good.body.review.identityTrust, 'caller-declared', 'identity stays caller-declared, never an upgraded trust label');
    assert.match(good.body.review.candidateTree, /^[0-9a-f]{40}$/, 'the review record binds the candidate tree');
    assert.equal(good.body.review.candidateSha, head);
    assert.equal(good.body.formalAcceptanceGranted, false);
  } finally {
    await h.teardown();
  }
});
