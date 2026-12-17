import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';
import { summarizeAssistantStepFromEvent } from '../extensions/deepstack-pi/lib/advisor-hooks.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  const g = (args) => {
    const res = spawnGit(args, { cwd: dir });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
    return res;
  };
  g(['init']);
  g(['add', '.']);
  g(['-c', 'user.email=test@local', '-c', 'user.name=test', 'commit', '-m', 'init']);
}

function createMockPiHost({ sessionId = 'sess-hook', cwd }) {
  const handlers = new Map();
  const tools = new Map();
  const activeTools = ['read', 'bash'];
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    registerCommand() {},
    registerTool(def) {
      if (!def || typeof def.name !== 'string') return;
      tools.set(def.name, def);
      if (!activeTools.includes(def.name)) activeTools.push(def.name);
    },
    getAllTools() { return [...tools.values()].map((tool) => ({ name: tool.name })); },
    getActiveTools() { return [...activeTools]; },
    setActiveTools(names) {
      const next = (Array.isArray(names) ? names : []).filter((name) => name === 'read' || name === 'bash' || tools.has(name));
      activeTools.splice(0, activeTools.length, ...next);
    },
  };
  const makeCtx = () => ({
    mode: 'rpc',
    hasUI: true,
    cwd,
    model: { provider: 'mock', id: 'mock-flash' },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => path.join(cwd, sessionId + '.jsonl') },
    ui: { setStatus() {}, setWidget() {}, notify() {} },
  });
  async function emit(eventName, payload = {}) {
    const list = handlers.get(eventName) || [];
    const out = [];
    for (const fn of list) out.push(await fn(payload, makeCtx()));
    return out;
  }
  return { pi, emit, tools, makeCtx, activeTools };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

function answerAdvisorRequest(dsDir, requestId, { risks = [], recommendation = 'ok' } = {}) {
  const file = path.join(dsDir, 'bridge-requests.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  const item = registry.requests.find((r) => r && (r.id === requestId || r.requestId === requestId));
  assert.ok(item, 'pending advisor request must exist in registry');
  item.status = 'ANSWERED';
  item.recommendation = recommendation;
  item.risks = risks;
  item.verifications = [];
  item.adopted = null;
  item.answeredAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(registry, null, 2));
}

function seedRepo(t, { sessionId, advisorMode = 'bounded-auto' }) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-adv2-ext-')), 'repo');
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 4 }));
  initGitRepo(dir);
  const dsDir = path.join(dir, '.git', 'deepstack');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({
    schema: 1, status: 'CONNECTED', taskId: 'task-' + sessionId, attempt: 1, sessionRef: sessionId,
  }));
  if (advisorMode) {
    fs.writeFileSync(path.join(dsDir, 'workbench-prefs.json'), JSON.stringify({ schema: 1, advisorMode }));
  }
  return { dir, dsDir };
}

function assistantMessage(i, extra = {}) {
  return { role: 'assistant', id: 'm' + i, content: 'assistant step ' + i, ...extra };
}

