import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';
import { createOpsPiWebGateway, loopbackBaseUrl } from '../adapters/mcp-bridge/ops-piweb-gateway.mjs';
import vm from 'node:vm';
import { parseAdvisorRunnerOutput, runLiveAdvisorConsult } from '../adapters/mcp-bridge/advisor-runner.mjs';
import {
  ADVISOR_RESPONSE_LIMITS,
  DEFAULT_ADVISOR_POLICY,
  buildBoundedAdvisorInput,
  validateAdvisorResponse,
} from '../lib/advisor-contract.mjs';
import { buildGatewayConfig, parseArgs } from '../adapters/mcp-bridge/serve-gateway.mjs';
import {
  registerAdvisorRequestAsync,
  withAdvisorRegistryAsync,
} from '../lib/advisor-request-registry.mjs';
import { collectWorkbenchRuntimeSnapshotAsync, loadWorkbenchPrefsAsync, saveWorkbenchPrefsAsync } from '../extensions/deepstack-pi/lib/workbench-state.js';
import { stageMiniMaxPackage } from '../adapters/minimax-code/stage-package.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CANONICAL_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8')).version;

function makeTempGitRepo(prefix = 'ds-r3-') {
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
        return json(200, { success: true, sessionId: 'pw-r3', model: { provider: 'mock', modelId: 'm1' } });
      }
      if (req.url === '/api/agent/pw-r3' && req.method === 'POST') {
        state.sent.push(body);
        if (body?.type === 'prompt') return json(200, { success: true, data: { queued: false } });
        return json(200, { success: true, data: {} });
      }
      if (req.url?.startsWith('/api/agent/pw-r3?') && req.method === 'GET') {
        return json(200, { running: true, state: { isStreaming: true, isPromptRunning: true } });
      }
      if (req.url?.startsWith('/api/agent/pw-r3/lease')) return json(200, { success: true, running: true });
      if (req.url?.startsWith('/api/agent/pw-r3/events')) {
        state.sseConnections += 1;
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

const CLIENTS = {
  tokWorker: { hostId: 'pi-web', clientId: 'worker-1', role: 'Worker' },
  tokWorker2: { hostId: 'pi-web', clientId: 'worker-2', role: 'Worker' },
  tokAdvisor: { hostId: 'advisor-host', clientId: 'advisor-1', role: 'Advisor' },
  tokReviewer: { hostId: 'minimax-code', clientId: 'reviewer-1', role: 'Reviewer' },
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
      gWorkerAdv: { repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
      gWorker2Adv: { repo, clientId: 'worker-2', allowedTools: ['advisor_consult'] },
      gAdvisor: { repo, clientId: 'advisor-1', role: 'Advisor', allowedTools: ['advisor_consult'] },
      gReviewer: { repo, clientId: 'reviewer-1', role: 'Reviewer', allowedTools: ['review_submit'] },
    },
    ...(opts.gateway || {}),
  });
  await gateway.start();
  const call = (tool, extra, token = 'tokWorker') =>
    gateway.handleToolCall({ tool, requestId: extra.requestId || `req-${Math.random().toString(16).slice(2)}`, ...extra }, clientFor(token));
  return {
    repo, stub, gateway, call,
    dsDir: path.join(repo, '.git', 'deepstack'),
    teardown: async () => {
      await gateway.stop().catch(() => {});
      stub.server.closeAllConnections?.();
      await new Promise((resolve) => stub.server.close(resolve));
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- R3-1/2 advisor closed loop
test('R3 advisor closed loop: request is registered with task/attempt/session binding, answered strictly, and observable', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'r3-sub', taskId: 'task-r3', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-r3', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };

    // Request must be a grant-authorized Worker write bound to a live task attempt + session.
    const noGrant = await h.call('advisor_consult', { ...base, question: 'why?' });
    assert.equal(noGrant.status, 400);
    assert.equal(noGrant.body.reason, 'write-operation-requires-authorization-grant');

    for (const [label, extra, status, reason] of [
      ['missing attempt', { ...base, attempt: undefined, authorization: { grantId: 'gWorkerAdv' } }, 400, 'missing-attempt'],
      ['stale attempt', { ...base, attempt: 9, authorization: { grantId: 'gWorkerAdv' } }, 409, /stale-attempt/],
      ['missing session', { ...base, sessionId: '', authorization: { grantId: 'gWorkerAdv' } }, 400, 'missing-session-id'],
      ['wrong session', { ...base, sessionId: 'pw-other', authorization: { grantId: 'gWorkerAdv' } }, 409, 'advisor-request-session-mismatch'],
      ['empty question', { ...base, question: '   ', authorization: { grantId: 'gWorkerAdv' } }, 400, 'missing-question'],
      ['unknown task', { ...base, taskId: 'task-nope', authorization: { grantId: 'gWorkerAdv' } }, 404, /unknown-task/],
    ]) {
      const res = await h.call('advisor_consult', { requestId: `bad-${label}`, ...extra });
      assert.equal(res.status, status, `${label}: ${JSON.stringify(res.body)}`);
      if (reason instanceof RegExp) assert.match(res.body.reason, reason, label);
      else assert.equal(res.body.reason, reason, label);
    }

    // Non-Worker identities cannot queue requests (least privilege).
    const advisorQueue = await h.call('advisor_consult', {
      ...base, question: 'q', authorization: { grantId: 'gAdvisor' },
    }, 'tokAdvisor');
    assert.equal(advisorQueue.status, 403);
    assert.equal(advisorQueue.body.reason, 'advisor-requester-role-required');

    const queued = await h.call('advisor_consult', {
      requestId: 'r3-adv-req', ...base, question: '是否应先修排序问题？', trigger: 'manual',
      authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert.equal(queued.body.queued, true);
    assert.equal(queued.body.status, 'PENDING_ADVISOR');
    assert.equal(typeof queued.body.bridgeRequestId, 'string');
    assert.equal(queued.body.taskId, 'task-r3');
    assert.equal(queued.body.attempt, base.attempt);
    assert.equal(queued.body.sessionId, base.sessionId);
    assert.ok(queued.body.boundedBytes <= DEFAULT_ADVISOR_POLICY.maxContextBytes);
    const bridgeRequestId = queued.body.bridgeRequestId;

    // The request actually exists in the registry, not just as a queued:true reply.
    const registry = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    const item = registry.requests.find((r) => r.id === bridgeRequestId);
    assert.ok(item, 'pending advisor request must be registered on disk');
    assert.equal(item.status, 'PENDING_ADVISOR');
    assert.equal(item.taskId, 'task-r3');
    assert.equal(item.attempt, base.attempt);
    assert.equal(item.sessionId, base.sessionId);
    assert.equal(item.requestedBy.clientId, 'worker-1');
    assert.equal(item.requestedBy.role, 'Worker');

    // Event + budget + result projection are visible through events_poll.
    const poll1 = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll1.status, 200);
    assert.ok(poll1.body.accepted.some((e) => e.type === 'advisor_requested' && e.payload.bridgeRequestId === bridgeRequestId));
    assert.ok(poll1.body.pendingRequests.some((r) => r.id === bridgeRequestId));
    assert.equal(poll1.body.advisorBudget.callsUsed, 1);
    assert.equal(poll1.body.advisorRequests.length, 1);

    // Idempotent replay returns the cached receipt and does not queue a second request.
    const replay = await h.call('advisor_consult', {
      requestId: 'r3-adv-req', ...base, question: '是否应先修排序问题？', trigger: 'manual',
      authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.deduplicated, true);
    assert.equal(replay.body.bridgeRequestId, bridgeRequestId);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8')).requests.length, queued.body.queued ? 1 : 1);

    // Only an Advisor identity may answer.
    const workerAnswer = await h.call('advisor_consult', {
      ...base, bridgeRequestId, response: { recommendation: 'x' }, authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(workerAnswer.status, 403);
    assert.equal(workerAnswer.body.reason, 'advisor-role-required');

    // The pending request binds task, attempt, session, id and structured response types/bytes.
    const answerBase = { ...base, bridgeRequestId, authorization: { grantId: 'gAdvisor' } };
    const noId = await h.call('advisor_consult', { ...base, response: { recommendation: 'x' }, authorization: { grantId: 'gAdvisor' } }, 'tokAdvisor');
    assert.equal(noId.status, 400);
    assert.equal(noId.body.reason, 'missing-bridge-request-id');
    const wrongAttempt = await h.call('advisor_consult', { ...answerBase, attempt: base.attempt + 1, response: { recommendation: 'x' } }, 'tokAdvisor');
    assert.equal(wrongAttempt.status, 409);
    assert.equal(wrongAttempt.body.reason, 'advisor-request-attempt-mismatch');
    const wrongSession = await h.call('advisor_consult', { ...answerBase, sessionId: 'pw-other', response: { recommendation: 'x' } }, 'tokAdvisor');
    assert.equal(wrongSession.status, 409);
    assert.equal(wrongSession.body.reason, 'advisor-request-session-mismatch');
    const wrongTask = await h.call('advisor_consult', { ...base, taskId: 'task-other', attempt: base.attempt, sessionId: base.sessionId, bridgeRequestId, response: { recommendation: 'x' }, authorization: { grantId: 'gAdvisor' } }, 'tokAdvisor');
    assert.equal(wrongTask.status, 409);
    const badStructured = await h.call('advisor_consult', { ...answerBase, response: { recommendation: 'ok', risks: [123] } }, 'tokAdvisor');
    assert.equal(badStructured.status, 400);
    assert.equal(badStructured.body.reason, 'invalid-risks-item');
    const tooLarge = await h.call('advisor_consult', { ...answerBase, response: { recommendation: '长'.repeat(2000) } }, 'tokAdvisor');
    assert.equal(tooLarge.status, 400);
    assert.equal(tooLarge.body.reason, 'recommendation-too-large');

    const answered = await h.call('advisor_consult', {
      requestId: 'r3-adv-ans', ...answerBase,
      response: { recommendation: '先修数值排序再验证 attempt=10', risks: ['旧顺序会误报状态'], verifications: ['node --test'] },
    }, 'tokAdvisor');
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.status, 'ANSWERED');
    assert.equal(answered.body.readOnly, true);
    assert.deepEqual(answered.body.risks, ['旧顺序会误报状态']);
    assert.equal(typeof answered.body.responseBytes, 'number');

    // Answering does not consume another budget call.
    const poll2 = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll2.body.advisorBudget.callsUsed, 1);
    assert.ok(poll2.body.accepted.some((e) => e.type === 'advisor_answered' && e.payload.bridgeRequestId === bridgeRequestId));
    assert.equal(poll2.body.pendingRequests.length, 0);
    assert.equal(poll2.body.advisorRequests.find((r) => r.id === bridgeRequestId).status, 'ANSWERED');
    assert.equal(poll2.body.advisorRequests.find((r) => r.id === bridgeRequestId).recommendation, '先修数值排序再验证 attempt=10');

    // Budget is single-sourced from the persisted registry: requests queued from the Pi-Web
    // workbench into the same file count toward the gateway cap (no 3+3 doubling).
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    const regNow = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    regNow.requests.push(
      { id: 'local-piweb-1', kind: 'advisor_consult', status: 'PENDING_ADVISOR', taskId: 'task-r3', attempt: base.attempt, sessionId: base.sessionId, question: 'local one' },
      { id: 'local-piweb-2', kind: 'advisor_consult', status: 'PENDING_ADVISOR', taskId: 'task-r3', attempt: base.attempt, sessionId: base.sessionId, question: 'local two' },
    );
    fs.writeFileSync(regPath, JSON.stringify(regNow));
    const pollBudget = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(pollBudget.body.advisorBudget.callsUsed, 3);
    const overBudget = await h.call('advisor_consult', {
      requestId: 'r3-adv-over-budget', ...base, question: 'one too many?',
      authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(overBudget.status, 403);
    assert.equal(overBudget.body.reason, 'advisor-budget-exhausted');

    // Already-answered request cannot be answered again.
    const again = await h.call('advisor_consult', {
      requestId: 'r3-adv-ans2', ...answerBase, response: { recommendation: '另一答案' },
    }, 'tokAdvisor');
    assert.equal(again.status, 409);
    assert.match(again.body.reason, /not-pending/);

    // Gateway exposes honest recovery + metrics projections for the MiniApp pages.
    const proj = await h.call('project_query', {});
    assert.ok(proj.body.metrics && typeof proj.body.metrics.totalCalls === 'number');
    assert.ok(proj.body.metrics.totalCalls >= 10);
    assert.ok(proj.body.recovery && typeof proj.body.recovery.stateReadable === 'boolean');
    assert.ok(Array.isArray(proj.body.recovery.problemCodes));
    assert.equal(proj.body.bridgeSession.taskId, 'task-r3');
  } finally {
    await h.teardown();
  }
});

test('R3 advisor contract: UTF-8 byte limits hold for multibyte input and responses reject malformed shapes', () => {
  const bigQuestion = '汉'.repeat(20000);
  const bounded = buildBoundedAdvisorInput(
    { taskId: 'T-1', question: bigQuestion, evidence: { note: '证据' } },
    { ...DEFAULT_ADVISOR_POLICY, maxContextBytes: 1024 },
  );
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.bytes <= 1024, `bounded bytes ${bounded.bytes} must stay within 1024`);
  assert.equal(Buffer.byteLength(JSON.stringify(bounded.payload), 'utf8'), bounded.bytes);
  assert.equal(bounded.payload.question.includes('\uFFFD'), false, 'UTF-8 truncation must not split a multibyte code point');
  assert.ok(bounded.bytes > 0);

  for (const [input, reason] of [
    [null, 'invalid-advisor-response'],
    [[], 'invalid-advisor-response'],
    [{ recommendation: '   ' }, 'missing-recommendation'],
    [{ recommendation: 42 }, 'missing-recommendation'],
    [{ recommendation: 'ok', risks: 'not-an-array' }, 'invalid-risks'],
    [{ recommendation: 'ok', risks: [123] }, 'invalid-risks-item'],
    [{ recommendation: 'ok', risks: [''] }, 'empty-risks-item'],
    [{ recommendation: 'ok', risks: ['x'.repeat(ADVISOR_RESPONSE_LIMITS.maxListItemBytes + 1)] }, 'risks-item-too-large'],
    [{ recommendation: 'ok', verifications: Array(ADVISOR_RESPONSE_LIMITS.maxListItems + 1).fill('v') }, 'too-many-verifications'],
    [{ recommendation: 'ok', adopted: 'yes' }, 'invalid-adopted'],
    [{ recommendation: 'x'.repeat(ADVISOR_RESPONSE_LIMITS.maxRecommendationBytes + 1) }, 'recommendation-too-large'],
  ]) {
    const res = validateAdvisorResponse(input);
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.reason, reason, JSON.stringify(input));
  }
  const ok = validateAdvisorResponse({
    recommendation: ' 检查空指针 ', risks: [' 并发竞争 '], verifications: [' node --test '], adopted: true, ignored: 'drop-me', secret: 'drop',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.recommendation, '检查空指针');
  assert.deepEqual(ok.risks, ['并发竞争']);
  assert.deepEqual(ok.verifications, ['node --test']);
  assert.equal(ok.adopted, true);
  assert.equal('ignored' in ok, false);
  assert.equal('secret' in ok, false);
});

test('R3 advisor runner: arbitrary non-empty stdout is never accepted as a valid structured answer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-advisor-fake-'));
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
    // Windows CreateProcess cannot run a POSIX #!/bin/sh script shim with shell:false;
    // the parser contract is covered cross-platform by the validateAdvisorResponse test,
    // and here Windows still asserts that a missing binary fails closed.
    if (process.platform !== 'win32') {
      const fakePi = path.join(binDir, 'pi');
      fs.writeFileSync(fakePi, '#!/bin/sh\necho "this is arbitrary stdout, not JSON"\n', { mode: 0o755 });
      const bad = await runLiveAdvisorConsult({ cwd: tmp, question: 'q', runner: 'pi', provider: 'magpie', model: 'm' });
      assert.equal(bad.ok, false);
      assert.equal(bad.reason, 'advisor-response-not-structured');

      fs.writeFileSync(fakePi, '#!/bin/sh\necho \'{"recommendation":"结构化建议","risks":["r"],"verifications":["v"]}\'\n', { mode: 0o755 });
      const good = await runLiveAdvisorConsult({ cwd: tmp, question: 'q', runner: 'pi', provider: 'magpie', model: 'm' });
      assert.equal(good.ok, true, JSON.stringify(good));
      assert.equal(good.structured, true);
      assert.equal(good.readOnly, true);
      assert.equal(good.recommendation, '结构化建议');
    } else {
      const missing = await runLiveAdvisorConsult({ cwd: tmp, question: 'q', runner: 'pi', provider: 'magpie', model: 'm' });
      assert.equal(missing.ok, false);
      assert.match(missing.reason, /^advisor-exec-failed/);
    }

    const badRunner = await runLiveAdvisorConsult({ cwd: tmp, question: 'q', runner: 'sh' });
    assert.equal(badRunner.ok, false);
    assert.equal(badRunner.reason, 'unsupported-advisor-runner');
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- R3-5 numeric attempt ordering
test('R3 workbench: attempt>=10 event files are ordered numerically, not lexicographically', async () => {
  const repo = makeTempGitRepo('ds-r3-sort-');
  try {
    const dsDir = path.join(repo, '.git', 'deepstack');
    const taskDir = path.join(dsDir, 'envelopes', 'task-10');
    fs.mkdirSync(taskDir, { recursive: true });
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: 'task-10', package: null }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '2.claimed.json'), JSON.stringify({ attempt: 2, class: 'claimed' }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '10.dispatched.json'), JSON.stringify({ attempt: 10, class: 'dispatched', baselineHeadSha: head }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '10.terminal.json'), JSON.stringify({ attempt: 10, class: 'terminal', candidateHeadSha: head, candidateTreeSha: tree, resultStatus: 'completed' }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: 'task-10', sessionRef: 'pw-r3', attempt: 10, lifecyclePhase: 'running', cursor: 4,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({
      schema: 1, taskId: 'task-10', attempt: 10, reviewerClientId: 'reviewer-1', reviewerHostId: 'minimax-code',
      reviewerSessionId: 'sess-review', candidateSha: head, candidateTree: tree, status: 'PASS',
      adjudication: 'no-blockers', independence: 'separate-session', identityTrust: 'caller-declared',
      evidenceRefs: ['node --test tests/r3.test.mjs'], evidenceAuthority: 'experimental-isolated-lab',
      summary: 'lab review', recordedAt: '2026-12-15T00:00:00.000Z', formalAcceptanceGranted: false,
    }), 'utf8');

    const snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: ROOT, gitStatus: 'CLEAN' });
    assert.equal(snap.attempt, 10, 'highest attempt must be 10');
    assert.equal(snap.envelopeStatus, 'terminal', 'terminal event of attempt 10 must win over attempt 2');
    assert.equal(snap.candidateHead, head);
    assert.equal(snap.candidateTree, tree);
    assert.equal(snap.reviewStatus, 'PASS');
    assert.equal(snap.reviewEvidenceBinding, 'bound');
    assert.equal(snap.reviewEvidenceGrade, 'experimental-isolated-lab');
    assert.equal(snap.reviewRecord.reviewerClientId, 'reviewer-1');
    assert.equal(snap.reviewRecord.reviewerSessionId, 'sess-review');
    assert.equal(snap.reviewRecord.candidateSha, head);
    assert.equal(snap.reviewRecord.candidateTree, tree);
    assert.equal(snap.reviewRecord.attempt, 10);
    assert.equal(snap.reviewRecord.formalAcceptanceGranted, false);
    assert.equal(snap.reviewRecord.binding, 'bound');

    // Locale preference round-trips and defaults to zh when absent.
    assert.equal(await loadWorkbenchPrefsAsync(dsDir), null);
    assert.equal(await saveWorkbenchPrefsAsync(dsDir, { advisorMode: 'manual', searchRewriteEnabled: false, locale: 'en' }), true);
    assert.equal((await loadWorkbenchPrefsAsync(dsDir)).locale, 'en');
    assert.equal(await saveWorkbenchPrefsAsync(dsDir, { advisorMode: 'manual', locale: 'bogus' }), true);
    assert.equal((await loadWorkbenchPrefsAsync(dsDir)).locale, null, 'invalid locale is not persisted');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 workbench props: default zh locale, persisted locale switch, and review record/evidence grade projection', async () => {
  const repo = makeTempGitRepo('ds-r3-props-');
  try {
    const dsDir = path.join(repo, '.git', 'deepstack');
    const taskDir = path.join(dsDir, 'envelopes', 'task-props');
    fs.mkdirSync(taskDir, { recursive: true });
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: 'task-props', package: null }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ attempt: 1, class: 'dispatched', baselineHeadSha: head }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ attempt: 1, class: 'terminal', candidateHeadSha: head, candidateTreeSha: tree }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: 'task-props', sessionRef: 'pw-props', attempt: 1, cursor: 2,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({
      taskId: 'task-props', attempt: 1, reviewerClientId: 'reviewer-1', reviewerHostId: 'minimax-code',
      reviewerSessionId: 'sess-r', candidateSha: head, candidateTree: tree, status: 'PASS',
      independence: 'separate-session', identityTrust: 'caller-declared', evidenceAuthority: 'experimental-isolated-lab',
      evidenceRefs: ['ref'], recordedAt: '2026-12-15T00:00:00.000Z', formalAcceptanceGranted: false,
    }), 'utf8');

    const cmds = new Map();
    const emitted = [];
    const ext = createDeepStackExtension({ version: CANONICAL_VERSION });
    ext.register({
      on: () => {},
      registerCommand: (n, o) => cmds.set(n, o),
      registerTool: () => {},
      events: { emit: (ch, data) => emitted.push({ ch, data }) },
    });
    let latestProps = () => null;
    await cmds.get('deepstack').handler('', {
      mode: 'tui',
      cwd: repo,
      ui: {
        custom: async (factory) => {
          const comp = factory({ requestRender: () => {} }, {}, {}, () => {});
          const claim = emitted.find((e) => e.ch === 'pi-web/v1/claim-ui');
          assert.ok(claim);
          latestProps = claim.data.props;
          const props0 = latestProps();
          assert.equal(props0.locale, 'zh', 'default UI locale must be Simplified Chinese');
          assert.equal(props0.verification.reviewRecord.reviewerSessionId, 'sess-r');
          assert.equal(props0.verification.reviewRecord.evidenceGrade, 'experimental-isolated-lab');
          assert.equal(props0.verification.formalAcceptance, 'NOT_QUALIFIED');
          claim.data.onMessage({ type: 'set-locale', locale: 'en' });
          await new Promise((r) => setTimeout(r, 60));
          assert.equal(latestProps().locale, 'en');
          assert.equal(JSON.parse(fs.readFileSync(path.join(dsDir, 'workbench-prefs.json'), 'utf8')).locale, 'en');
          comp.handleInput('q');
        },
      },
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- R3-3/4 serve-gateway config
test('R35 gateway library rejects non-loopback listen host and non-isolated environment', async () => {
  const repo = makeTempGitRepo('ds-r35-');
  try {
    assert.throws(
      () => createOpsPiWebGateway({ repoRoot: repo, piWebBaseUrl: 'http://127.0.0.1:1', environment: 'production' }),
      /environment-not-admitted/,
    );
    const gateway = createOpsPiWebGateway({ repoRoot: repo, piWebBaseUrl: 'http://127.0.0.1:1' });
    await assert.rejects(() => gateway.start({ host: '0.0.0.0' }), /loopback-host-required/);
    await assert.rejects(() => gateway.start({ host: '192.168.1.10' }), /loopback-host-required/);
    await assert.rejects(() => gateway.start({ host: 'localhost' }), /loopback-host-required/);
    const started = await gateway.start();
    assert.equal(started.host, '127.0.0.1');
    assert.equal(started.baseUrl, `http://127.0.0.1:${started.port}`);
    assert.equal(loopbackBaseUrl('::1', 8791), 'http://[::1]:8791');
    assert.equal(loopbackBaseUrl('127.0.0.1', 8791), 'http://127.0.0.1:8791');
    await gateway.stop();
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R3 serve-gateway: explicit multi-client role config, no default token, loopback-only lab environment', () => {
  const base = {
    schema: 1,
    repoRoot: '.',
    port: 8791,
    environment: 'isolated-experimental-lab',
    clients: [
      { tokenEnv: 'DS_TEST_WORKER_TOKEN', clientId: 'worker-1', hostId: 'pi-web', role: 'Worker' },
      { token: 'advisor-token-0123456789', clientId: 'advisor-1', hostId: 'advisor-host', role: 'Advisor' },
      { token: 'reviewer-token-0123456789', clientId: 'reviewer-1', hostId: 'minimax-code', role: 'Reviewer' },
    ],
    grants: [
      { id: 'gWorker', clientId: 'worker-1', allowedTools: ['task_submit', 'advisor_consult'] },
      { id: 'gAdvisor', clientId: 'advisor-1', allowedTools: ['advisor_consult'] },
      { id: 'gReviewer', clientId: 'reviewer-1', allowedTools: ['review_submit'] },
    ],
  };
  const env = { DS_TEST_WORKER_TOKEN: 'worker-token-0123456789' };
  const built = buildGatewayConfig(base, env);
  assert.equal(Object.keys(built.clients).length, 3);
  assert.equal(built.clients['worker-token-0123456789'].role, 'Worker');
  assert.equal(built.grants.gAdvisor.role, 'Advisor');
  assert.equal(built.grants.gWorker.repo, path.resolve('.'));

  const reject = (mutator, pattern) => {
    const copy = JSON.parse(JSON.stringify(base));
    mutator(copy);
    assert.throws(() => buildGatewayConfig(copy, env), pattern);
  };
  reject((c) => { c.environment = 'production'; }, /environment-not-admitted/);
  reject((c) => { c.clients[0].tokenEnv = 'MISSING_TOKEN_VAR'; }, /client-token-env-missing/);
  reject((c) => { c.clients[1].token = ''; delete c.clients[1].tokenEnv; }, /client-token-required/);
  reject((c) => { c.clients[1].token = 'deepstack-local'; }, /client-token-forbidden-default/);
  reject((c) => { c.clients[1].token = 'short'; }, /client-token-too-short/);
  reject((c) => { c.clients[1].role = 'Superuser'; }, /client-role-invalid/);
  reject((c) => { c.clients.push({ ...c.clients[1], token: 'another-advisor-token-123' }); }, /duplicate-clientId/);
  reject((c) => { c.grants[0].allowedTools = ['review_submit']; }, /grant-tool-exceeds-role/);
  reject((c) => { c.grants[1].role = 'Worker'; }, /grant-role-mismatch/);
  reject((c) => { c.grants[0].clientId = 'ghost'; }, /grant-unknown-client/);
  reject((c) => { c.grants[0].allowedTools = []; }, /grant-allowedTools-required/);
  reject((c) => { c.schema = 2; }, /config-schema-must-be-1/);
  assert.deepEqual(parseArgs(['--config', 'x.json']), { configPath: 'x.json', help: false });
  assert.equal(parseArgs(['--bogus']).error !== undefined, true);
  assert.equal(parseArgs(['--help']).help, true);
});

test('R3 serve-gateway CLI: starts from explicit config, serves multi-role clients, and refuses default/missing credentials', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r3-gw-cli-'));
  const repo = makeTempGitRepo('ds-r3-gw-repo-');
  let child = null;
  try {
    const cli = path.join(ROOT, 'adapters/mcp-bridge/serve-gateway.mjs');
    const runOnce = (args, env = process.env) => new Promise((resolve) => {
      const p = spawn(process.execPath, [cli, ...args], { env, shell: false });
      let out = ''; let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (code) => resolve({ code, out, err }));
    });
    const helpOut = await runOnce(['--help']);
    assert.equal(helpOut.code, 0);
    assert.match(helpOut.out, /用法：/);
    const missing = await runOnce([]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /配置文件/);
    const flat = path.join(tmp, 'missing-token.json');
    fs.writeFileSync(flat, JSON.stringify({
      schema: 1, repoRoot: repo, environment: 'isolated-experimental-lab',
      clients: [{ clientId: 'w', hostId: 'h', role: 'Worker' }],
    }), 'utf8');
    const flatRes = await runOnce(['--config', flat]);
    assert.equal(flatRes.code, 2);
    assert.match(flatRes.err, /client-token-required/);

    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const workerToken = 'worker-token-cli-0123456789';
    const reviewerToken = 'reviewer-token-cli-0123456789';
    const configPath = path.join(tmp, 'gateway.json');
    fs.writeFileSync(configPath, JSON.stringify({
      schema: 1, repoRoot: repo, port, piWebBaseUrl: 'http://127.0.0.1:1', environment: 'isolated-experimental-lab',
      clients: [
        { tokenEnv: 'DS_CLI_WORKER_TOKEN', clientId: 'worker-1', hostId: 'pi-web', role: 'Worker' },
        { tokenEnv: 'DS_CLI_REVIEWER_TOKEN', clientId: 'reviewer-1', hostId: 'minimax-code', role: 'Reviewer' },
      ],
      grants: [
        { id: 'gWorker', clientId: 'worker-1', allowedTools: ['task_submit', 'advisor_consult'] },
        { id: 'gReviewer', clientId: 'reviewer-1', allowedTools: ['review_submit'] },
      ],
    }), 'utf8');
    child = spawn(process.execPath, [cli, '--config', configPath], {
      env: { ...process.env, DS_CLI_WORKER_TOKEN: workerToken, DS_CLI_REVIEWER_TOKEN: reviewerToken },
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`gateway did not start: ${stdout} ${stderr}`)), 8000);
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('已监听')) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`gateway exited ${code}: ${stderr}`)); });
    });
    assert.equal(stdout.includes(workerToken), false, 'tokens must never be printed');
    assert.equal(stdout.includes(reviewerToken), false, 'tokens must never be printed');
    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    const call = (token) => fetch(`${base}/bridge/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ tool: 'project_query', requestId: 'cli-1' }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    assert.equal((await call(null)).status, 401);
    assert.equal((await call('not-a-valid-token')).status, 401);
    const workerRes = await call(workerToken);
    assert.equal(workerRes.status, 200, JSON.stringify(workerRes.body));
    assert.equal(workerRes.body.ok, true);
    assert.ok(Array.isArray(workerRes.body.recovery.problemCodes));
    const reviewerRes = await call(reviewerToken);
    assert.equal(reviewerRes.status, 200, JSON.stringify(reviewerRes.body));
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((resolve) => { child.once('close', resolve); setTimeout(resolve, 1500); });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- R3-6/8 MiniApp pages + dispose
test('R3 MiniApp: eight pages have distinct real projections, zh default/English switch, and evidence grade is never formal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r3-miniapp-'));
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const staged = stageMiniMaxPackage(path.join(tmp, 'pkg'));
  const { start } = await import(pathToFileURL(staged.miniappEntry).href);
  const app = await start({
    pluginId: 'deepstack-console',
    pluginRoot: staged.outDir,
    dataDir: path.join(tmp, 'data'),
    listen: { host: '127.0.0.1', port },
    signal: new AbortController().signal,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    const cfg = await fetch(`${base}/api/config`).then((r) => r.json());
    assert.equal(cfg.defaultLocale, 'zh-CN');
    assert.equal(cfg.managedStatus, 'NOT_QUALIFIED');
    assert.equal(cfg.environment, 'isolated-experimental-lab');
    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /lang="zh-CN"/);
    for (const fn of ['renderOverview', 'renderTasks', 'renderVerification', 'renderRecovery', 'renderPerformance', 'renderAdvisor', 'renderRemote', 'renderSettings']) {
      assert.ok(html.includes(`function ${fn}`) || html.includes(`${fn}()`) || html.includes(`case '${fn.replace('render', '').toLowerCase()}'`), `missing page renderer ${fn}`);
    }
    // Per-page tool projection instead of one shared config/project JSON dump.
    assert.equal(html.includes('JSON.stringify({ view: currentView, config: cfg, project: lastProject }'), false);
    assert.ok(html.includes("bridgeCall('project_query'"));
    assert.ok(html.includes("bridgeCall('claimable_tasks'"));
    assert.ok(html.includes("bridgeCall('task_status'"));
    assert.ok(html.includes("bridgeCall('events_poll'"));
    assert.ok(html.includes("bridgeCall('evidence_query'"));
    assert.ok(html.includes('advisorRequests'));
    assert.ok(html.includes('reviewEvidence'));
    assert.ok(html.includes('experimental-isolated-lab'));
    assert.ok(html.includes('NOT_QUALIFIED'));
    // zh default + English dictionary + locale switch persisted in localStorage.
    assert.ok(html.includes('DeepStack 工程控制台'));
    assert.ok(html.includes("localStorage.getItem('deepstack-console-locale')"));
    assert.ok(html.includes('English'));
    assert.ok(html.includes("const I18N = {"));
  } finally {
    await app.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R3 MiniApp dispose/timeout: hung upstream calls are time-bounded and dispose finishes within budget', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r3-miniapp-hang-'));
  // Stub bridge that accepts the request and never responds.
  const hang = http.createServer(() => { /* never respond */ });
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
  const hangBase = `http://127.0.0.1:${hang.address().port}`;
  const staged = stageMiniMaxPackage(path.join(tmp, 'pkg'));
  const { start } = await import(pathToFileURL(staged.miniappEntry).href);
  const reserve = async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const p = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    return p;
  };
  let app = null;
  let app2 = null;
  try {
    const port = await reserve();
    app = await start({
      pluginId: 'deepstack-console', pluginRoot: staged.outDir, dataDir: path.join(tmp, 'd1'),
      listen: { host: '127.0.0.1', port }, signal: new AbortController().signal,
      bridgeTimeoutMs: 150,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/api/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'configure', bridgeUrl: hangBase }),
    });
    const timed = await fetch(`${base}/api/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'project_query', params: {} }),
    });
    assert.equal(timed.status, 504, 'hung upstream must be bounded by the proxy timeout');
    const timedBody = await timed.json();
    assert.equal(timedBody.reason, 'bridge-timeout');
    await app.dispose();
    app = null;

    // Default-timeout instance with an in-flight hung request: dispose must still finish quickly.
    const port2 = await reserve();
    app2 = await start({
      pluginId: 'deepstack-console', pluginRoot: staged.outDir, dataDir: path.join(tmp, 'd2'),
      listen: { host: '127.0.0.1', port: port2 }, signal: new AbortController().signal,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    const base2 = `http://127.0.0.1:${port2}`;
    await fetch(`${base2}/api/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'configure', bridgeUrl: hangBase }),
    });
    const pending = fetch(`${base2}/api/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'project_query', params: {} }),
    }).then((r) => ({ status: r.status })).catch(() => ({ status: 'rejected' }));
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await app2.dispose();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `dispose took ${elapsed}ms, must finish within the 2s host budget`);
    const pendingRes = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve({ status: 'still-pending' }), 1500)),
    ]);
    assert.notEqual(pendingRes.status, 'still-pending', 'in-flight request must not stay pinned after dispose');
    app2 = null;
  } finally {
    await app?.dispose?.().catch(() => {});
    await app2?.dispose?.().catch(() => {});
    hang.closeAllConnections?.();
    await new Promise((resolve) => hang.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- R3-FINAL-HOTFIX advisor registry
async function openPiWebWorkbenchForHotfix(repo, sessionId = 'sess-pw-hotfix') {
  const cmds = new Map();
  const emitted = [];
  const ext = createDeepStackExtension({ version: CANONICAL_VERSION });
  ext.register({
    on: () => {},
    registerCommand: (name, options) => cmds.set(name, options),
    registerTool: () => {},
    events: { emit: (ch, data) => emitted.push({ ch, data }) },
  });
  let claim = null;
  let closeUi = null;
  const handler = cmds.get('deepstack').handler('', {
    mode: 'tui',
    cwd: repo,
    sessionId,
    ui: {
      custom: (factory) => new Promise((resolve) => {
        const comp = factory({ requestRender: () => {} }, {}, {}, resolve);
        closeUi = () => comp.handleInput('q');
        claim = emitted.find((e) => e.ch === 'pi-web/v1/claim-ui') || null;
      }),
    },
  });
  for (let i = 0; i < 400 && !claim; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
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

async function waitForPiWebHistory(claim, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let history = [];
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    history = claim.data.props().advisor.history || [];
    if (predicate(history)) return history;
  }
  return history;
}

test('R3 hotfix: advisor budget survives >50 history eviction and pending requests are never evicted', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'ev-sub', taskId: 'task-evict-A', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-evict-A', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await h.call('advisor_consult', {
        requestId: 'ev-q' + i, ...base, question: 'q' + i, authorization: { grantId: 'gWorkerAdv' },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      ids.push(res.body.bridgeRequestId);
      const ans = await h.call('advisor_consult', {
        requestId: 'ev-a' + i, ...base, bridgeRequestId: res.body.bridgeRequestId,
        response: { recommendation: 'ok' }, authorization: { grantId: 'gAdvisor' },
      }, 'tokAdvisor');
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
    }
    // One old pending request that must survive trimming regardless of age.
    const oldPending = {
      id: 'pending-old', kind: 'advisor_consult', status: 'PENDING_ADVISOR',
      taskId: 'task-old-pending', attempt: 1, sessionId: 's-old', question: 'old pending',
    };
    assert.equal((await registerAdvisorRequestAsync(h.dsDir, { item: oldPending })).ok, true);
    // 55 other-task requests consume the display window once they are answered.
    for (let i = 0; i < 55; i += 1) {
      const reg = await registerAdvisorRequestAsync(h.dsDir, {
        item: {
          id: 'other-' + i, kind: 'advisor_consult', status: 'PENDING_ADVISOR',
          taskId: 'task-other-' + i, attempt: 1, sessionId: 's-other', question: 'o' + i,
        },
      });
      assert.equal(reg.ok, true, JSON.stringify(reg));
    }
    const marked = await withAdvisorRegistryAsync(h.dsDir, (registry) => {
      for (const r of registry.requests) {
        if (typeof r.taskId === 'string' && r.taskId.startsWith('task-other-')) r.status = 'ANSWERED';
      }
      return { write: true, status: 200, body: { ok: true } };
    });
    assert.equal(marked.ok, true);
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(file.requests.some((r) => r.taskId === 'task-evict-A'), false, 'task A should be evicted from display history');
    assert.ok(file.requests.some((r) => r.id === 'pending-old'), 'pending request must not be evicted by history trim');
    const nonPending = file.requests.filter((r) => r.status !== 'PENDING_ADVISOR' && r.status !== 'PENDING_REVIEW');
    assert.ok(nonPending.length <= 50, 'non-pending history must stay bounded at 50');
    assert.equal(file.advisorCallsByTask['task-evict-A'], 3, 'durable budget ledger keeps the consumed count');
    const poll = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.advisorBudget.callsUsed, 3);
    const fourth = await h.call('advisor_consult', {
      requestId: 'ev-q3', ...base, question: 'q3', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(fourth.status, 403, JSON.stringify(fourth.body));
    assert.equal(fourth.body.reason, 'advisor-budget-exhausted');
    assert.equal(fourth.body.callsUsed, 3);
    const afterFile = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(afterFile.requests.some((r) => r.taskId === 'task-evict-A'), false, 'rejected call must not append a record');
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: concurrent Pi-Web and Gateway requests share one locked budget and never lose accepted requests', async () => {
  const h = await harness();
  let piweb = null;
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'conc-sub', taskId: 'task-conc', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-conc', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    fs.writeFileSync(path.join(h.dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: base.taskId, sessionRef: base.sessionId,
      attempt: base.attempt, cursor: 1,
    }), 'utf8');
    piweb = await openPiWebWorkbenchForHotfix(h.repo, 'sess-pw-conc');
    const gatewayPromises = Array.from({ length: 3 }, (_, i) => h.call('advisor_consult', {
      requestId: 'conc-gw-' + i, ...base, question: 'gw-conc-' + i, authorization: { grantId: 'gWorkerAdv' },
    }));
    for (let i = 0; i < 3; i += 1) {
      piweb.claim.data.onMessage({ type: 'advisor-consult', question: 'pw-conc-' + i });
    }
    const gatewayResults = await Promise.all(gatewayPromises);
    const history = await waitForPiWebHistory(piweb.claim, (list) => list.filter((item) => typeof item.question === 'string' && item.question.startsWith('pw-conc-')).length >= 3);
    const piwebEntries = history.filter((item) => typeof item.question === 'string' && item.question.startsWith('pw-conc-'));
    assert.equal(piwebEntries.length, 3, 'all Pi-Web requests must settle, got ' + JSON.stringify(history));
    const gwAccepted = gatewayResults.filter((r) => r.status === 200 && r.body && r.body.ok === true);
    const pwAccepted = piwebEntries.filter((item) => item.status !== 'REJECTED');
    assert.equal(gwAccepted.length + pwAccepted.length, 3, 'combined budget of 3 must be exact: gw=' + gwAccepted.length + ' pw=' + pwAccepted.length);
    const registry = await (async () => {
      const { readAdvisorRegistryAsync } = await import('../lib/advisor-request-registry.mjs');
      return readAdvisorRegistryAsync(h.dsDir);
    })();
    assert.equal(registry.ok, true);
    const taskReqs = registry.registry.requests.filter((r) => r.taskId === 'task-conc');
    assert.equal(taskReqs.length, 3, 'every accepted request must be stored exactly once');
    const acceptedIds = new Set([
      ...gwAccepted.map((r) => r.body.bridgeRequestId),
      ...pwAccepted.map((item) => item.id),
    ]);
    assert.equal(acceptedIds.size, 3);
    for (const req of taskReqs) assert.ok(acceptedIds.has(req.id), 'stored request must correspond to a reported success');
    for (const r of gatewayResults) {
      if (!(r.status === 200 && r.body && r.body.ok === true)) {
        assert.ok(r.status >= 400 && r.body && r.body.ok === false, JSON.stringify(r.body));
      }
    }
    for (const item of piwebEntries) {
      if (item.status === 'REJECTED') assert.ok(typeof item.recommendation === 'string' && item.recommendation.length > 0);
    }
    assert.equal(registry.registry.advisorCallsByTask['task-conc'], 3);
  } finally {
    await piweb?.close?.();
    await h.teardown();
  }
});

