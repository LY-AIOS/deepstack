import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';
import { createOpsPiWebGateway } from '../adapters/mcp-bridge/ops-piweb-gateway.mjs';
import { reconcileBridgeEvents } from '../lib/agent-bridge.mjs';
import { collectWorkbenchRuntimeSnapshotAsync } from '../extensions/deepstack-pi/lib/workbench-state.js';

// R1 counterexamples for the remaining §6 P1 items.
// Mapping: P1-01 advisor budget persistence, P1-02 idempotency binding,
// P1-04 event reconciliation (intra-batch dupes/gaps/retention),
// P1-05 SSE disconnect visibility + bounded reconnect, P1-06 advisor answer is a write,
// P1-07 advisor answer bound to the exact pending request + answerer identity,
// P1-08 workbench evidence bound to task/candidate, P1-09 host-call timeout,
// P1-10 corrupt snapshot preservation.

function makeTempGitRepo(prefix = 'ds-p1-') {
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
  const state = { sent: [], sseConnections: 0 };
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
        return json(200, { success: true, sessionId: 'pw-s1', model: { provider: 'mock', modelId: 'm1' } });
      }
      if (req.url === '/api/agent/pw-s1' && req.method === 'POST') {
        state.sent.push(body);
        if (body?.type === 'prompt') {
          if (opts.hangPrompt) {
            // Never answer; the socket is destroyed later so a hung test cannot wedge the run.
            setTimeout(() => res.destroy(), opts.hangPromptAfterMs || 2500).unref?.();
            return;
          }
          return json(200, { success: true, data: { queued: false } });
        }
        return json(200, { success: true, data: {} });
      }
      if (req.url?.startsWith('/api/agent/pw-s1?') && req.method === 'GET') {
        return json(200, { running: true, state: { isStreaming: true, isPromptRunning: true } });
      }
      if (req.url?.startsWith('/api/agent/pw-s1/lease')) return json(200, { success: true, running: true });
      if (req.url?.startsWith('/api/agent/pw-s1/events')) {
        state.sseConnections += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (state.sseConnections === 1) res.write('data: first-event\n\n');
        // Every connection ends immediately: the gateway must react, not silently swallow it.
        res.end();
        return;
      }
      return json(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, port: server.address().port };
}

const CLIENTS = {
  tokWorker: { hostId: 'zcode', clientId: 'worker-1', role: 'Worker' },
  tokWorker2: { hostId: 'zcode-2', clientId: 'worker-2', role: 'Worker' },
  tokAdvisor: { hostId: 'advisor-host', clientId: 'advisor-1', role: 'Advisor' },
  tokReviewer: { hostId: 'minimax', clientId: 'reviewer-1', role: 'Reviewer' },
};

function clientFor(token) {
  const c = CLIENTS[token];
  return { hostId: c.hostId, clientId: c.clientId, role: c.role };
}