test('advisor v2 Pi hooks: one assistant message = one step; periodic review dispatches once and pending does not duplicate', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-hook' });
  const host = createMockPiHost({ sessionId: 'sess-hook', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);

  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'start work' });
  let entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.mode, 'bounded-auto');
  assert.equal(entry.advisorV2.owner, 'extension');
  assert.equal(entry.advisorV2.turnId, 1);
  assert.equal(entry.advisorV2.stepsThisTurn, 0);
  assert.equal(host.activeTools.includes('advisor_consult'), false, 'proactive mode removes the main model advisor tool');

  await host.emit('agent_end', { messages: [assistantMessage(1, { toolCalls: [{}, {}, {}] })] });
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 1, 'multi-tool assistant message counts as one step');
  assert.equal(entry.advisorV2.callsThisTurn, 0);
  await host.emit('agent_end', { messages: [assistantMessage(1, { toolCalls: [{}, {}, {}] })] });
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 1, 'duplicate message id is skipped');
  assert.equal(fs.existsSync(path.join(dsDir, 'advisor-v2-state.json')), true);

  for (let i = 2; i <= 9; i += 1) {
    await host.emit('agent_end', { messages: [assistantMessage(i)] });
  }
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 9);
  assert.equal(entry.advisorV2.pending, null);

  await host.emit('agent_end', { messages: [assistantMessage(10)] });
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 10);
  assert.equal(entry.advisorV2.callsThisTurn, 1);
  assert.ok(entry.advisorV2.pending && typeof entry.advisorV2.pending.requestId === 'string');
  const pendingId = entry.advisorV2.pending.requestId;
  const registry = JSON.parse(fs.readFileSync(path.join(dsDir, 'bridge-requests.json'), 'utf8'));
  const requests = registry.requests.filter((r) => r.id === pendingId);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].status, 'PENDING_ADVISOR');
  assert.equal(requests[0].kind, 'advisor_consult');
  assert.equal(requests[0].executionKind, 'advisor-v2-periodic');
  assert.equal(requests[0].taskId, 'task-sess-hook');
  assert.equal(requests[0].attempt, 1);
  assert.equal(requests[0].sessionId, 'sess-hook');
  assert.ok(requests[0].boundedBytes <= 24 * 1024);

  await host.emit('agent_end', { messages: [assistantMessage(11)] });
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 11);
  assert.equal(entry.advisorV2.callsThisTurn, 1, 'pending advice must not be duplicated');
  assert.equal(entry.advisorV2.pending.requestId, pendingId);
  const registryAfter = JSON.parse(fs.readFileSync(path.join(dsDir, 'bridge-requests.json'), 'utf8'));
  assert.equal(registryAfter.requests.filter((r) => r.status === 'PENDING_ADVISOR').length, 1);

  await host.emit('before_agent_start', { messageType: 'user', prompt: 'new user turn' });
  entry = ext.store.findBySessionId('sess-hook')[0];
  assert.equal(entry.advisorV2.turnId, 2);
  assert.equal(entry.advisorV2.stepsThisTurn, 0);
  assert.equal(entry.advisorV2.callsThisTurn, 0);
  assert.equal(entry.advisorV2.pending, null);
  assert.ok(entry.advisorV2.invalidatedRequestIds.includes(pendingId));
  const persisted = JSON.parse(fs.readFileSync(path.join(dsDir, 'advisor-v2-state.json'), 'utf8'));
  assert.equal(persisted.turnId, 2);
  assert.equal(persisted.pending, null);

  const props = ext.store.findBySessionId('sess-hook')[0];
  assert.ok(props.advisorV2);
});