test('R3 hotfix: registration failure and corrupt registry fail closed with no false success', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'fail-sub', taskId: 'task-fail', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-fail', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    fs.writeFileSync(path.join(h.dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: base.taskId, sessionRef: base.sessionId,
      attempt: base.attempt, cursor: 1,
    }), 'utf8');
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    fs.mkdirSync(regPath); // read fails (EISDIR) and atomic rename over a directory fails as well
    const gwFailed = await h.call('advisor_consult', {
      requestId: 'fail-gw', ...base, question: 'should fail', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.ok(gwFailed.status >= 400, 'gateway must not admit when the registry cannot be read/written');
    assert.equal(gwFailed.body.ok, false);

    const piweb = await openPiWebWorkbenchForHotfix(h.repo, 'sess-pw-fail');
    try {
      piweb.claim.data.onMessage({ type: 'set-advisor-mode', mode: 'manual' });
      piweb.claim.data.onMessage({ type: 'advisor-consult', question: 'Pi-Web failure case' });
      const history = await waitForPiWebHistory(piweb.claim, (list) => list.length >= 1);
      assert.equal(history.length, 1, JSON.stringify(history));
      assert.equal(history[0].status, 'REJECTED', 'registration failure must not be displayed as pending/success');
      assert.match(history[0].recommendation, /登记失败/);
      const props = piweb.claim.data.props();
      assert.equal(props.advisor.callsUsed, null, 'unreadable registry is unknown usage, never 0/3');
      assert.equal(props.advisor.callsKnown, false);
      assert.equal(props.advisor.registryError, 'advisor-registry-read-failed');
      assert.equal(props.remote.pendingRequests, 0);
      assert.equal(fs.statSync(regPath).isDirectory(), true, 'failed registration must not overwrite the blocked target');
    } finally {
      await piweb.close();
    }

    fs.rmdirSync(regPath);
    fs.writeFileSync(regPath, '{not-json', 'utf8');
    const corruptCall = await h.call('advisor_consult', {
      requestId: 'fail-corrupt', ...base, question: 'corrupt case', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.ok(corruptCall.status >= 400);
    assert.equal(corruptCall.body.ok, false);
    const corruptPoll = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(corruptPoll.status, 503);
    assert.equal(corruptPoll.body.ok, false);
    // Valid JSON with an invalid ledger type is corrupt for both gateway and Pi-Web projection.
    fs.writeFileSync(regPath, JSON.stringify({ schema: 1, requests: [], advisorCallsByTask: [] }), 'utf8');
    const malformedPoll = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(malformedPoll.status, 503);
    const malformedSnap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: h.repo, deepstackRoot: ROOT });
    assert.equal(malformedSnap.advisorRegistryError, 'advisor-registry-corrupt');
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: registry write failure after a successful read neither admits nor reports success', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'wf-sub', taskId: 'task-writefail', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-writefail', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    fs.writeFileSync(regPath, JSON.stringify({ schema: 1, requests: [], advisorCallsByTask: {} }), 'utf8');
    const realNow = Date.now;
    const realRandom = Math.random;
    const fixedNow = 1700000000000;
    const fixedRandom = 0.5;
    Date.now = () => fixedNow;
    Math.random = () => fixedRandom;
    const blockedTmp = regPath + '.tmp.' + process.pid + '.' + fixedNow + '.' + fixedRandom.toString(16).slice(2);
    fs.mkdirSync(blockedTmp);
    let failed;
    try {
      failed = await h.call('advisor_consult', {
        requestId: 'wf-gw', ...base, question: 'must fail on write', authorization: { grantId: 'gWorkerAdv' },
      });
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.reason, 'advisor-registry-write-failed');
    const unchanged = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(unchanged.requests.length, 0, 'failed write must leave the registry unchanged');
    const poll = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.advisorBudget.callsUsed, 0);
    assert.equal(poll.body.accepted.some((e) => e.type === 'advisor_requested'), false);
    assert.equal(poll.body.pendingRequests.length, 0);
    fs.rmdirSync(blockedTmp);
    // Same requestId must retry successfully: a definite pre-commit 503 is not a cached receipt.
    const retry = await h.call('advisor_consult', {
      requestId: 'wf-gw', ...base, question: 'must fail on write', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.queued, true);
    const poll2 = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll2.body.advisorBudget.callsUsed, 1);
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: gateway restart preserves the durable budget and pending requests', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'rs-sub', taskId: 'task-restart', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-restart', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const first = await h.call('advisor_consult', {
      requestId: 'rs-q1', ...base, question: 'first', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await h.gateway.stop();
    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: 'http://127.0.0.1:' + h.stub.port,
      clients: CLIENTS,
      grants: {
        gWorker: { repo: h.repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
        gWorkerAdv: { repo: h.repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
        gAdvisor: { repo: h.repo, clientId: 'advisor-1', role: 'Advisor', allowedTools: ['advisor_consult'] },
      },
    });
    await restarted.start();
    const call2 = (tool, extra, token = 'tokWorker') => restarted.handleToolCall(
      { tool, requestId: extra.requestId || ('rs-r-' + Math.random()), ...extra }, clientFor(token),
    );
    const poll1 = await call2('events_poll', { ...base, cursor: 0 });
    assert.equal(poll1.status, 200, JSON.stringify(poll1.body));
    assert.equal(poll1.body.advisorBudget.callsUsed, 1);
    assert.ok(poll1.body.pendingRequests.some((r) => r.id === first.body.bridgeRequestId));
    const second = await call2('advisor_consult', { ...base, question: 'second', authorization: { grantId: 'gWorkerAdv' } });
    const third = await call2('advisor_consult', { ...base, question: 'third', authorization: { grantId: 'gWorkerAdv' } });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(third.status, 200, JSON.stringify(third.body));
    const fourth = await call2('advisor_consult', { ...base, question: 'fourth', authorization: { grantId: 'gWorkerAdv' } });
    assert.equal(fourth.status, 403, JSON.stringify(fourth.body));
    assert.equal(fourth.body.reason, 'advisor-budget-exhausted');
    const poll2 = await call2('events_poll', { ...base, cursor: 0 });
    assert.equal(poll2.status, 200);
    assert.equal(poll2.body.advisorBudget.callsUsed, 3);
    assert.equal(poll2.body.pendingRequests.length, 3);
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R3 hotfix: legacy registry without ledger materializes budget before first history trim', async () => {
  const h = await harness();
  try {
    const subA = await h.call('task_submit', {
      requestId: 'legacy-sub-a', taskId: 'task-legacy-A', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(subA.status, 200, JSON.stringify(subA.body));
    const subC = await h.call('task_submit', {
      requestId: 'legacy-sub-c', taskId: 'task-legacy-C', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(subC.status, 200, JSON.stringify(subC.body));
    const baseA = { taskId: 'task-legacy-A', attempt: subA.body.attempt, sessionId: subA.body.sessionId };
    const baseC = { taskId: 'task-legacy-C', attempt: subC.body.attempt, sessionId: subC.body.sessionId };
    // Legacy on-disk file written before advisorCallsByTask existed: A has 3 answered calls,
    // plus 48 filler answered records, so the next write trims A's oldest record.
    const legacyRequests = [];
    for (let i = 0; i < 3; i += 1) {
      legacyRequests.push({
        id: 'legacy-A-' + i, kind: 'advisor_consult', status: 'ANSWERED',
        taskId: 'task-legacy-A', attempt: baseA.attempt, sessionId: baseA.sessionId,
        question: 'old-' + i, recommendation: 'ok',
      });
    }
    for (let i = 0; i < 48; i += 1) {
      legacyRequests.push({
        id: 'legacy-filler-' + i, kind: 'advisor_consult', status: 'ANSWERED',
        taskId: 'task-legacy-filler-' + i, attempt: 1, sessionId: 's-fill-' + i,
        question: 'fill-' + i, recommendation: 'ok',
      });
    }
    fs.writeFileSync(path.join(h.dsDir, 'bridge-requests.json'), JSON.stringify({ schema: 1, requests: legacyRequests }), 'utf8');
    const c1 = await h.call('advisor_consult', {
      requestId: 'legacy-c-1', ...baseC, question: 'new call triggers trim', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.ok(file.requests.filter((r) => r.status !== 'PENDING_ADVISOR' && r.status !== 'PENDING_REVIEW').length <= 50);
    assert.equal(file.requests.filter((r) => r.taskId === 'task-legacy-A').length, 2, 'one legacy A record was trimmed');
    assert.equal(file.advisorCallsByTask['task-legacy-A'], 3, 'budget must be folded into the ledger before trimming');
    const poll = await h.call('events_poll', { ...baseA, cursor: 0 });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.advisorBudget.callsUsed, 3);
    const fourth = await h.call('advisor_consult', {
      requestId: 'legacy-a-4', ...baseA, question: 'one too many', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(fourth.status, 403, JSON.stringify(fourth.body));
    assert.equal(fourth.body.reason, 'advisor-budget-exhausted');
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: concurrent replay of one requestId registers and consumes budget once', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'dup-sub', taskId: 'task-dup', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-dup', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const payload = {
      requestId: 'dup-adv-1', ...base, question: 'same concurrent replay', authorization: { grantId: 'gWorkerAdv' },
    };
    const [r1, r2] = await Promise.all([
      h.call('advisor_consult', { ...payload }),
      h.call('advisor_consult', { ...payload }),
    ]);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r1.body.bridgeRequestId, r2.body.bridgeRequestId, 'both callers must see the same registered request');
    assert.equal([r1.body.deduplicated, r2.body.deduplicated].filter(Boolean).length, 1, 'exactly one call is the duplicate');
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(file.requests.filter((r) => r.taskId === 'task-dup').length, 1, 'concurrent replay must register once');
    assert.equal(file.advisorCallsByTask['task-dup'], 1, 'concurrent replay must consume one budget call');
    const poll = await h.call('events_poll', { ...base, cursor: 0 });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.advisorBudget.callsUsed, 1);
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: retry after crash before receipt snapshot reuses the registered request once', async () => {
  const h = await harness();
  let restarted = null;
  const startRestarted = async () => {
    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: 'http://127.0.0.1:' + h.stub.port,
      clients: CLIENTS,
      grants: {
        gWorker: { repo: h.repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
        gWorkerAdv: { repo: h.repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
        gAdvisor: { repo: h.repo, clientId: 'advisor-1', role: 'Advisor', allowedTools: ['advisor_consult'] },
      },
    });
    await restarted.start();
    return (tool, extra, token = 'tokWorker') => restarted.handleToolCall(
      { tool, requestId: extra.requestId || ('crash-r-' + Math.random()), ...extra }, clientFor(token),
    );
  };
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'crash-sub', taskId: 'task-crash', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-crash', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const payload = {
      requestId: 'crash-adv-1', ...base, question: 'crash window retry', authorization: { grantId: 'gWorkerAdv' },
    };
    const first = await h.call('advisor_consult', { ...payload });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await h.gateway.stop();
    // Simulate a crash after the registry commit and before the receipt snapshot.
    const statePath = path.join(h.dsDir, 'bridge-state.json');
    const snap = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    snap.requests = [];
    fs.writeFileSync(statePath, JSON.stringify(snap), 'utf8');
    let call2 = await startRestarted();
    const retry = await call2('advisor_consult', { ...payload });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.deduplicated, true, 'crash-window retry must reuse the registry record');
    assert.equal(retry.body.bridgeRequestId, first.body.bridgeRequestId);
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(file.requests.filter((r) => r.taskId === 'task-crash').length, 1, 'no duplicate registration');
    assert.equal(file.advisorCallsByTask['task-crash'], 1, 'no duplicate budget charge');
    // Missing receipt again: same requestId with different content must conflict, not register.
    await restarted.stop();
    restarted = null;
    const snap2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    snap2.requests = [];
    fs.writeFileSync(statePath, JSON.stringify(snap2), 'utf8');
    call2 = await startRestarted();
    const conflict = await call2('advisor_consult', { ...payload, question: 'different content' });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.reason, 'idempotency-key-conflict');
    // Same question but different evidence must also conflict (full fingerprint, not bounded text).
    const evidenceConflict = await call2('advisor_consult', { ...payload, evidence: { note: 'changed evidence' } });
    assert.equal(evidenceConflict.status, 409, JSON.stringify(evidenceConflict.body));
    assert.equal(evidenceConflict.body.reason, 'idempotency-key-conflict');
    const trimFile = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(trimFile.requests.filter((r) => r.taskId === 'task-crash').length, 1);
    assert.equal(trimFile.advisorCallsByTask['task-crash'], 1);
    const poll = await call2('events_poll', { ...base, cursor: 0 });
    assert.equal(poll.status, 200);
    assert.equal(poll.body.advisorBudget.callsUsed, 1);
    assert.equal(poll.body.accepted.filter((e) => e.type === 'advisor_requested' && e.taskId === 'task-crash').length, 1);
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R3 hotfix: dead-holder lock is reclaimed while a live holder is never stolen', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'lock-sub', taskId: 'task-lock', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-lock', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const lockDir = path.join(h.dsDir, 'bridge-requests.lock');
    fs.mkdirSync(lockDir);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    assert.throws(() => process.kill(dead, 0), (error) => error.code === 'ESRCH');
    fs.writeFileSync(path.join(lockDir, `owner-${dead}-dead.json`), JSON.stringify({ pid: dead, host: os.hostname(), token: 'dead' }));
    const res = await h.call('advisor_consult', {
      requestId: 'lock-reclaim', ...base, question: 'after crash', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(fs.existsSync(lockDir), false, 'dead holder lock must be reclaimed');
    fs.mkdirSync(lockDir);
    try {
      fs.writeFileSync(path.join(lockDir, 'owner-live.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live' }));
      const blocked = await registerAdvisorRequestAsync(h.dsDir, {
        item: { id: 'live-blocked', kind: 'advisor_consult', status: 'PENDING_ADVISOR', taskId: 'task-lock-live', attempt: 1, sessionId: 's', question: 'q' },
        lockTimeoutMs: 100,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, 'advisor-registry-busy');
      assert.equal(fs.existsSync(lockDir), true, 'live holder lock must never be stolen');
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: trimmed history keeps requestId idempotency without recharging budget', async () => {
  const h = await harness();
  let restarted = null;
  const startRestarted = async () => {
    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: 'http://127.0.0.1:' + h.stub.port,
      clients: CLIENTS,
      grants: {
        gWorker: { repo: h.repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
        gWorkerAdv: { repo: h.repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
        gAdvisor: { repo: h.repo, clientId: 'advisor-1', role: 'Advisor', allowedTools: ['advisor_consult'] },
      },
    });
    await restarted.start();
    return (tool, extra, token = 'tokWorker') => restarted.handleToolCall(
      { tool, requestId: extra.requestId || ('trim-r-' + Math.random()), ...extra }, clientFor(token),
    );
  };
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'trim-sub', taskId: 'task-trim-dedup', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-trim-dedup', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const payload = {
      requestId: 'trim-dedup-q', ...base, question: 'trimmed idempotency', authorization: { grantId: 'gWorkerAdv' },
    };
    const first = await h.call('advisor_consult', { ...payload });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const ans = await h.call('advisor_consult', {
      requestId: 'trim-dedup-a', ...base, bridgeRequestId: first.body.bridgeRequestId,
      response: { recommendation: 'ok' }, authorization: { grantId: 'gAdvisor' },
    }, 'tokAdvisor');
    assert.equal(ans.status, 200, JSON.stringify(ans.body));
    // Replay while the gateway receipt is still cached must not report stale pending status.
    const cachedReplay = await h.call('advisor_consult', { ...payload });
    assert.equal(cachedReplay.status, 200, JSON.stringify(cachedReplay.body));
    assert.equal(cachedReplay.body.deduplicated, true);
    assert.equal(cachedReplay.body.queued, false, 'cached replay after answer must not report pending');
    assert.equal(cachedReplay.body.status, 'ANSWERED');
    for (let i = 0; i < 55; i += 1) {
      const other = await registerAdvisorRequestAsync(h.dsDir, {
        item: {
          id: 'trim-filler-' + i, kind: 'advisor_consult', status: 'PENDING_ADVISOR',
          taskId: 'task-trim-filler-' + i, attempt: 1, sessionId: 's-fill', question: 'fill ' + i,
        },
      });
      assert.equal(other.ok, true, JSON.stringify(other));
    }
    const answeredOthers = await withAdvisorRegistryAsync(h.dsDir, (registry) => {
      for (const request of registry.requests) {
        if (request && typeof request.taskId === 'string' && request.taskId.startsWith('task-trim-filler-')) request.status = 'ANSWERED';
      }
      return { write: true, status: 200, body: { ok: true } };
    });
    assert.equal(answeredOthers.ok, true);
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    const trimmed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(trimmed.requests.some((r) => r.taskId === 'task-trim-dedup'), false, 'display record was trimmed');
    assert.equal(trimmed.advisorCallsByTask['task-trim-dedup'], 1);
    assert.ok(trimmed.advisorRequestsByRequestId['trim-dedup-q'], 'requestId ledger survives history trim');
    await h.gateway.stop();
    const statePath = path.join(h.dsDir, 'bridge-state.json');
    const snap = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    snap.requests = [];
    fs.writeFileSync(statePath, JSON.stringify(snap), 'utf8');
    const call2 = await startRestarted();
    const retry = await call2('advisor_consult', { ...payload });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.deduplicated, true, 'trimmed history must still deduplicate by requestId');
    assert.equal(retry.body.bridgeRequestId, first.body.bridgeRequestId);
    assert.equal(retry.body.queued, false, 'answered request must not be reported as queued/pending');
    assert.equal(retry.body.status, 'ANSWERED');
    const after = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(after.advisorCallsByTask['task-trim-dedup'], 1, 'no extra budget charge after trim');
    assert.equal(after.requests.some((r) => r.taskId === 'task-trim-dedup'), false);
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R3 hotfix: idempotency fingerprint keeps __proto__ keys distinct', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'proto-sub', taskId: 'task-proto', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-proto', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const evidenceA = JSON.parse('{"__proto__":"a"}');
    const evidenceB = JSON.parse('{"__proto__":"b"}');
    const first = await h.call('advisor_consult', {
      requestId: 'proto-adv-1', ...base, question: 'proto question', evidence: evidenceA,
      authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const changed = await h.call('advisor_consult', {
      requestId: 'proto-adv-1', ...base, question: 'proto question', evidence: evidenceB,
      authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(changed.status, 409, JSON.stringify(changed.body));
    assert.equal(changed.body.reason, 'idempotency-key-conflict');
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(file.requests.filter((r) => r.taskId === 'task-proto').length, 1);
    assert.equal(file.advisorCallsByTask['task-proto'], 1);
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: requestId ledger handles constructor and __proto__ keys as own entries', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'keys-sub', taskId: 'task-keys', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-keys', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const first = await h.call('advisor_consult', {
      requestId: 'constructor', ...base, question: 'first key', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await h.call('advisor_consult', {
      requestId: '__proto__', ...base, question: 'second key', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(file.advisorRequestsByRequestId, 'constructor'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(file.advisorRequestsByRequestId, '__proto__'), true);
    assert.equal(file.advisorRequestsByRequestId.constructor.id, first.body.bridgeRequestId);
    assert.equal(file.advisorCallsByTask['task-keys'], 2);
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: inherited grant names are rejected for advisor answer authorization', async () => {
  const h = await harness();
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'grant-sub', taskId: 'task-grant', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-grant', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const queued = await h.call('advisor_consult', {
      requestId: 'grant-q', ...base, question: 'needs grant', authorization: { grantId: 'gWorkerAdv' },
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    for (const badGrant of ['constructor', '__proto__', 'toString']) {
      const denied = await h.call('advisor_consult', {
        requestId: 'grant-bad-' + badGrant, ...base, bridgeRequestId: queued.body.bridgeRequestId,
        response: { recommendation: 'should not pass' }, authorization: { grantId: badGrant },
      }, 'tokAdvisor');
      assert.equal(denied.status, 403, badGrant + ': ' + JSON.stringify(denied.body));
      assert.equal(denied.body.reason, 'invalid-or-revoked-grant');
    }
    const ok = await h.call('advisor_consult', {
      requestId: 'grant-ok', ...base, bridgeRequestId: queued.body.bridgeRequestId,
      response: { recommendation: 'legit answer' }, authorization: { grantId: 'gAdvisor' },
    }, 'tokAdvisor');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  } finally {
    await h.teardown();
  }
});

test('R3 hotfix: Pi-Web rejects cross-attempt advisor requests instead of registering dead bindings', async () => {
  const h = await harness();
  let piweb = null;
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'cross-sub', taskId: 'task-cross', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-cross', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    fs.writeFileSync(path.join(h.dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: base.taskId, sessionRef: base.sessionId,
      attempt: base.attempt, cursor: 1,
    }), 'utf8');
    const taskDir = path.join(h.dsDir, 'envelopes', base.taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: base.taskId, package: null }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '2.dispatched.json'), JSON.stringify({ attempt: base.attempt + 1, class: 'dispatched' }), 'utf8');
    piweb = await openPiWebWorkbenchForHotfix(h.repo, 'sess-pw-cross');
    piweb.claim.data.onMessage({ type: 'set-advisor-mode', mode: 'manual' });
    piweb.claim.data.onMessage({ type: 'advisor-consult', question: 'cross attempt request' });
    const history = await waitForPiWebHistory(piweb.claim, (list) => list.length >= 1);
    assert.equal(history.length, 1, JSON.stringify(history));
    assert.equal(history[0].status, 'REJECTED', 'cross-attempt binding must be rejected locally');
    assert.match(history[0].recommendation, /不一致/);
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    assert.equal(fs.existsSync(regPath), false, 'rejected binding must not write a registry record');
    assert.equal(piweb.claim.data.props().advisor.callsUsed, 0);
  } finally {
    await piweb?.close?.();
    await h.teardown();
  }
});

test('R3 hotfix: stale cached queued receipt reconciles with answered registry after restart', async () => {
  const h = await harness();
  let restarted = null;
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'ans-cache-sub', taskId: 'task-ans-cache', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-ans-cache', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    const payload = {
      requestId: 'ans-cache-q', ...base, question: 'cache reconcile', authorization: { grantId: 'gWorkerAdv' },
    };
    const first = await h.call('advisor_consult', { ...payload });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const ans = await h.call('advisor_consult', {
      requestId: 'ans-cache-a', ...base, bridgeRequestId: first.body.bridgeRequestId,
      response: { recommendation: 'ok' }, authorization: { grantId: 'gAdvisor' },
    }, 'tokAdvisor');
    assert.equal(ans.status, 200, JSON.stringify(ans.body));
    await h.gateway.stop();
    const statePath = path.join(h.dsDir, 'bridge-state.json');
    const snap = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const receiptEntry = (snap.requests || []).find((entry) => entry && entry[0] === 'ans-cache-q');
    assert.ok(receiptEntry, 'queued receipt must exist in snapshot');
    receiptEntry[1].body = { ...receiptEntry[1].body, queued: true, status: 'PENDING_ADVISOR' };
    fs.writeFileSync(statePath, JSON.stringify(snap), 'utf8');
    restarted = createOpsPiWebGateway({
      repoRoot: h.repo,
      piWebBaseUrl: 'http://127.0.0.1:' + h.stub.port,
      clients: CLIENTS,
      grants: {
        gWorker: { repo: h.repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
        gWorkerAdv: { repo: h.repo, clientId: 'worker-1', allowedTools: ['advisor_consult'] },
        gAdvisor: { repo: h.repo, clientId: 'advisor-1', role: 'Advisor', allowedTools: ['advisor_consult'] },
      },
    });
    await restarted.start();
    const call2 = (tool, extra, token = 'tokWorker') => restarted.handleToolCall(
      { tool, requestId: extra.requestId || ('ans-r-' + Math.random()), ...extra }, clientFor(token),
    );
    const replay = await call2('advisor_consult', { ...payload });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.deduplicated, true);
    assert.equal(replay.body.queued, false, 'stale queued receipt must reconcile with answered registry');
    assert.equal(replay.body.status, 'ANSWERED');
    assert.equal(replay.body.bridgeRequestId, first.body.bridgeRequestId);
    const file = JSON.parse(fs.readFileSync(path.join(h.dsDir, 'bridge-requests.json'), 'utf8'));
    assert.equal(file.advisorCallsByTask['task-ans-cache'], 1);
    assert.equal(file.requests.find((r) => r.id === first.body.bridgeRequestId).status, 'ANSWERED');
  } finally {
    await restarted?.stop().catch(() => {});
    await h.teardown();
  }
});

test('R3 hotfix: Pi-Web re-verifies live binding inside registration when snapshot is stale', async () => {
  const h = await harness();
  let piweb = null;
  try {
    const submitted = await h.call('task_submit', {
      requestId: 'stale-snap-sub', taskId: 'task-stale-snap', prompt: 'build', authorization: { grantId: 'gWorker' },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const base = { taskId: 'task-stale-snap', attempt: submitted.body.attempt, sessionId: submitted.body.sessionId };
    fs.writeFileSync(path.join(h.dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: base.taskId, sessionRef: base.sessionId,
      attempt: base.attempt, cursor: 1,
    }), 'utf8');
    const taskDir = path.join(h.dsDir, 'envelopes', base.taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: base.taskId, package: null }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ attempt: base.attempt, class: 'dispatched' }), 'utf8');
    piweb = await openPiWebWorkbenchForHotfix(h.repo, 'sess-pw-stale-snap');
    assert.equal(piweb.claim.data.props().envelope.attempt, base.attempt);
    // Envelope advances after the workbench snapshot was taken; the session stays on attempt 1.
    fs.writeFileSync(path.join(taskDir, '2.dispatched.json'), JSON.stringify({ attempt: base.attempt + 1, class: 'dispatched' }), 'utf8');
    piweb.claim.data.onMessage({ type: 'set-advisor-mode', mode: 'manual' });
    piweb.claim.data.onMessage({ type: 'advisor-consult', question: 'stale snapshot request' });
    const history = await waitForPiWebHistory(piweb.claim, (list) => list.length >= 1);
    assert.equal(history.length, 1, JSON.stringify(history));
    assert.equal(history[0].status, 'REJECTED', 'live binding re-check must reject a stale snapshot');
    assert.equal(history[0].failureReason, 'advisor-binding-stale');
    assert.match(history[0].recommendation, /绑定已变化/);
    const regPath = path.join(h.dsDir, 'bridge-requests.json');
    assert.equal(fs.existsSync(regPath), false, 'rejected stale binding must not write a registry record');
  } finally {
    await piweb?.close?.();
    await h.teardown();
  }
});

// ---------------------------------------------------------------- R4 #35 residual coverage
test('R4 advisor runner parser: Node fixture stdout yields the same structured contract on every platform', () => {
  const runFixture = (fixture) => spawnSync(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', fixture], { encoding: 'utf8' }).stdout;
  const structured = parseAdvisorRunnerOutput(runFixture('{"recommendation":"跨平台建议","risks":["r"],"verifications":["v"],"usage":{"total_tokens":9}}'));
  assert.equal(structured.ok, true, JSON.stringify(structured));
  assert.equal(structured.validated.recommendation, '跨平台建议');
  assert.deepEqual(structured.validated.risks, ['r']);
  assert.deepEqual(structured.tokens, { total_tokens: 9 });

  const wrapped = parseAdvisorRunnerOutput(runFixture('{"result":"{\\"recommendation\\":\\"wrapped\\"}"}'));
  assert.equal(wrapped.ok, true, JSON.stringify(wrapped));
  assert.equal(wrapped.validated.recommendation, 'wrapped');

  const arbitrary = parseAdvisorRunnerOutput(runFixture('this is arbitrary stdout, not JSON'));
  assert.equal(arbitrary.ok, false);
  assert.equal(arbitrary.reason, 'advisor-response-not-structured');

  const malformed = parseAdvisorRunnerOutput(runFixture('{"recommendation":"ok","risks":[123]}'));
  assert.equal(malformed.ok, false);
  assert.equal(malformed.reason, 'invalid-risks-item');
});

test('R4 serve-gateway CLI: DEEPSTACK_BRIDGE_CONFIG env entry starts and invalid env config fails closed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r4-gw-env-'));
  const repo = makeTempGitRepo('ds-r4-gw-env-repo-');
  let child = null;
  try {
    const cli = path.join(ROOT, 'adapters/mcp-bridge/serve-gateway.mjs');
    const runOnce = (args, env) => new Promise((resolve) => {
      const p = spawn(process.execPath, [cli, ...args], { env, shell: false });
      let out = ''; let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (code) => resolve({ code, out, err }));
    });
    const invalidPath = path.join(tmp, 'invalid.json');
    fs.writeFileSync(invalidPath, JSON.stringify({
      schema: 1, repoRoot: repo, environment: 'isolated-experimental-lab',
      clients: [{ clientId: 'w', hostId: 'h', role: 'Worker' }],
    }), 'utf8');
    const invalid = await runOnce([], { ...process.env, DEEPSTACK_BRIDGE_CONFIG: invalidPath });
    assert.equal(invalid.code, 2);
    assert.match(invalid.err, /client-token-required/);

    let port = 0;
    for (let attempt = 0; attempt < 3 && !port; attempt += 1) {
      const probe = http.createServer();
      await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const candidate = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      try {
        const workerToken = 'worker-token-env-cli-0123456789';
        const configPath = path.join(tmp, 'gateway-env.json');
        fs.writeFileSync(configPath, JSON.stringify({
          schema: 1, repoRoot: repo, port: candidate, piWebBaseUrl: 'http://127.0.0.1:1', environment: 'isolated-experimental-lab',
          clients: [{ tokenEnv: 'DS_R4_ENV_WORKER_TOKEN', clientId: 'worker-env-1', hostId: 'pi-web', role: 'Worker' }],
          grants: [{ id: 'gWorkerEnv', clientId: 'worker-env-1', allowedTools: ['project_query'] }],
        }), 'utf8');
        child = spawn(process.execPath, [cli], {
          env: { ...process.env, DEEPSTACK_BRIDGE_CONFIG: configPath, DS_R4_ENV_WORKER_TOKEN: workerToken },
          shell: false,
        });
        let stdout = '';
        let stderr = '';
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`gateway did not start: ${stdout} ${stderr}`)), 8000);
          child.stdout.on('data', (d) => {
            stdout += d;
            if (stdout.includes('已监听')) { clearTimeout(timer); resolve(); }
          });
          child.stderr.on('data', (d) => { stderr += d; });
          child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`gateway exited ${code}: ${stderr}`)); });
        });
        assert.equal(stdout.includes(workerToken), false, 'tokens must never be printed');
        port = candidate;
        const base = `http://127.0.0.1:${port}`;
        const health = await fetch(`${base}/health`).then((r) => r.json());
        assert.equal(health.ok, true);
        const denied = await fetch(`${base}/bridge/call`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool: 'project_query', requestId: 'env-0' }),
        });
        assert.equal(denied.status, 401);
        const ok = await fetch(`${base}/bridge/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
          body: JSON.stringify({ tool: 'project_query', requestId: 'env-1' }),
        });
        assert.equal(ok.status, 200);
        const body = await ok.json();
        assert.equal(body.ok, true);
      } catch (err) {
        if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise((resolve) => { child.once('close', resolve); setTimeout(resolve, 1500); }); }
        child = null;
        if (port || attempt === 2) throw err;
      }
    }
    assert.ok(port > 0, 'env-config gateway must have started');
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((resolve) => { child.once('close', resolve); setTimeout(resolve, 1500); });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R4 MiniApp runtime: all eight renderers execute against a stub bridge and render distinct page projections', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r4-miniapp-runtime-'));
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      const tool = body.tool;
      const payloads = {
        project_query: {
          ok: true, environment: 'isolated-experimental-lab', repoRoot: '/tmp/stub-repo', head: 'abcdef1234567890',
          lease: { status: 'UNLOCKED', owner: 'stub-owner' }, activeTasks: ['task-runtime-1'],
          supportedTools: ['project_query', 'task_status'],
          recovery: { stateReadable: true, executionReconciled: 'RECONCILED', storageSettled: true, problemCodes: ['stub-problem-code'], next: [{ command: 'node scripts/project-doctor.mjs', reason: 'stub-next-reason' }] },
          metrics: { totalCalls: 7, failedCalls: 1, sampleSize: 5, p50Ms: 12, p95Ms: 45, byTool: { stubtool: { calls: 7, failed: 1 } } },
          bridgeSession: { status: 'CONNECTED', taskId: 'task-runtime-1', sessionRef: 'sess-stub-1', attempt: 1, lifecyclePhase: 'running', cursor: 4, lastUpdatedAt: '2026-12-16T00:00:00Z' },
        },
        task_status: {
          ok: true, taskId: 'task-runtime-1', sessionId: 'sess-stub-1', attempt: 2, lifecyclePhase: 'running', sse: 'connected', cursor: 3,
          envelope: { state: 'dispatched', candidateHeadSha: 'sha-stub-head', candidateTreeSha: 'tree-stub' },
          piWeb: { reachable: true, running: true, lease: { status: 'LOCKED' } },
        },
        events_poll: {
          ok: true, accepted: [{ seq: 1, type: 'dispatched', ts: 't1' }],
          advisorBudget: { callsUsed: 1, maxCallsPerTask: 3 },
          advisorRequests: [{ id: 'adv-req-1', status: 'ANSWERED', question: 'stub-question', boundedBytes: 123, recommendation: 'stub-recommendation', risks: ['stub-risk'], verifications: ['stub-verify'], requestedBy: { clientId: 'worker-1', hostId: 'pi-web' }, answeredBy: { clientId: 'advisor-1', hostId: 'advisor-host', role: 'Advisor' }, createdAt: 't', answeredAt: 't2' }],
          pendingRequests: [],
        },
        claimable_tasks: { ok: true, tasks: [{ taskId: 'task-claim-1', state: 'dispatched', attempt: 1, candidateHeadSha: 'sha-claim' }] },
        evidence_query: {
          ok: true,
          envelopeVerify: { status: 'PASS', problems: [], view: { taskId: 'task-runtime-1', state: 'completed', attempt: 2, candidateHeadSha: 'sha-evid', candidateTreeSha: 'tree-evid', notes: ['stub-note'] } },
          reviewEvidence: { status: 'PASS', reviewerClientId: 'reviewer-1', reviewerHostId: 'minimax-code', reviewerSessionId: 'sess-review', taskId: 'task-runtime-1', attempt: 2, candidateSha: 'sha-evid', candidateTree: 'tree-evid', independence: 'independent', identityTrust: 'caller-declared', evidenceAuthority: 'experimental-isolated-lab', formalAcceptanceGranted: false, recordedAt: 't', evidenceRefs: ['ref-1'], summary: 'stub-review-summary' },
          ciEvidence: { status: 'PASS', commitSha: 'sha-evid' },
        },
        advisor_consult: { ok: true, bridgeRequestId: 'br-1' },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payloads[tool] || { ok: false, reason: 'unknown-tool' }));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const stubBase = `http://127.0.0.1:${stub.address().port}`;
  const staged = stageMiniMaxPackage(path.join(tmp, 'pkg'));
  const { start } = await import(pathToFileURL(staged.miniappEntry).href);
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const app = await start({
    pluginId: 'deepstack-console', pluginRoot: staged.outDir, dataDir: path.join(tmp, 'data'),
    listen: { host: '127.0.0.1', port }, signal: new AbortController().signal,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });
  try {
    const appBase = `http://127.0.0.1:${port}`;
    const configured = await fetch(`${appBase}/api/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'configure', bridgeUrl: stubBase }),
    }).then((r) => r.json());
    assert.equal(configured.ok, true);
    const html = await fetch(`${appBase}/`).then((r) => r.text());
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match, 'served HTML must contain the client script');

    const elements = new Map();
    class El {
      constructor(id = null) {
        this.id = id; this._html = ''; this.textContent = ''; this.className = ''; this.value = '';
        this.disabled = false; this.style = {}; this._attrs = {}; this._listeners = {}; this._children = [];
      }
      set innerHTML(v) {
        this._html = String(v);
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!elements.has(m[1])) elements.set(m[1], new El(m[1]));
        }
        if (this.id === 'tabs') {
          this._children = [];
          for (const m of this._html.matchAll(/<button[^>]*data-view="([^"]+)"[^>]*>/g)) {
            const btn = new El();
            btn._attrs['data-view'] = m[1];
            this._children.push(btn);
          }
        }
      }
      get innerHTML() { return this._html; }
      addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
      click() { for (const fn of this._listeners.click || []) fn(); }
      getAttribute(name) { return this._attrs[name] ?? null; }
      querySelectorAll(sel) { return sel === '[data-view]' ? this._children : []; }
    }
    const document = {
      documentElement: {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new El(id));
        return elements.get(id);
      },
    };
    const store = new Map();
    const localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const wrappedFetch = (input, init) => {
      const target = typeof input === 'string' && input.startsWith('/') ? appBase + input : String(input);
      return fetch(target, init);
    };
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`timeout waiting for ${label}`);
    };
    vm.runInNewContext(match[1], {
      document, localStorage, fetch: wrappedFetch, setTimeout, clearTimeout, console,
    }, { filename: 'miniapp-client.js' });
    const output = document.getElementById('output');
    await waitFor(() => output.innerHTML.includes('/tmp/stub-repo'), 'overview render');
    const expectations = [
      ['overview', ['/tmp/stub-repo', 'abcdef1234567890', 'stub-owner']],
      ['tasks', ['task-runtime-1', 'sess-stub-1', 'sha-stub-head', 'task-claim-1', 'sha-claim']],
      ['verification', ['sha-evid', 'stub-review-summary', 'experimental-isolated-lab', 'NOT_QUALIFIED']],
      ['recovery', ['stub-problem-code', 'stub-next-reason', 'RECONCILED']],
      ['performance', ['stubtool', '45', '7']],
      ['advisor', ['adv-req-1', 'stub-question', 'stub-recommendation', 'stub-risk', 'stub-verify']],
      ['remote', ['sess-stub-1', 'CONNECTED', stubBase]],
      ['settings', ['f-bridgeUrl', 'f-clientToken', 'f-grantId', stubBase]],
    ];
    for (const [view, needles] of expectations) {
      const tabs = document.getElementById('tabs');
      const btn = tabs.querySelectorAll('[data-view]').find((b) => b.getAttribute('data-view') === view);
      assert.ok(btn, `tab button ${view} must exist`);
      btn.click();
      await waitFor(() => needles.every((n) => output.innerHTML.includes(n)), `${view} render`);
    }
  } finally {
    await app.dispose();
    stub.closeAllConnections?.();
    await new Promise((resolve) => stub.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R4 workbench props: bounded readonly GitHub/OPS task-views.json projects into issues/ops only when connectors are enabled', async () => {
  const repo = makeTempGitRepo('ds-r4-task-views-');
  try {
    const dsDir = path.join(repo, '.git', 'deepstack');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'workbench-prefs.json'), JSON.stringify({
      schema: 1, connectors: { github: true, ops: true },
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'task-views.json'), JSON.stringify({
      schema: 1, limit: 10,
      sources: { github: { ok: true, status: 'AVAILABLE', count: 1 }, ops: { ok: true, status: 'AVAILABLE', count: 1 } },
      items: [
        { source: 'github', id: '44', number: 44, title: 'R4 isolated OPS', state: 'open', labels: ['v0.3.15'], updatedAt: '2026-12-16T00:00:00Z' },
        { source: 'ops', id: 'task-view-1', taskId: 'task-view-1', title: 'Remote task', status: 'running', attempt: 2, updatedAt: '2026-12-16T00:00:00Z' },
        { source: 'github', id: '', title: 'empty id is dropped' },
      ],
    }), 'utf8');
    const cmds = new Map();
    const emitted = [];
    const ext = createDeepStackExtension({ version: CANONICAL_VERSION });
    ext.register({
      on: () => {},
      registerCommand: (n, o) => cmds.set(n, o),
      registerTool: () => {},
      events: { emit: (ch, data) => emitted.push({ ch, data }) },
    });
    let props = null;
    await cmds.get('deepstack').handler('', {
      mode: 'tui',
      cwd: repo,
      ui: {
        custom: async (factory) => {
          const comp = factory({ requestRender: () => {} }, {}, {}, () => {});
          const claim = emitted.find((e) => e.ch === 'pi-web/v1/claim-ui');
          assert.ok(claim);
          props = claim.data.props().view.local;
          assert.equal(props.tasks.items.issues.length, 1);
          assert.equal(props.tasks.items.issues[0].id, '44');
          assert.equal(props.tasks.items.issues[0].status, 'open');
          assert.match(props.tasks.items.issues[0].title, /R4 isolated OPS/);
          assert.equal(props.tasks.items.ops.length, 1);
          assert.equal(props.tasks.items.ops[0].id, 'task-view-1');
          assert.equal(props.tasks.items.ops[0].attempt, 2);
          const sources = props.tasks.sources;
          assert.equal(sources.find((s) => s.id === 'issues').count, 1);
          assert.equal(sources.find((s) => s.id === 'ops').count, 1);
          comp.handleInput('q');
        },
      },
    });
    assert.ok(props, 'workbench props must be rendered');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R5 compatibility: v0.3.14 workbench/bridge/envelope state reads unchanged under 0.3.15', async () => {
  const repo = makeTempGitRepo('ds-r5-compat-');
  try {
    const dsDir = path.join(repo, '.git', 'deepstack');
    const taskDir = path.join(dsDir, 'envelopes', 'task-legacy');
    fs.mkdirSync(taskDir, { recursive: true });
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
    fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: 'task-legacy', package: null }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ attempt: 1, class: 'dispatched', baselineHeadSha: head }), 'utf8');
    fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ attempt: 1, class: 'terminal', candidateHeadSha: head, candidateTreeSha: tree }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({
      schema: 1, status: 'CONNECTED', taskId: 'task-legacy', sessionRef: 'pw-legacy-session', attempt: 1, cursor: 2,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'workbench-prefs.json'), JSON.stringify({
      schema: 1, advisorMode: 'manual', searchRewriteEnabled: true, locale: 'en', viewMode: 'remote',
      controlProvider: 'local', connectors: { github: true, ops: true },
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), JSON.stringify({
      taskId: 'task-legacy', attempt: 1, reviewerClientId: 'reviewer-1', reviewerHostId: 'minimax-code',
      reviewerSessionId: 'sess-legacy-review', candidateSha: head, candidateTree: tree, status: 'PASS',
      independence: 'separate-session', identityTrust: 'caller-declared', evidenceAuthority: 'experimental-isolated-lab',
      evidenceRefs: ['legacy-ref'], recordedAt: '2026-12-15T00:00:00.000Z', formalAcceptanceGranted: false,
    }), 'utf8');
    fs.writeFileSync(path.join(dsDir, 'bridge-requests.json'), JSON.stringify({ schema: 1, requests: [] }), 'utf8');
    const snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: ROOT, gitStatus: 'CLEAN' });
    assert.equal(snap.bridgeSession.status, 'CONNECTED');
    assert.equal(snap.bridgeSession.sessionRef, 'pw-legacy-session');
    assert.equal(snap.taskId, 'task-legacy');
    assert.equal(snap.attempt, 1);
    assert.equal(snap.candidateHead, head);
    assert.equal(snap.candidateTree, tree);
    assert.equal(snap.reviewRecord.reviewerSessionId, 'sess-legacy-review');
    assert.equal(snap.reviewEvidenceGrade, 'experimental-isolated-lab');
    assert.equal(snap.reviewRecord.formalAcceptanceGranted, false);
    assert.equal(Array.isArray(snap.taskList), true);
    const prefs = await loadWorkbenchPrefsAsync(snap.dsDir);
    assert.equal(prefs.advisorMode, 'manual');
    assert.equal(prefs.searchRewriteEnabled, true);
    assert.equal(prefs.locale, 'en');
    assert.equal(prefs.viewMode, 'remote');
    assert.equal(prefs.controlProvider, 'local');
    assert.deepEqual(prefs.connectors, { github: true, ops: true });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