async function harness(opts = {}) {
  const repo = makeTempGitRepo();
  const stub = await makeStub(opts.stub || {});
  const gateway = createOpsPiWebGateway({
    repoRoot: repo,
    piWebBaseUrl: `http://127.0.0.1:${stub.port}`,
    clients: CLIENTS,
    grants: {
      gWorker: { repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
      gWorker2: { repo, clientId: 'worker-2', allowedTools: ['task_submit'] },
      gWorkerAdvisor: { repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
      gAdvisor: { repo, clientId: 'advisor-1', allowedTools: ['advisor_consult'] },
      gReviewer: { repo, clientId: 'reviewer-1', allowedTools: ['review_submit'] },
    },
    ...(opts.gateway || {}),
  });
  const gw = await gateway.start();
  const call = (tool, extra, token = 'tokWorker') =>
    gateway.handleToolCall({ tool, requestId: extra.requestId || `req-${Math.random().toString(16).slice(2)}`, ...extra }, clientFor(token));
  return {
    repo, stub, gw, call, gateway,
    dsDir: path.join(repo, '.git', 'deepstack'),
    teardown: async () => {
      await gateway.stop().catch(() => {});
      stub.server.closeAllConnections?.();
      await new Promise((resolve) => stub.server.close(resolve));
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 40 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- P1-04
test('P1-04 events_poll reconciliation deduplicates intra-batch duplicates, reports gaps and retention', () => {
  const dup = reconcileBridgeEvents([{ seq: 2, type: 'a' }, { seq: 2, type: 'b' }], { lastSeq: 0, currentAttempt: null });
  assert.equal(dup.accepted.length, 1, 'the same seq twice in one batch must be accepted once');
  assert.equal(dup.accepted[0].type, 'a');
  assert.ok(dup.ignored.some((i) => i.seq === 2 && /duplicate/.test(i.reason)), 'second copy must be ignored as duplicate');

  const gap = reconcileBridgeEvents([{ seq: 5, type: 'x' }], { lastSeq: 0, currentAttempt: null });
  assert.deepEqual(gap.gaps, [{ from: 1, to: 4 }], 'missing seq range must be reported, not silently skipped');

  const beyond = reconcileBridgeEvents([{ seq: 5, type: 'x' }], { lastSeq: 99, currentAttempt: null });
  assert.equal(beyond.cursorBeyondRetention, true, 'a cursor past the retained window must be flagged');

  const fresh = reconcileBridgeEvents([{ seq: 5, type: 'x' }], { lastSeq: 5, currentAttempt: null });
  assert.equal(fresh.cursorBeyondRetention, false);
  assert.deepEqual(fresh.gaps || [], []);
});

// ---------------------------------------------------------------- P1-02
test('P1-02 idempotency key is bound to caller, task, attempt and content', async () => {
  const h = await harness();
  try {
    const r1 = await h.call('task_submit', { requestId: 'idem-1', taskId: 'task-idem', prompt: 'p1', authorization: { grantId: 'gWorker' } });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));

    // Same requestId, different caller: must NOT replay the other caller's receipt.
    const r2 = await h.call('task_submit', { requestId: 'idem-1', taskId: 'task-idem', prompt: 'p1', authorization: { grantId: 'gWorker2' } }, 'tokWorker2');
    assert.equal(r2.status, 409, 'cross-caller replay of an idempotency key must conflict');
    assert.equal(r2.body.reason, 'idempotency-key-conflict');

    // Same caller, same key, different content: must NOT silently return the old receipt.
    const r3 = await h.call('task_submit', { requestId: 'idem-1', taskId: 'task-idem', prompt: 'DIFFERENT', authorization: { grantId: 'gWorker' } });
    assert.equal(r3.status, 409, 'content mismatch on the same key must conflict');

    // Identical replay still deduplicates and does not re-dispatch.
    const r4 = await h.call('task_submit', { requestId: 'idem-1', taskId: 'task-idem', prompt: 'p1', authorization: { grantId: 'gWorker' } });
    assert.equal(r4.status, 200);
    assert.equal(r4.body.deduplicated, true);
    assert.equal(r4.body.taskId, 'task-idem');
    assert.equal(h.stub.state.sent.filter((b) => b?.type === 'prompt').length, 1, 'exactly one real prompt reached the host');
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-06 + P1-07
test('P1-06 an advisor answer without a grant is an unauthorized write', async () => {
  const h = await harness();
  try {
    const res = await h.call('advisor_consult', { requestId: 'adv-nogrant', taskId: 'task-adv-x', response: { recommendation: 'do X' } });
    assert.ok(res.status >= 400, 'answering an advisor request mutates state and must be authorized');
    assert.equal(res.body.ok, false);
    // A grant that does not allow advisor_consult must not authorize the answer either.
    const res2 = await h.call('advisor_consult', { requestId: 'adv-wronggrant', taskId: 'task-adv-y', response: { recommendation: 'do X' }, authorization: { grantId: 'gWorker' } });
    assert.equal(res2.status, 403);
  } finally {
    await h.teardown();
  }
});

test('P1-07 an advisor answer binds the exact pending request and records the real answerer', async () => {
  const h = await harness();
  try {
    fs.mkdirSync(h.dsDir, { recursive: true });
    fs.writeFileSync(path.join(h.dsDir, 'bridge-requests.json'), JSON.stringify({
      schema: 1,
      requests: [
        { id: 'adv-real', kind: 'advisor_consult', status: 'PENDING_ADVISOR', taskId: null },
        { id: 'adv-done', kind: 'advisor_consult', status: 'ANSWERED', taskId: null },
        { id: 'adv-other', kind: 'advisor_consult', status: 'PENDING_ADVISOR', taskId: 'task-other' },
      ],
    }), 'utf8');
    const answer = (extra, token = 'tokAdvisor') =>
      h.call('advisor_consult', { requestId: extra.requestId, taskId: extra.taskId, bridgeRequestId: extra.bridgeRequestId, response: { recommendation: 'rec' }, authorization: { grantId: 'gAdvisor' }, ...extra }, token);

    // Missing bridgeRequestId: the old task-wide fallback must be gone.
    const a0 = await answer({ requestId: 'av0', taskId: 'task-a0' });
    assert.equal(a0.status, 400, 'an answer must name the pending request it answers');
    assert.equal(a0.body.reason, 'missing-bridge-request-id');

    // Unknown id: no fallback to "any pending request of the task".
    const a1 = await answer({ requestId: 'av1', taskId: 'task-a1', bridgeRequestId: 'adv-nope' });
    assert.equal(a1.status, 404);

    // Already-answered id: 409, never re-answer.
    const a2 = await answer({ requestId: 'av2', taskId: 'task-a2', bridgeRequestId: 'adv-done' });
    assert.equal(a2.status, 409);
    assert.match(a2.body.reason, /not-pending/);

    // Id bound to another task: conflict.
    const a3 = await answer({ requestId: 'av3', taskId: 'task-mine', bridgeRequestId: 'adv-other' });
    assert.equal(a3.status, 409);

    // Correct binding: accepted, answerer identity recorded in full.
    const a4 = await answer({ requestId: 'av4', taskId: 'task-a4', bridgeRequestId: 'adv-real' });
    assert.equal(a4.status, 200, JSON.stringify(a4.body));
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    const item = file.requests.find((r) => r.id === 'adv-real');
    assert.equal(item.status, 'ANSWERED');
    assert.equal(item.answeredBy?.clientId, 'advisor-1');
    assert.equal(item.answeredBy?.hostId, 'advisor-host');
    // The untouched pending entry stays pending.
    assert.equal(file.requests.find((r) => r.id === 'adv-other').status, 'PENDING_ADVISOR');
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-01
test('P1-01 the advisor call budget survives a gateway restart', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const submitted = await h.call('task_submit', { requestId: 'bud-sub', taskId: 'task-bud', prompt: 'go', authorization: { grantId: 'gWorker' } });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = {
      taskId: 'task-bud',
      attempt: submitted.body.attempt,
      sessionId: submitted.body.sessionId,
      question: 'q',
      authorization: { grantId: 'gWorkerAdvisor' },
    };
    for (let i = 0; i < 3; i += 1) {
      const res = await h.call('advisor_consult', { requestId: `bud-${i}`, ...base });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.queued, true);
      assert.equal(typeof res.body.bridgeRequestId, 'string');
    }
    const exhausted = await h.call('advisor_consult', { requestId: 'bud-x', ...base });
    assert.equal(exhausted.status, 403, 'budget must be exhausted inside one instance');

    await h.gateway.stop();
    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: `http://127.0.0.1:${h.stub.port}`,
      clients: CLIENTS,
      grants: {
        gWorker: { repo: h.repo, clientId: 'worker-1', allowedTools: ['task_submit'] },
        gWorkerAdvisor: { repo: h.repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
      },
    });
    await restarted.start();
    const afterRestart = await restarted.handleToolCall(
      { tool: 'advisor_consult', requestId: 'bud-y', ...base },
      clientFor('tokWorker'),
    );
    assert.equal(afterRestart.status, 403, 'a restart must not reset the advisor budget');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-05
test('P1-05 an SSE disconnect is visible and reconnects with a bounded retry', async () => {
  const h = await harness({ gateway: { sseRetryDelayMs: 10 } });
  try {
    const sub = await h.call('task_submit', { requestId: 'sse-1', taskId: 'task-sse', prompt: 'go', authorization: { grantId: 'gWorker' } });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));

    const degraded = await waitFor(async () => {
      const st = await h.call('task_status', { taskId: 'task-sse', requestId: 'st-1' });
      return st.body.sse === 'degraded' ? st.body : null;
    });
    assert.ok(degraded, 'after the bounded retries the SSE state must be visibly degraded');

    const ev = await h.call('events_poll', { taskId: 'task-sse', cursor: 0, requestId: 'ev-1' });
    const types = ev.body.accepted.map((e) => e.type);
    assert.ok(types.includes('sse_disconnected'), 'the disconnect must be an observable event');
    assert.ok(types.includes('sse_gave_up'), 'giving up must be observable, not silent');
    assert.equal(h.stub.state.sseConnections, 4, 'exactly one initial connection plus three bounded retries');
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-09
test('P1-09 a hung host prompt cannot hang the bridge forever', async () => {
  const h = await harness({ stub: { hangPrompt: true, hangPromptAfterMs: 2500 }, gateway: { piwebTimeoutMs: 200 } });
  try {
    const sub = await h.call('task_submit', { requestId: 'to-0', taskId: 'task-to', authorization: { grantId: 'gWorker' } });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));

    const started = Date.now();
    const res = await Promise.race([
      h.call('task_message', { taskId: 'task-to', attempt: 1, message: 'hello', authorization: { grantId: 'gWorker' } }),
      delay(1500).then(() => ({ status: 'HUNG' })),
    ]);
    const elapsed = Date.now() - started;
    assert.notEqual(res.status, 'HUNG', 'a silent host must fail at the bridge timeout, not hang the caller');
    assert.equal(res.status, 502);
    assert.ok(elapsed < 1200, `expected the timeout to fire fast, took ${elapsed}ms`);
  } finally {
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-10
test('P1-10 a corrupt bridge-state snapshot is preserved for forensics, not silently dropped', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const sub = await h.call('task_submit', { requestId: 'snap-1', taskId: 'task-snap', prompt: 'go', authorization: { grantId: 'gWorker' } });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    await h.gateway.stop();

    const stateFile = path.join(h.dsDir, 'bridge-state.json');
    assert.ok(fs.existsSync(stateFile), 'a mutation must have written the snapshot');
    fs.writeFileSync(stateFile, '{"schema":1, CORRUPT', 'utf8');

    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: `http://127.0.0.1:${h.stub.port}`,
      clients: CLIENTS,
      grants: {},
    });
    await restarted.start();
    const files = fs.readdirSync(h.dsDir);
    assert.ok(
      files.some((f) => f.startsWith('bridge-state.json.corrupt-')),
      'the corrupt snapshot must be renamed and kept instead of vanishing',
    );
    const health = await restarted.handleToolCall({ tool: 'project_query', requestId: 'pq-1' }, clientFor('tokWorker'));
    assert.equal(health.status, 200, 'the gateway must start cleanly after preserving the corrupt snapshot');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

// ---------------------------------------------------------------- P1-08
test('P1-08 the workbench never shows stale or unbound review/CI evidence as current', async () => {
  const repo = makeTempGitRepo('ds-p1-wb-');
  try {
    const dsDir = path.join(repo, '.git', 'deepstack');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({ taskId: 'task-cur', attempt: 1 }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({ taskId: 'task-old', status: 'PASS', candidateSha: 'deadbeef' }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'ci-evidence.json'), JSON.stringify({ status: 'PASS' }), 'utf8');

    const snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap.reviewStatus, 'UNKNOWN', 'review evidence of another task must not display as the current verdict');
    assert.equal(snap.reviewEvidenceBinding, 'stale-task');
    assert.ok(snap.recovery.problemCodes.includes('review-evidence-stale-task'));
    assert.equal(snap.ciStatus, 'UNKNOWN', 'unbound CI evidence is never the effective current verdict');
    assert.equal(snap.ciRawStatus, 'PASS', 'the recorded raw CI status stays visible separately');
    assert.ok(snap.recovery.problemCodes.includes('ci-evidence-unbound'), 'unbound CI evidence must be flagged, not trusted');

    // Task-only / tree-only review evidence cannot bind without a pinned candidate SHA.
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({ taskId: 'task-cur', attempt: 1, status: 'PASS', candidateTree: 'e'.repeat(40) }), 'utf8');
    const snap2 = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap2.reviewStatus, 'UNKNOWN');
    assert.equal(snap2.reviewRawStatus, 'PASS');
    assert.equal(snap2.reviewEvidenceBinding, 'unverified-candidate');

    // Fully bound evidence (task + attempt + candidate SHA + candidate tree) displays PASS.
    const candSha = '1'.repeat(40);
    const candTree = '2'.repeat(40);
    fs.mkdirSync(path.join(dsDir, 'envelopes', 'task-cur'), { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'envelopes', 'task-cur', 'task.json'), JSON.stringify({ taskId: 'task-cur' }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'envelopes', 'task-cur', '1.terminal.json'), JSON.stringify({ attempt: 1, class: 'terminal', candidateHeadSha: candSha, candidateTreeSha: candTree }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({ taskId: 'task-cur', attempt: 1, status: 'PASS', candidateSha: candSha, candidateTree: candTree }), 'utf8');
    const snap3 = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap3.reviewStatus, 'PASS');
    assert.equal(snap3.reviewEvidenceBinding, 'bound');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