test('advisor v2 Pi hooks: native owner and off mode never dispatch an extension-loop consult', async (t) => {
  for (const scenario of [{ sessionId: 'sess-native', native: true, mode: 'bounded-auto' }, { sessionId: 'sess-off', native: false, mode: null }]) {
    const { dir, dsDir } = seedRepo(t, { sessionId: scenario.sessionId, advisorMode: scenario.mode });
    const host = createMockPiHost({ sessionId: scenario.sessionId, cwd: dir });
    if (scenario.native) {
      host.activeTools.push('advisor_consult'); // host-provided native tool must survive before_agent_start
    }
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {}, nativeAdvisorAvailable: scenario.native });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });
    await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
    assert.equal(host.activeTools.includes('advisor_consult'), scenario.native === true,
      'native owner keeps the host advisor tool; off mode removes the extension tool');
    for (let i = 1; i <= 12; i += 1) {
      await host.emit('agent_end', { messages: [assistantMessage(i)] });
    }
    const entry = ext.store.findBySessionId(scenario.sessionId)[0];
    assert.equal(entry.advisorV2.callsThisTurn, 0);
    assert.equal(entry.advisorV2.pending, null);
    if (scenario.native) {
      assert.equal(entry.advisorV2.owner, 'native');
    } else {
      assert.equal(entry.advisorV2.mode, 'off');
      assert.equal(entry.advisorV2.owner, 'none');
    }
    assert.equal(fs.existsSync(path.join(dsDir, 'bridge-requests.json')), false);
  }
});
test('advisor v2 Pi hooks: on-demand manual mode exposes the tool, waits for the answer and records it', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-manual', advisorMode: 'manual' });
  const host = createMockPiHost({ sessionId: 'sess-manual', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  assert.equal(host.activeTools.includes('advisor_consult'), true, 'manual mode exposes the advisor tool');
  const tool = host.tools.get('advisor_consult');
  assert.ok(tool && typeof tool.execute === 'function');

  const ctx = host.makeCtx();
  const pending = tool.execute('call-1', { question: 'Should we proceed?' }, null, null, ctx);
  let resolved = false;
  pending.then(() => { resolved = true; });
  const registryPath = path.join(dsDir, 'bridge-requests.json');
  assert.equal(await waitFor(() => fs.existsSync(registryPath)), true);
  let item = null;
  assert.equal(await waitFor(() => {
    const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    item = reg.requests.find((r) => r && r.kind === 'advisor_consult' && r.status === 'PENDING_ADVISOR');
    return Boolean(item);
  }), true);
  assert.equal(item.requestId, item.id, 'v2 requestId is stored in the registry for result correlation');
  assert.equal(typeof item.requestFingerprint, 'string');
  assert.ok(item.requestFingerprint.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(resolved, false, 'tool call is paused while advisor advice is pending');
  answerAdvisorRequest(dsDir, item.id, { risks: ['risk-1'], recommendation: 'proceed carefully' });
  const result = await pending;
  assert.equal(result.details.ok, true);
  assert.equal(result.details.status, 'CONCERNS');
  assert.deepEqual(result.details.concerns, ['risk-1']);
  assert.equal(result.details.authority, 'advisory-only');
  const entry = ext.store.findBySessionId('sess-manual')[0];
  assert.equal(entry.advisorV2.pending, null);
  assert.equal(entry.advisorV2.callsThisTurn, 1);
  assert.equal(entry.advisorV2.lastOutcome.status, 'CONCERNS');
  const persisted = JSON.parse(fs.readFileSync(path.join(dsDir, 'advisor-v2-state.json'), 'utf8'));
  assert.equal(persisted.lastOutcome.status, 'CONCERNS');
});

test('advisor v2 Pi hooks: final review pauses on a pending answer, continues on bounded concerns and clears on clean answer', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-final', advisorMode: 'bounded-auto' });
  const host = createMockPiHost({ sessionId: 'sess-final', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  await host.emit('agent_end', { messages: [assistantMessage(1)] });
  const entry = ext.store.findBySessionId('sess-final')[0];
  assert.equal(entry.advisorV2.stepsThisTurn, 1);

  let settleDone = false;
  const settle1 = host.emit('agent_before_settle', { outcome: 'completed', continue: false }).then((r) => { settleDone = true; return r; });
  assert.equal(await waitFor(() => entry.advisorV2.pending?.kind === 'final'), true);
  const pending1 = entry.advisorV2.pending.requestId;
  assert.equal(await waitFor(() => fs.existsSync(path.join(dsDir, 'bridge-requests.json'))), true);
  let recorded = null;
  assert.equal(await waitFor(() => {
    const reg = JSON.parse(fs.readFileSync(path.join(dsDir, 'bridge-requests.json'), 'utf8'));
    recorded = reg.requests.find((r) => r && r.id === pending1);
    return Boolean(recorded);
  }), true);
  assert.equal(recorded.requestId, pending1);
  assert.equal(recorded.executionKind, 'advisor-v2-final');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(settleDone, false, 'settlement pauses while final advice is pending');
  answerAdvisorRequest(dsDir, pending1, { risks: ['fix-x'], recommendation: 'address x' });
  const results1 = await settle1;
  assert.equal(results1[0].continue, true);
  assert.equal(results1[0].entries[0].type, 'custom_message');
  assert.match(results1[0].entries[0].content, /fix-x/);
  assert.equal(entry.advisorV2.finalGate.status, 'BLOCKED');
  assert.equal(entry.advisorV2.correctionRounds, 1);
  assert.equal(entry.advisorV2.lastOutcome.status, 'CONCERNS');

  await host.emit('agent_end', { messages: [assistantMessage(2)] });
  assert.equal(entry.advisorV2.stepsThisTurn, 2);
  const settle2 = host.emit('agent_before_settle', { outcome: 'completed', continue: false });
  assert.equal(await waitFor(() => entry.advisorV2.pending?.kind === 'final' && entry.advisorV2.pending.requestId !== pending1), true);
  const pending2 = entry.advisorV2.pending.requestId;
  assert.equal(await waitFor(() => {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(dsDir, 'bridge-requests.json'), 'utf8'));
      return reg.requests.some((r) => r && r.id === pending2);
    } catch { return false; }
  }), true);
  answerAdvisorRequest(dsDir, pending2, { risks: [], recommendation: 'looks good' });
  const results2 = await settle2;
  assert.equal(results2[0], undefined);
  assert.equal(entry.advisorV2.finalGate.status, 'CLEARED');
  assert.equal(entry.advisorV2.lastOutcome.status, 'NO_CONCERNS');
  assert.equal(entry.advisorV2.callsThisTurn, 2);
});

