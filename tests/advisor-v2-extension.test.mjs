import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';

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
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    registerCommand() {},
    registerTool() {},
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
  return { pi, emit };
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
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {}, nativeAdvisorAvailable: scenario.native });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });
    await host.emit('before_agent_start', { messageType: 'user', prompt: 'work' });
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