test('advisor v2 Pi hooks: final review timeout blocks the final gate without hanging settlement', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-timeout', advisorMode: 'bounded-auto' });
  const host = createMockPiHost({ sessionId: 'sess-timeout', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  const entry = ext.store.findBySessionId('sess-timeout')[0];
  entry.advisorV2.policy.timeoutMs = 150;
  await host.emit('agent_end', { messages: [assistantMessage(1)] });
  const started = Date.now();
  const results = await host.emit('agent_before_settle', { outcome: 'completed', continue: false });
  assert.equal(results[0], undefined);
  assert.ok(Date.now() - started < 2000);
  assert.equal(entry.advisorV2.finalGate.status, 'BLOCKED');
  assert.equal(entry.advisorV2.finalGate.reason, 'final-review-timeout');
  assert.equal(entry.advisorV2.lastOutcome.status, 'TIMEOUT');
  assert.equal(entry.advisorV2.pending, null);
  assert.equal(fs.existsSync(path.join(dsDir, 'advisor-v2-state.json')), true);
});
test('advisor step digest ignores message id so repeated identical work deduplicates', () => {
  const a = summarizeAssistantStepFromEvent({ messages: [{ role: 'assistant', id: 'msg-a', content: 'same delivery text' }] });
  const b = summarizeAssistantStepFromEvent({ messages: [{ role: 'assistant', id: 'msg-b', content: 'same delivery text' }] });
  assert.notEqual(a.messageId, b.messageId);
  assert.equal(a.contentDigest, b.contentDigest);
  const c = summarizeAssistantStepFromEvent({ messages: [{ role: 'assistant', id: 'msg-c', content: 'different text' }] });
  assert.notEqual(a.contentDigest, c.contentDigest);
});
test('advisor v2 Pi hooks: every completed assistant message in one run is one step and message_end/agent_end dedupe', async (t) => {
  const { dir } = seedRepo(t, { sessionId: 'sess-multi', advisorMode: 'bounded-auto' });
  const host = createMockPiHost({ sessionId: 'sess-multi', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'run a tool loop' });
  const entry = ext.store.findBySessionId('sess-multi')[0];
  // Real Pi AssistantMessage has no id; timestamp/responseId identifies the completed response.
  const m1 = { role: 'assistant', timestamp: 1001, responseId: 'resp-1', content: [{ type: 'text', text: 'first' }, { type: 'toolCall', id: 't1', name: 'read' }] };
  const m2 = { role: 'assistant', timestamp: 1002, responseId: 'resp-2', content: [{ type: 'text', text: 'second' }] };
  const m3 = { role: 'assistant', timestamp: 1003, responseId: 'resp-3', content: [{ type: 'text', text: 'third' }, { type: 'toolCall', id: 't2', name: 'bash' }, { type: 'toolCall', id: 't3', name: 'read' }] };
  await host.emit('message_end', { message: m1 });
  await host.emit('message_end', { message: m2 });
  await host.emit('agent_end', { messages: [{ role: 'user', timestamp: 900, content: 'run a tool loop' }, { role: 'toolResult', timestamp: 950, content: 'result' }, m1, m2, m3] });
  assert.equal(entry.advisorV2.stepsThisTurn, 3, 'm1/m2 were counted at message_end, m3 at agent_end; duplicates skipped');
  assert.equal(entry.advisorV2.totalSteps, 3);
  assert.equal(entry.advisorV2.lastToolCallCount, 2, 'parallel tool calls stay one step');
  await host.emit('agent_end', { messages: [m1, m2, m3] });
  assert.equal(entry.advisorV2.stepsThisTurn, 3, 'replayed agent_end does not double count');
  const state = JSON.parse(fs.readFileSync(path.join(dir, '.git', 'deepstack', 'advisor-v2-state.json'), 'utf8'));
  assert.equal(state.stepsThisTurn, 3);
});

test('advisor v2 Pi hooks: corrupt persisted state fails closed without overwriting the corrupt file', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-corrupt', advisorMode: 'bounded-auto' });
  const stateFile = path.join(dsDir, 'advisor-v2-state.json');
  fs.writeFileSync(stateFile, '{not valid json', 'utf8');
  const host = createMockPiHost({ sessionId: 'sess-corrupt', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  await host.emit('agent_end', { messages: [assistantMessage(1)] });
  const entry = ext.store.findBySessionId('sess-corrupt')[0];
  assert.equal(entry.advisorV2, null);
  assert.equal(host.activeTools.includes('advisor_consult'), false, 'corrupt state fails closed and removes the on-demand tool');
  assert.ok(String(entry.advisorV2LoadError || '').includes('advisor-v2-state-corrupt'));
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{not valid json');
  assert.equal(fs.existsSync(path.join(dsDir, 'bridge-requests.json')), false);
});

test('advisor v2 Pi hooks: invalid saved advisorMode falls back to effective config off instead of manual', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-prefs-invalid', advisorMode: null });
  fs.writeFileSync(path.join(dsDir, 'workbench-prefs.json'), JSON.stringify({ schema: 1, advisorMode: 'bogus' }), 'utf8');
  const host = createMockPiHost({ sessionId: 'sess-prefs-invalid', cwd: dir });
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  const entry = ext.store.findBySessionId('sess-prefs-invalid')[0];
  assert.equal(entry.advisorV2.mode, 'off');
  assert.equal(entry.advisorV2.owner, 'none');
  assert.equal(host.activeTools.includes('advisor_consult'), false);
});
test('advisor v2 Pi hooks: corrupt persisted state preserves a native host advisor tool', async (t) => {
  const { dir, dsDir } = seedRepo(t, { sessionId: 'sess-corrupt-native', advisorMode: 'bounded-auto' });
  fs.writeFileSync(path.join(dsDir, 'advisor-v2-state.json'), '{not valid json', 'utf8');
  const host = createMockPiHost({ sessionId: 'sess-corrupt-native', cwd: dir });
  host.activeTools.push('advisor_consult');
  const ext = createDeepStackExtension({ deepstackRoot: root, env: {}, nativeAdvisorAvailable: true });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
  const entry = ext.store.findBySessionId('sess-corrupt-native')[0];
  assert.equal(entry.advisorV2, null);
  assert.ok(String(entry.advisorV2LoadError || '').includes('advisor-v2-state-corrupt'));
  assert.equal(host.activeTools.includes('advisor_consult'), true, 'native host tool must survive corrupt extension state');
});
