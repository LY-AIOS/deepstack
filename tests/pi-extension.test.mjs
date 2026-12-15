import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import { acquireWriter, releaseWriter, inspectWriter } from '../lib/writer-lease.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';
import {
  buildMinimalChildEnv,
  classifyGitFailure,
  createAsyncBridge,
  inspectRollbackReadinessAsync,
  validateBatchPlan,
} from '../extensions/deepstack-pi/lib/async-bridge.js';
import {
  evaluateToolCallGuardAsync,
  evaluateUserBashPolicy,
  loadProtectedPathsConfigAsync,
  resolveRealFollowingSymlinksAsync,
} from '../extensions/deepstack-pi/lib/path-guard.js';
import { inspectSourceGit } from '../lib/git-probe.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installerPath = path.join(root, 'extensions', 'deepstack-pi', 'install.mjs');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function initGitRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  const g = (args) => {
    const res = spawnGit(args, { cwd: dir });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res;
  };
  g(['init']);
  g(['add', '.']);
  g(['-c', 'user.email=test@deepstack.local', '-c', 'user.name=deepstack-test', 'commit', '-m', 'init']);
  return g(['rev-parse', 'HEAD']).stdout.trim();
}

function createMockPiHost({ sessionId = 'sess-1', cwd, mode = 'rpc' } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const statuses = new Map();
  const widgets = new Map();
  const notices = [];
  let currentSessionId = sessionId;
  let currentSessionFile = path.join(cwd, `${sessionId}.jsonl`);
  let currentCwd = cwd;

  const tools = new Map();
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    registerCommand(name, opts) {
      commands.set(name, opts);
    },
    registerTool(opts) {
      if (opts && typeof opts.name === 'string' && typeof opts.execute === 'function') tools.set(opts.name, opts);
    },
  };

  const makeCtx = () => ({
    mode,
    hasUI: true,
    cwd: currentCwd,
    model: { provider: 'mock', id: 'mock-flash' },
    sessionManager: {
      getSessionId: () => currentSessionId,
      getSessionFile: () => currentSessionFile,
    },
    ui: {
      setStatus: (key, text) => statuses.set(key, text),
      setWidget: (key, lines) => widgets.set(key, lines),
      notify: (message, level = 'info') => notices.push({ message, level }),
    },
  });

  async function emit(eventName, eventPayload = {}) {
    const list = handlers.get(eventName) || [];
    const results = [];
    const ctx = makeCtx();
    for (const fn of list) {
      results.push(await fn(eventPayload, ctx));
    }
    return results;
  }

  async function runCommand(name, args = '') {
    const cmd = commands.get(name);
    assert.ok(cmd, `command ${name} must be registered`);
    await cmd.handler(args, makeCtx());
  }

  function switchSession(nextSessionId, nextCwd = currentCwd) {
    currentSessionId = nextSessionId;
    currentCwd = nextCwd;
    currentSessionFile = path.join(nextCwd, `${nextSessionId}.jsonl`);
  }

  async function callTool(name, args = {}) {
    const tool = tools.get(name);
    assert.ok(tool, 'tool ' + name + ' must be registered');
    return tool.execute('tc-status-' + name, args, undefined, undefined, makeCtx());
  }

  return { pi, handlers, commands, tools, statuses, widgets, notices, emit, runCommand, callTool, switchSession };
}

test('D2-B automatic preflight: 0 extra LLM calls, 0 writer/envelope writes, Observe not Managed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-preflight-'));
  try {
    initGitRepo(dir, { 'README.md': 'hello\n' });
    const host = createMockPiHost({ sessionId: 'sess-ro', cwd: dir });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    ext.register(host.pi);

    await host.emit('session_start', { reason: 'startup' });
    const preflightRes = await host.emit('before_agent_start', {
      messageType: 'user',
      prompt: '请只读排查 README 为什么缺少说明，禁止修改任何文件',
      systemPrompt: 'base',
      systemPromptOptions: {},
    });

    // Must NOT inject heavy router prose into system prompt or trigger extra messages.
    assert.deepEqual(preflightRes, [undefined]);
    const status = host.statuses.get('deepstack');
    const widget = host.widgets.get('deepstack-status');
    assert.match(status, /^DS\[OBS\] L0 \| Managed:NO/);
    assert.equal(Array.isArray(widget) && widget.length, 2);
    assert.match(widget[0], /DeepStack observe \(Managed:NO \| trust=caller-declared\)/);

    // Must NOT acquire writer lease or create .deepstack / task envelopes on read-only tasks.
    const lease = inspectWriter(dir);
    assert.equal(lease.status, 'UNLOCKED');
    assert.equal(fs.existsSync(path.join(dir, '.git', 'deepstack', 'envelopes')), false);

    // Commands live strictly inside the deepstack namespace.
    assert.ok(host.commands.has('deepstack-status'));
    assert.ok(host.commands.has('deepstack-batch'));
    assert.ok(host.commands.has('deepstack-rollback-check'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D2-C tool guard blocks protected relative, absolute, non-existent, cross-repo, repeated, and deleted-workspace writes with unchanged bytes', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-guard-'));
  const repoA = path.join(base, 'repo-a');
  const repoB = path.join(base, 'repo-b');
  const tmpWorkspace = path.join(base, 'ephemeral-ws');
  try {
    initGitRepo(repoA, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }),
      'evals/cases.json': '{"protected":true}\n',
      'src/app.js': 'export const ok = 1;\n',
    });
    initGitRepo(repoB, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['secrets/'] } }),
      'secrets/key.txt': 'do-not-touch\n',
    });

    const hashA = sha256File(path.join(repoA, 'evals/cases.json'));
    const hashB = sha256File(path.join(repoB, 'secrets/key.txt'));

    const host = createMockPiHost({ sessionId: 'sess-guard', cwd: repoA });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });
    assert.match(host.statuses.get('deepstack'), /^DS\[OBS\+GUARD\]/);

    // 1. Relative protected path (plus repeated call)
    for (let i = 0; i < 2; i += 1) {
      const [relBlock] = await host.emit('tool_call', {
        toolCallId: `tc-rel-${i}`,
        toolName: 'write',
        input: { path: 'evals/cases.json', content: 'tamper' },
      });
      assert.equal(relBlock?.block, true);
    }

    // 2. Absolute protected path
    const [absBlock] = await host.emit('tool_call', {
      toolCallId: 'tc-abs',
      toolName: 'edit',
      input: { path: path.join(repoA, 'evals/cases.json'), oldText: 'true', newText: 'false' },
    });
    assert.equal(absBlock?.block, true);

    // 3. Non-existent target under protected directory
    const [newBlock] = await host.emit('tool_call', {
      toolCallId: 'tc-new',
      toolName: 'write',
      input: { path: 'evals/new-sub/new-file.json', content: '{}' },
    });
    assert.equal(newBlock?.block, true);

    // 4. Nested ctx.executeTool call (with parentToolCallId)
    const [nestedBlock] = await host.emit('tool_call', {
      toolCallId: 'tc-parent/1',
      parentToolCallId: 'tc-parent',
      toolName: 'write',
      input: { file_path: 'deepstack.config.json', content: '{}' },
    });
    assert.equal(nestedBlock?.block, true);

    // 5. Cross-repo protected path
    const [crossBlock] = await host.emit('tool_call', {
      toolCallId: 'tc-cross',
      toolName: 'write',
      input: { path: path.join(repoB, 'secrets/key.txt'), content: 'pwn' },
    });
    assert.equal(crossBlock?.block, true);

    // 6. Unprotected file inside repoA is allowed
    const [allowSrc] = await host.emit('tool_call', {
      toolCallId: 'tc-src',
      toolName: 'write',
      input: { path: 'src/app.js', content: 'export const ok = 2;\n' },
    });
    assert.equal(allowSrc, undefined);

    // 7. Bash & unknown custom tools are NOT claimed safe/guarded (honest unknown coverage)
    await host.emit('tool_call', {
      toolCallId: 'tc-bash',
      toolName: 'bash',
      input: { command: 'echo hi' },
    });
    const sessionEntries = ext.store.findBySessionId('sess-guard');
    assert.equal(sessionEntries[0].guardStats.lastDecision.coverage, 'unknown-shell-side-effects');

    // 8. Verify actual protected files remain byte-for-byte identical
    assert.equal(sha256File(path.join(repoA, 'evals/cases.json')), hashA);
    assert.equal(sha256File(path.join(repoB, 'secrets/key.txt')), hashB);

    // 9. Deleted & recreated workspace fails closed on vanished workspace
    fs.mkdirSync(tmpWorkspace, { recursive: true });
    const bridge = createAsyncBridge({ deepstackRoot: root });
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    const vanished = await evaluateToolCallGuardAsync({
      toolName: 'write',
      input: { path: 'foo.txt' },
      cwd: tmpWorkspace,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(vanished.block, true);
    assert.equal(vanished.code, 'workspace-unavailable');
    fs.mkdirSync(tmpWorkspace, { recursive: true });
    const recreated = await evaluateToolCallGuardAsync({
      toolName: 'write',
      input: { path: '.git/config' },
      cwd: tmpWorkspace,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(recreated.block, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('D2-C symlink + alias/.. + symlink loop + malformed/uncommitted config + user_bash policies', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-sym-'));
  try {
    initGitRepo(dir, {
      'deepstack.config.json': JSON.stringify({
        hooks: { protectedPaths: ['evals/'], userBashPolicy: 'readonly-block' },
      }),
      'evals/sub/target.json': '{"locked":true}\n',
    });

    try {
      fs.symlinkSync(path.join(dir, 'evals', 'sub'), path.join(dir, 'alias'), 'dir');
      fs.symlinkSync(path.join(dir, 'loop-b'), path.join(dir, 'loop-a'));
      fs.symlinkSync(path.join(dir, 'loop-a'), path.join(dir, 'loop-b'));
    } catch (err) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOSYS'].includes(err.code)) {
        t.skip('Windows environment lacks symlink creation privilege');
        return;
      }
      throw err;
    }

    const bridge = createAsyncBridge({ deepstackRoot: root });
    const guardCfg = await loadProtectedPathsConfigAsync({
      repoRoot: dir,
      isGitRepo: true,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(guardCfg.configError, null);
    assert.equal(guardCfg.userBashPolicy, 'readonly-block');

    // `alias/../sub/target.json` -> follows symlink `alias` -> `evals/sub`, then `..` -> `evals`, then `sub/target.json`
    const symEscape = await evaluateToolCallGuardAsync({
      toolName: 'edit',
      input: { path: 'alias/../sub/target.json' },
      cwd: dir,
      repoRoot: dir,
      isGitRepo: true,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(symEscape.block, true);
    assert.equal(symEscape.code, 'protected-path');

    // Regression: `nonexistent/../alias/target.json` on an ALREADY canonical cwd must still follow `alias`
    const canonicalDir = fs.realpathSync.native(dir);
    const nonExistAliasEscape = await evaluateToolCallGuardAsync({
      toolName: 'write',
      input: { path: 'nonexistent/../alias/target.json' },
      cwd: canonicalDir,
      repoRoot: canonicalDir,
      isGitRepo: true,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(nonExistAliasEscape.block, true);
    assert.equal(nonExistAliasEscape.code, 'protected-path');

    // Symlink loop -> fail closed
    await assert.rejects(
      () => resolveRealFollowingSymlinksAsync(path.join(dir, 'loop-a')),
      /symlink-loop-detected/,
    );
    const loopGuard = await evaluateToolCallGuardAsync({
      toolName: 'write',
      input: { path: 'loop-a' },
      cwd: dir,
      repoRoot: dir,
      isGitRepo: true,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(loopGuard.block, true);
    assert.equal(loopGuard.code, 'path-resolution-error');

    // Uncommitted edit to deepstack.config.json -> fail closed!
    fs.writeFileSync(path.join(dir, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: [] } }));
    const dirtyCfg = await evaluateToolCallGuardAsync({
      toolName: 'write',
      input: { path: 'README.md' },
      cwd: dir,
      repoRoot: dir,
      isGitRepo: true,
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(dirtyCfg.block, true);
    assert.equal(dirtyCfg.code, 'invalid-hook-config');

    // user_bash policy: observe vs readonly-block
    assert.equal(
      evaluateUserBashPolicy({ command: 'ls', policy: 'readonly-block', readonlyLock: false }).block,
      false,
    );
    assert.equal(
      evaluateUserBashPolicy({ command: 'echo x > y', policy: 'readonly-block', readonlyLock: true }).block,
      true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D2-D async bridge: strict env isolation, schema validation, real batch/status queries, timeout/abort/truncation, and R12-02 preservation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-bridge-'));
  try {
    const head = initGitRepo(dir, { 'src/a.txt': 'v1\n' });

    // Minimal env strips secrets, GIT_*, PI_WEB_PASSWORD, and global DEEPSTACK_WRITER_TOKEN
    const cleanEnv = buildMinimalChildEnv({}, {
      PATH: process.env.PATH,
      PI_WEB_PASSWORD: 'secret-web-password',
      DEEPSTACK_WRITER_TOKEN: 'leaked-global-token',
      GIT_DIR: '/tmp/evil-git-dir',
      OPENAI_API_KEY: 'sk-secret',
    });
    assert.equal(cleanEnv.PI_WEB_PASSWORD, undefined);
    assert.equal(cleanEnv.DEEPSTACK_WRITER_TOKEN, undefined);
    assert.equal(cleanEnv.GIT_DIR, undefined);
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
    assert.equal(cleanEnv.GIT_TERMINAL_PROMPT, '0');

    // Plan validation rejects forbidden ops/flags and unknown flags before spawn
    assert.equal(validateBatchPlan({ steps: [{ op: 'lock-recover', flags: { 'task-id': 't1' } }] }).ok, false);
    assert.equal(validateBatchPlan({ steps: [{ op: 'lease-acquire', flags: { 'writer-token': 'x' } }] }).ok, false);
    assert.equal(validateBatchPlan({ steps: [{ op: 'envelope-verify', flags: { 'evil-flag': 'x' } }] }).ok, false);

    const bridge = createAsyncBridge({ deepstackRoot: root, defaultTimeoutMs: 10_000 });
    const statusRes = await bridge.queryWriterStatus(dir);
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.payload.status, 'UNLOCKED');

    // Run real governance-batch chain: acquire -> create -> verify (fake tree without git objects check) -> release
    const chainRes = await bridge.runGovernanceBatch(dir, {
      taskId: 'd2-t1',
      steps: [
        { op: 'lease-acquire', flags: { owner: 'd2-test' } },
        {
          op: 'envelope-create',
          flags: {
            'authority-kind': 'external',
            'authority-ref': 'EXT-1',
            'authority-revision': '1',
            'expected-revision': head,
            'baseline-head': head,
            'authorization-ref': 'AUTH-1',
            'dispatched-by': 'coord',
          },
        },
        { op: 'envelope-verify', flags: {} },
        { op: 'lease-release' },
      ],
    }, { durability: 'strict' });

    assert.equal(chainRes.ok, true);
    assert.equal(chainRes.payload.status, 'PASS');
    assert.equal(chainRes.payload.durability, 'strict');
    assert.equal(chainRes.payload.steps.find((s) => s.op === 'lease-release')?.status, 'PASS');
    // R12-02: structural fields are preserved verbatim without inflating acceptance
    const verifyStep = chainRes.payload.steps.find((s) => s.op === 'envelope-verify');
    assert.equal(verifyStep.evidenceBinding, 'structural-only');
    assert.equal(verifyStep.evidenceConsumption?.performed, false);
    assert.equal(verifyStep.identityTrust, null);
    assert.equal(verifyStep.acceptance?.reviewRecorded, false);
    assert.equal(verifyStep.acceptance?.deliveryEligible, false);

    // Partial failure stops cleanly and releases chain lease
    const partialRes = await bridge.runGovernanceBatch(dir, {
      taskId: 'd2-t1',
      steps: [
        { op: 'lease-acquire', flags: { owner: 'd2-test' } },
        { op: 'envelope-claim', flags: { attempt: 1, 'expected-revision': 'deadbeef', owner: 'd2-test' } },
        { op: 'envelope-verify', flags: {} },
      ],
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.payload.stoppedAt, 1);
    assert.equal(partialRes.payload.leaseRelease, 'released');
    assert.equal((await bridge.queryWriterStatus(dir)).payload.status, 'UNLOCKED');

    // AbortSignal cancellation does not claim PASS
    const ac = new AbortController();
    ac.abort();
    const aborted = await bridge.queryWriterStatus(dir, { signal: ac.signal });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);

    // Output truncation bound test using tiny maxOutputBytes
    const tinyBridge = createAsyncBridge({ deepstackRoot: root, maxOutputBytes: 12 });
    const trunc = await tinyBridge.queryWriterStatus(dir);
    assert.equal(trunc.ok, false);
    assert.equal(trunc.reason, 'output-truncated');
    assert.equal(trunc.truncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-session isolation + non-git config enforcement + event loop responsiveness (< 50ms lag)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-multi-'));
  const repo1 = path.join(base, 'r1');
  const repo2 = path.join(base, 'r2');
  try {
    const head1 = initGitRepo(repo1, { 'a.txt': '1\n' });
    const head2 = initGitRepo(repo2, { 'b.txt': '2\n' });

    const host = createMockPiHost({ sessionId: 'sess-1', cwd: repo1 });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    ext.register(host.pi);

    await host.emit('session_start', { reason: 'startup' });
    await host.emit('before_agent_start', { messageType: 'user', prompt: '生产发布迁移数据' });
    assert.equal(ext.store.findBySessionId('sess-1')[0].preflight.riskTier, 'L2');

    // Simulate fork: child gets a distinct session_start without parent shutdown
    await host.emit('session_before_fork', { entryId: 'e1' });
    host.switchSession('sess-2', repo2);
    await host.emit('session_start', { reason: 'fork', previousSessionFile: 'sess-1.jsonl' });
    await host.emit('before_agent_start', { messageType: 'user', prompt: '只读解释 README' });

    assert.equal(ext.store.size(), 2);
    assert.equal(ext.store.findBySessionId('sess-1')[0].preflight.riskTier, 'L2');
    assert.equal(ext.store.findBySessionId('sess-2')[0].preflight.riskTier, 'L0');
    assert.notEqual(ext.store.findBySessionId('sess-1')[0].repoRoot, ext.store.findBySessionId('sess-2')[0].repoRoot);

    // Non-git workspace with deepstack.config.json enforces protectedPaths on both init UI and tool_call
    const nonGitDir = path.join(base, 'non-git-ws');
    fs.mkdirSync(path.join(nonGitDir, 'vault'), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['vault/'] } }));
    const nonGitHost = createMockPiHost({ sessionId: 'sess-nongit', cwd: nonGitDir });
    ext.register(nonGitHost.pi);
    await nonGitHost.emit('session_start', { reason: 'startup' });
    assert.match(nonGitHost.statuses.get('deepstack'), /^DS\[OBS\+GUARD\]/);
    const [nonGitBlk] = await nonGitHost.emit('tool_call', {
      toolCallId: 'tc-ng', toolName: 'write', input: { path: 'vault/secret.txt', content: 'x' },
    });
    assert.equal(nonGitBlk?.block, true);

    // Shutdown sess-2 must NOT wipe sess-1
    await host.emit('session_shutdown', { reason: 'quit' });
    assert.equal(ext.store.findBySessionId('sess-2').length, 0);
    assert.equal(ext.store.findBySessionId('sess-1').length, 1);
    assert.equal((await ext.getBridge()).activeCount(null), 0);

    // Event loop responsiveness while running concurrent strict & relaxed batch chains across 2 repos
    const bridge = createAsyncBridge({ deepstackRoot: root });
    const h = monitorEventLoopDelay({ resolution: 1 });
    h.enable();
    const t0 = performance.now();
    const [b1, b2] = await Promise.all([
      bridge.runGovernanceBatch(repo1, {
        taskId: 'iso-1',
        steps: [
          { op: 'lease-acquire', flags: { owner: 's1' } },
          {
            op: 'envelope-create',
            flags: {
              'authority-kind': 'external', 'authority-ref': 'E1', 'authority-revision': '1',
              'expected-revision': head1, 'baseline-head': head1, 'authorization-ref': 'A1', 'dispatched-by': 'c',
            },
          },
          { op: 'lease-release' },
        ],
      }, { durability: 'strict' }),
      bridge.runGovernanceBatch(repo2, {
        taskId: 'iso-2',
        steps: [
          { op: 'lease-acquire', flags: { owner: 's2' } },
          {
            op: 'envelope-create',
            flags: {
              'authority-kind': 'external', 'authority-ref': 'E2', 'authority-revision': '1',
              'expected-revision': head2, 'baseline-head': head2, 'authorization-ref': 'A2', 'dispatched-by': 'c',
            },
          },
          { op: 'lease-release' },
        ],
      }, { durability: 'relaxed' }),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    const wallMs = performance.now() - t0;
    h.disable();

    assert.equal(b1.ok, true);
    assert.equal(b1.payload.durability, 'strict');
    assert.equal(b2.ok, true);
    assert.equal(b2.payload.durability, 'relaxed');
    // Event loop must remain unblocked even while both subprocess chains execute (threshold generous for loaded CI runners).
    const maxLoopMs = h.max / 1e6;
    assert.ok(maxLoopMs < 50, `expected async bridge max loop delay < 50ms, got ${maxLoopMs.toFixed(2)}ms (wall=${wallMs.toFixed(1)}ms)`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('agent_end != settled, agent_settled(aborted:true) marks ABORTED and never auto-records review/verify', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-settle-'));
  try {
    initGitRepo(dir, { 'README.md': 'ok\n' });
    const host = createMockPiHost({ sessionId: 'sess-settle', cwd: dir });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    ext.register(host.pi);

    await host.emit('session_start', { reason: 'startup' });
    await host.emit('agent_end', { messages: [] });
    assert.equal(ext.store.findBySessionId('sess-settle')[0].lifecycle, 'agent_end_pending');

    await host.emit('agent_before_settle', { continue: true, outcome: 'completed' });
    assert.equal(ext.store.findBySessionId('sess-settle')[0].lifecycle, 'continuing');

    await host.emit('agent_settled', { aborted: true });
    assert.equal(ext.store.findBySessionId('sess-settle')[0].lifecycle, 'aborted');
    assert.equal(ext.store.findBySessionId('sess-settle')[0].lastAborted, true);
    assert.match(host.statuses.get('deepstack'), /ABORTED/);
    assert.equal(fs.existsSync(path.join(dir, '.git', 'deepstack', 'envelopes')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.mjs supports dry-run, install, status, and R12-05 rollback-safe uninstall without deleting locks', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-inst-'));
  const agentDir = path.join(base, 'agent-dir');
  const repo = path.join(base, 'repo');
  let lease = null;
  try {
    initGitRepo(repo, { 'README.md': 'seed\n' });

    // Dry-run leaves disk untouched
    const dry = spawnSync(process.execPath, [installerPath, '--agent-dir', agentDir, '--install', '--dry-run', '--compact'], {
      cwd: root, encoding: 'utf8', shell: false,
    });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi')), false);

    // Real install creates package.json + index.js forwarder + marker
    const inst = spawnSync(process.execPath, [installerPath, '--agent-dir', agentDir, '--install', '--compact'], {
      cwd: root, encoding: 'utf8', shell: false,
    });
    assert.equal(inst.status, 0, inst.stderr);
    const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    assert.ok(fs.existsSync(path.join(targetDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(targetDir, 'index.js')));

    // Installed forwarder dynamically imports and works cleanly
    const mod = await import(`${pathToFileURL(path.join(targetDir, 'index.js')).href}?t=${Date.now()}`);
    assert.equal(typeof mod.default, 'function');

    // Hold a writer lease on repo:
    // 1) Normal safe rollback (--uninstall --repo without --force-remove) MUST refuse & keep dir + lock untouched!
    lease = acquireWriter(repo, 'active-worker');
    assert.equal(lease.status, 'PASS');

    const safeRefuse = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(safeRefuse.status, 1);
    const safeRefuseJson = JSON.parse(safeRefuse.stdout);
    assert.equal(safeRefuseJson.removed, false);
    assert.equal(safeRefuseJson.safeToUninstall, false);
    assert.equal(safeRefuseJson.locksUntouched, true);
    assert.ok(safeRefuseJson.blockers.includes('writer-locked'));
    assert.equal(fs.existsSync(targetDir), true);

    // 2) Forced package removal (--force-remove) removes ONLY extension package and preserves lock!
    const forceUninst = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--force-remove', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(forceUninst.status, 0, forceUninst.stderr);
    const forceJson = JSON.parse(forceUninst.stdout);
    assert.equal(forceJson.removed, true);
    assert.equal(forceJson.uninstallMode, 'force-remove');
    assert.equal(forceJson.safeToUninstall, false);
    assert.equal(forceJson.locksUntouched, true);
    assert.match(forceJson.warning, /NOT deleted/);
    assert.equal(inspectWriter(repo).status, 'LOCKED');

    // 3) Reinstall, release lease, then safe rollback succeeds cleanly!
    releaseWriter(repo, lease.token);
    lease = null;
    assert.equal(
      spawnSync(process.execPath, [installerPath, '--agent-dir', agentDir, '--install', '--compact'], {
        cwd: root, encoding: 'utf8', shell: false,
      }).status,
      0,
    );
    const safeClean = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(safeClean.status, 0, safeClean.stderr);
    const safeCleanJson = JSON.parse(safeClean.stdout);
    assert.equal(safeCleanJson.removed, true);
    assert.equal(safeCleanJson.uninstallMode, 'safe-rollback');
    assert.equal(safeCleanJson.safeToUninstall, true);

    // Refuse to uninstall/overwrite unmanaged foreign extension dir
    const foreignDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, 'index.js'), '// custom', 'utf8');
    const refuse = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(refuse.status, 1);
  } finally {
    if (lease?.status === 'PASS') releaseWriter(repo, lease.token);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R12-07 rollback readiness & uninstall fail-closed across activeOps, EMPTY, CORRUPT, UNKNOWN, pending locks/tasks, active sessions & undrained subprocesses', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r12-07-'));
  const agentDir = path.join(base, 'agent');
  const repo = path.join(base, 'repo');
  try {
    const head = initGitRepo(repo, { 'README.md': 'v1\n' });
    const bridge = createAsyncBridge({ deepstackRoot: root });
    const dsDir = path.join(repo, '.git', 'deepstack');

    // 1. UNLOCKED + activeOps > 0
    fs.mkdirSync(path.join(dsDir, 'writer.active'), { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'writer.active', '999999.a.op'), '{}');
    const rActive = await inspectRollbackReadinessAsync({ repo, bridge, executionStopped: true });
    assert.equal(rActive.safeToUninstall, false);
    assert.ok(rActive.blockers.includes('writer-active-ops'));
    fs.rmSync(path.join(dsDir, 'writer.active'), { recursive: true, force: true });

    // 2. EMPTY writer.lock
    fs.mkdirSync(path.join(dsDir, 'writer.lock'), { recursive: true });
    const rEmpty = await inspectRollbackReadinessAsync({ repo, bridge, executionStopped: true });
    assert.equal(rEmpty.safeToUninstall, false);
    assert.ok(rEmpty.blockers.includes('writer-lease-empty'));

    // 3. CORRUPT writer.lock
    fs.writeFileSync(path.join(dsDir, 'writer.lock', 'corrupt.json'), 'bad-json');
    const rCorrupt = await inspectRollbackReadinessAsync({ repo, bridge, executionStopped: true });
    assert.equal(rCorrupt.safeToUninstall, false);
    assert.ok(rCorrupt.blockers.includes('writer-lease-corrupt'));

    // Assert install.mjs refuses normal --uninstall on CORRUPT and preserves lock file!
    spawnSync(process.execPath, [installerPath, '--agent-dir', agentDir, '--install', '--compact'], { cwd: root, shell: false });
    const uCorrupt = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(uCorrupt.status, 1);
    assert.equal(JSON.parse(uCorrupt.stdout).removed, false);
    assert.equal(fs.existsSync(path.join(dsDir, 'writer.lock', 'corrupt.json')), true);

    // Manual --force-remove removes ONLY extension package while keeping CORRUPT lock untouched
    const uForce = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--force-remove', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(uForce.status, 0);
    assert.equal(JSON.parse(uForce.stdout).removed, true);
    assert.equal(fs.existsSync(path.join(dsDir, 'writer.lock', 'corrupt.json')), true);
    fs.rmSync(path.join(dsDir, 'writer.lock'), { recursive: true, force: true });

    // 4. UNKNOWN / non-git query failure
    const rUnknown = await inspectRollbackReadinessAsync({ repo: path.join(base, 'missing-repo'), bridge, executionStopped: true });
    assert.equal(rUnknown.safeToUninstall, false);
    assert.ok(rUnknown.blockers.includes('writer-status-unverified'));

    // 5. Pending .tx.lock & unfinished envelope task
    const batch = await bridge.runGovernanceBatch(repo, {
      taskId: 'pending-task',
      steps: [{
        op: 'envelope-create',
        flags: {
          'authority-kind': 'external', 'authority-ref': 'E1', 'authority-revision': '1',
          'expected-revision': head, 'baseline-head': head, 'authorization-ref': 'A1', 'dispatched-by': 'coord',
        },
      }],
    });
    assert.equal(batch.ok, true);
    const taskLock = path.join(dsDir, 'envelopes', 'pending-task', '.tx.lock');
    fs.mkdirSync(taskLock, { recursive: true });
    const rPending = await inspectRollbackReadinessAsync({ repo, bridge, executionStopped: true });
    assert.equal(rPending.safeToUninstall, false);
    assert.ok(rPending.blockers.includes('pending-task-locks'));
    assert.ok(rPending.blockers.includes('pending-tasks'));
    fs.rmSync(taskLock, { recursive: true, force: true });
    fs.rmSync(path.join(dsDir, 'envelopes'), { recursive: true, force: true });

    // 6. Other active sessions + undrained subprocesses + stop not confirmed
    const rSessions = await inspectRollbackReadinessAsync({
      repo,
      bridge,
      drainResult: { drained: false, remaining: 1, unverified: 0 },
      otherActiveSessions: ['sess-other'],
      unverifiedDrainCount: 1,
      executionStopped: false,
    });
    assert.equal(rSessions.safeToUninstall, false);
    assert.ok(rSessions.blockers.includes('execution-not-stopped'));
    assert.ok(rSessions.blockers.includes('undrained-subprocesses'));
    assert.ok(rSessions.blockers.includes('prior-unverified-drain'));
    assert.ok(rSessions.blockers.includes('other-sessions-active'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R12-08 & R12-10 committed config deletion/tamper & git error classification fail closed', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r12-08-10-'));
  const repoWithCfg = path.join(base, 'with-cfg');
  const repoNoCfg = path.join(base, 'no-cfg');
  const targetRepo = path.join(base, 'target-repo');
  const nonGitDir = path.join(base, 'non-git');
  try {
    initGitRepo(repoWithCfg, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }),
      'evals/cases.json': 'locked\n',
    });
    initGitRepo(repoNoCfg, { 'README.md': 'plain\n' });
    initGitRepo(targetRepo, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['secrets/'] } }),
      'secrets/key.txt': 'k\n',
    });
    fs.mkdirSync(nonGitDir, { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'ok\n');

    const bridge = createAsyncBridge({ deepstackRoot: root });

    // 1. Committed config deleted from worktree -> MUST fail closed (not treat as no-config!)
    fs.unlinkSync(path.join(repoWithCfg, 'deepstack.config.json'));
    const vDel = await evaluateToolCallGuardAsync({
      toolName: 'write', input: { path: 'evals/cases.json' },
      cwd: repoWithCfg, repoRoot: repoWithCfg, isGitRepo: true, gitStatus: 'GIT_REPO',
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(vDel.block, true);
    assert.equal(vDel.code, 'invalid-hook-config');
    assert.equal(vDel.configCode, 'committed-config-missing');
    assert.equal(vDel.configState, 'committed-missing-in-worktree');

    // 2. Config replaced by directory -> blocked
    fs.mkdirSync(path.join(repoWithCfg, 'deepstack.config.json'));
    const vDir = await evaluateToolCallGuardAsync({
      toolName: 'write', input: { path: 'evals/cases.json' },
      cwd: repoWithCfg, repoRoot: repoWithCfg, isGitRepo: true, gitStatus: 'GIT_REPO',
      runGitAsync: bridge.runGitAsync,
    });
    assert.equal(vDir.block, true);
    assert.equal(vDir.configCode, 'config-not-regular-file');
    fs.rmSync(path.join(repoWithCfg, 'deepstack.config.json'), { recursive: true, force: true });

    // 3. Config replaced by symlink -> blocked
    try {
      fs.symlinkSync(path.join(repoNoCfg, 'README.md'), path.join(repoWithCfg, 'deepstack.config.json'));
      const vSym = await evaluateToolCallGuardAsync({
        toolName: 'write', input: { path: 'evals/cases.json' },
        cwd: repoWithCfg, repoRoot: repoWithCfg, isGitRepo: true, gitStatus: 'GIT_REPO',
        runGitAsync: bridge.runGitAsync,
      });
      assert.equal(vSym.block, true);
      assert.equal(vSym.configCode, 'config-path-is-symlink');
    } catch (err) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOSYS'].includes(err.code)) {
        t.skip('Windows environment lacks symlink creation privilege');
        return;
      }
      throw err;
    }

    // 4. Genuine repo without deepstack.config.json in HEAD or worktree -> configState: 'none', allowed
    const cfgNone = await loadProtectedPathsConfigAsync({
      repoRoot: repoNoCfg, isGitRepo: true, gitStatus: 'GIT_REPO', runGitAsync: bridge.runGitAsync,
    });
    assert.equal(cfgNone.configError, null);
    assert.equal(cfgNone.configState, 'none');

    // 5. R12-10 Git error classification: missing git binary -> UNKNOWN (not NOT_GIT), cross-repo write FAILS CLOSED
    const badGit = createAsyncBridge({ deepstackRoot: root, gitExecutable: path.join(base, 'no-such-git') });
    const ctxMissingGit = await badGit.resolveGitContextAsync(repoNoCfg);
    assert.equal(ctxMissingGit.gitStatus, 'UNKNOWN');
    assert.equal(ctxMissingGit.gitErrorKind, 'git-not-found');

    const vCrossUnknown = await evaluateToolCallGuardAsync({
      toolName: 'write', input: { path: path.join(targetRepo, 'secrets/key.txt') },
      cwd: nonGitDir, repoRoot: null, isGitRepo: false, gitStatus: 'NOT_GIT',
      runGitAsync: badGit.runGitAsync,
    });
    assert.equal(vCrossUnknown.block, true);
    assert.equal(vCrossUnknown.code, 'target-repo-git-unknown');

    // Genuine non-git directory IS NOT_GIT
    const ctxNonGit = await bridge.resolveGitContextAsync(nonGitDir);
    assert.equal(ctxNonGit.gitStatus, 'NOT_GIT');
    assert.equal(ctxNonGit.isGitRepo, false);

    // Corrupted .git file (invalid repo) -> UNKNOWN git-invalid-repo
    const corruptRepo = path.join(base, 'corrupt-git');
    fs.mkdirSync(corruptRepo, { recursive: true });
    fs.writeFileSync(path.join(corruptRepo, '.git'), 'gitdir: /nonexistent/nowhere\n');
    const ctxCorrupt = await bridge.resolveGitContextAsync(corruptRepo);
    assert.equal(ctxCorrupt.gitStatus, 'UNKNOWN');

    // Failure classifier covers permission denied & timeout
    assert.equal(classifyGitFailure({ exitCode: 128, stderr: 'fatal: detected dubious ownership in repository' }), 'git-permission-denied');
    assert.equal(classifyGitFailure({ reason: 'timeout', timedOut: true }), 'git-timeout');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R12-09 build identity, pinned vs dev-link install modes, drift detection & version mismatch fail-closed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r12-09-'));
  const mutableTree = path.join(base, 'mutable-tree');
  const immutableBuild = path.join(base, 'immutable-build');
  const agentDev = path.join(base, 'agent-dev');
  const agentPinned = path.join(base, 'agent-pinned');
  try {
    // Prepare copied source root without git history first for immutable build, then git-backed mutable tree
    for (const dst of [mutableTree, immutableBuild]) {
      fs.mkdirSync(path.join(dst, 'extensions', 'deepstack-pi', 'lib'), { recursive: true });
      fs.mkdirSync(path.join(dst, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(dst, 'lib'), { recursive: true });
      fs.copyFileSync(path.join(root, 'package.json'), path.join(dst, 'package.json'));
      fs.cpSync(path.join(root, 'extensions', 'deepstack-pi'), path.join(dst, 'extensions', 'deepstack-pi'), { recursive: true });
      fs.cpSync(path.join(root, 'lib'), path.join(dst, 'lib'), { recursive: true });
      fs.copyFileSync(path.join(root, 'scripts', 'governance-batch.mjs'), path.join(dst, 'scripts', 'governance-batch.mjs'));
      fs.copyFileSync(path.join(root, 'scripts', 'writer-lease.mjs'), path.join(dst, 'scripts', 'writer-lease.mjs'));
    }
    initGitRepo(mutableTree, { 'marker.txt': 'v1\n' });

    // Pinned mode MUST refuse mutable git branch working tree
    const pinnedDirty = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentPinned, '--install', '--mode', 'pinned', '--source-root', mutableTree, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(pinnedDirty.status, 1);
    assert.match(pinnedDirty.stderr, /requires an immutable directory or clean detached/);

    // Pinned mode accepts immutable non-git directory (or detached commit)
    const pinnedOk = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentPinned, '--install', '--mode', 'pinned', '--source-root', immutableBuild, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(pinnedOk.status, 0, pinnedOk.stderr);

    // Dev-link install succeeds on mutable tree; switching branch/commit causes drift in --status!
    const devOk = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDev, '--install', '--mode', 'dev-link', '--source-root', mutableTree, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(devOk.status, 0, devOk.stderr);

    fs.writeFileSync(path.join(mutableTree, 'marker.txt'), 'v2\n');
    spawnGit(['add', 'marker.txt'], { cwd: mutableTree });
    spawnGit(['-c', 'user.email=t@d', '-c', 'user.name=t', 'commit', '-m', 'advance'], { cwd: mutableTree });
    const stCommitDrift = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDev, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.equal(stCommitDrift.healthy, false);
    assert.ok(stCommitDrift.driftReasons.includes('source-branch-or-commit-drift'));

    // Version drift between core package.json and extension package.json fails runtime & status!
    const corePkg = JSON.parse(fs.readFileSync(path.join(mutableTree, 'package.json'), 'utf8'));
    corePkg.version = '0.3.99';
    fs.writeFileSync(path.join(mutableTree, 'package.json'), JSON.stringify(corePkg, null, 2));
    const stVerDrift = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDev, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.ok(stVerDrift.driftReasons.includes('extension-core-version-mismatch'));

    // Runtime createDeepStackExtension pointing at mismatched core root blocks write & batch!
    const host = createMockPiHost({ sessionId: 'sess-drift', cwd: mutableTree });
    const ext = createDeepStackExtension({ deepstackRoot: mutableTree, env: {} });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });
    assert.match(host.statuses.get('deepstack'), /DRIFT/);
    const [blkWrite] = await host.emit('tool_call', { toolName: 'write', input: { path: 'marker.txt', content: 'x' } });
    assert.equal(blkWrite?.block, true);
    assert.match(blkWrite.reason, /build identity mismatch/);

    // Removing source tree fails status with install-source-missing
    fs.rmSync(mutableTree, { recursive: true, force: true });
    const stMissing = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDev, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.ok(stMissing.driftReasons.includes('install-source-missing'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R12-11 process-tree kill on descendant stdout hang, session-switch UI fence & reload generation cleanup', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r12-11-'));
  const fakeRoot = path.join(base, 'fake-ds');
  const repo = path.join(base, 'repo');
  try {
    initGitRepo(repo, { 'a.txt': '1\n' });
    fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
    // Child exits 0 immediately while grandchild keeps stdout pipe open for 3s.
    fs.writeFileSync(
      path.join(fakeRoot, 'scripts', 'writer-lease.mjs'),
      "import { spawn } from 'node:child_process'; spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' }); process.exit(0);\n",
    );

    const bridge = createAsyncBridge({ deepstackRoot: fakeRoot, defaultTimeoutMs: 5000 });
    const t0 = Date.now();
    const res = await bridge.queryWriterStatus(repo, { sessionId: 's-desc' });
    const elapsedMs = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.equal(res.status, 'UNKNOWN');
    assert.ok(elapsedMs < 1500, `expected descendant kill/settle < 1500ms, got ${elapsedMs}ms`);
    assert.equal(bridge.activeCount(null, { all: true }), 0);

    // Late UI update after session switch must NOT fire
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    const handlers = new Map();
    const cmds = new Map();
    const statusLog = [];
    ext.register({ on: (e, f) => handlers.set(e, f), registerCommand: (n, o) => cmds.set(n, o) });
    let sid = 'sess-old';
    const ctx = {
      cwd: repo,
      sessionManager: { getSessionId: () => sid },
      ui: {
        setStatus: (_k, v) => statusLog.push({ sid, v }),
        setWidget: () => {},
        notify: () => {},
      },
    };
    await handlers.get('session_start')({ reason: 'startup' }, ctx);
    const oldEntry = ext.store.get('sess-old');
    const inFlight = cmds.get('deepstack-status').handler('', ctx);
    await handlers.get('session_before_switch')({}, ctx);
    assert.equal(oldEntry.closed, true);
    assert.equal(oldEntry.abortController.signal.aborted, true);
    sid = 'sess-new';
    await inFlight;
    const afterSwitchUpdates = statusLog.filter((item) => item.sid === 'sess-new' && item.v !== undefined);
    assert.deepEqual(afterSwitchUpdates, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R12-12 & R12-13 strict batch authorization boundary + live repo/policy rebind across session lifetime', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r12-12-13-'));
  const repoA = path.join(base, 'repo-a');
  const repoB = path.join(base, 'repo-b');
  const dynamicWs = path.join(base, 'dyn-ws');
  const outsidePlan = path.join(base, 'outside-plan.json');
  try {
    initGitRepo(repoA, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['evals/'], userBashPolicy: 'observe' } }),
      'evals/c.json': '1\n',
    });
    initGitRepo(repoB, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['vault/'], userBashPolicy: 'block' } }),
      'vault/s.txt': '2\n',
    });

    // R12-12 schema checks
    assert.equal(validateBatchPlan({ mayMerge: true, steps: [{ op: 'envelope-verify', flags: {} }] }).ok, false);
    assert.equal(validateBatchPlan({ steps: [{ op: 'envelope-verify', extra: 1, flags: {} }] }).ok, false);
    const hugePlan = { steps: Array.from({ length: 10 }, () => ({ op: 'envelope-verify', flags: { 'task-id': 'x'.repeat(8000) } })) };
    assert.equal(validateBatchPlan(hugePlan).ok, false);

    // R12-12 /deepstack-batch checks under readonlyLock & external plan & authorizationBoundary
    fs.writeFileSync(outsidePlan, JSON.stringify({ steps: [{ op: 'lease-acquire', flags: { owner: 'x' } }, { op: 'lease-release' }] }));
    fs.writeFileSync(path.join(repoA, 'mut-plan.json'), JSON.stringify({ steps: [{ op: 'lease-acquire', flags: { owner: 'x' } }, { op: 'lease-release' }] }));
    fs.writeFileSync(path.join(repoA, 'ro-plan.json'), JSON.stringify({ taskId: 'missing-t', steps: [{ op: 'envelope-show', flags: {} }] }));
    fs.writeFileSync(path.join(repoA, 'self-rev.json'), JSON.stringify({
      taskId: 't1',
      steps: [{
        op: 'envelope-record-review',
        flags: { attempt: 1, 'review-ref': 'r:a@' + '0'.repeat(40), independence: 'separate-session', adjudication: 'no-blockers', 'reviewer-session-id': 'sess-ro-batch' },
      }],
    }));

    const hostRo = createMockPiHost({ sessionId: 'sess-ro-batch', cwd: repoA });
    const extRo = createDeepStackExtension({ deepstackRoot: root, env: { DEEPSTACK_READONLY_LOCK: '1' } });
    extRo.register(hostRo.pi);
    await hostRo.emit('session_start', { reason: 'startup' });
    await hostRo.runCommand('deepstack-batch', 'mut-plan.json');
    assert.match(hostRo.notices.at(-1).message, /BLOCKED mutating batch plan/);
    await hostRo.runCommand('deepstack-batch', outsidePlan);
    assert.match(hostRo.notices.at(-1).message, /outside repository/);

    // Explicit non-readonly session rejects self-review and attaches authorizationBoundary to valid batch
    const hostOk = createMockPiHost({ sessionId: 'sess-ro-batch', cwd: repoA });
    const extOk = createDeepStackExtension({ deepstackRoot: root, env: {} });
    extOk.register(hostOk.pi);
    await hostOk.emit('session_start', { reason: 'startup' });
    await hostOk.runCommand('deepstack-batch', 'self-rev.json');
    assert.match(hostOk.notices.at(-1).message, /self-session review is unsupported/);
    await hostOk.runCommand('deepstack-batch', 'mut-plan.json');
    const batchOut = JSON.parse(hostOk.notices.at(-1).message.replace('[DeepStack batch] ', ''));
    assert.equal(batchOut.status, 'PASS');
    assert.equal(batchOut.authorizationBoundary.identityTrust, 'caller-declared');
    assert.equal(batchOut.authorizationBoundary.formalWriteAuthorized, false);
    assert.equal(batchOut.authorizationBoundary.formalIntegrationAuthorized, false);

    // R12-13: dynamic workspace starts non-git, becomes git with committed config, gets userBashPolicy updated,
    // gets deleted & re-cloned (new gitCommonDir), and switches workspace!
    fs.mkdirSync(dynamicWs, { recursive: true });
    fs.writeFileSync(path.join(dynamicWs, 'a.txt'), '0\n');
    const dynHost = createMockPiHost({ sessionId: 'sess-dyn', cwd: dynamicWs });
    const extDyn = createDeepStackExtension({ deepstackRoot: root, env: {} });
    extDyn.register(dynHost.pi);
    await dynHost.emit('session_start', { reason: 'startup' });
    assert.equal(extDyn.store.get('sess-dyn').isGitRepo, false);

    // Convert non-git dir to git repo + tamper config -> write MUST fail closed!
    initGitRepo(dynamicWs, {
      'deepstack.config.json': JSON.stringify({ hooks: { protectedPaths: ['evals/'], userBashPolicy: 'block' } }),
      'evals/c.json': '1\n',
    });
    const [ubBlock] = await dynHost.emit('user_bash', { command: 'echo x' });
    assert.equal(ubBlock?.result?.exitCode, 126);
    fs.writeFileSync(path.join(dynamicWs, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: [] } }));
    const [wTamper] = await dynHost.emit('tool_call', { toolName: 'write', input: { path: 'evals/c.json', content: 'pwn' } });
    assert.equal(wTamper?.block, true);

    // Delete & re-clone dynamicWs (same cwd, new repo config/HEAD), then replace with linked worktree of repoB (new gitCommonDir)
    const oldCommon = extDyn.store.get('sess-dyn').gitCommonDir;
    fs.rmSync(dynamicWs, { recursive: true, force: true });
    fs.cpSync(repoB, dynamicWs, { recursive: true });
    const [wVault] = await dynHost.emit('tool_call', { toolName: 'write', input: { path: 'vault/s.txt', content: 'pwn' } });
    assert.equal(wVault?.block, true);
    const [wNonProt] = await dynHost.emit('tool_call', { toolName: 'write', input: { path: 'evals/c.json', content: 'ok-now' } });
    assert.equal(wNonProt, undefined);

    fs.rmSync(dynamicWs, { recursive: true, force: true });
    spawnGit(['worktree', 'add', dynamicWs, '-b', 'wt-dyn'], { cwd: repoB });
    await dynHost.emit('tool_call', { toolName: 'write', input: { path: 'vault/s.txt', content: 'pwn' } });
    assert.notEqual(extDyn.store.get('sess-dyn').gitCommonDir, oldCommon);
    assert.equal(fs.realpathSync.native(extDyn.store.get('sess-dyn').gitCommonDir), fs.realpathSync.native(path.join(repoB, '.git')));

    // Workspace switch on same sessionId -> rebinds to repoA
    dynHost.switchSession('sess-dyn', repoA);
    const [wRepoA] = await dynHost.emit('tool_call', { toolName: 'write', input: { path: 'evals/c.json', content: 'pwn' } });
    assert.equal(wRepoA?.block, true);
    assert.equal(fs.realpathSync.native(extDyn.store.get('sess-dyn').repoRoot), fs.realpathSync.native(repoA));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2-1 user_bash converts thrown authorization errors into an explicit fail-closed result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-ub-catch-'));
  try {
    initGitRepo(dir, { 'README.md': 'fail-closed\n' });
    const host = createMockPiHost({ sessionId: 'sess-ub-catch', cwd: dir });
    const env = { DEEPSTACK_MANAGED_EXPERIMENTAL: '0' };
    const ext = createDeepStackExtension({
      deepstackRoot: root,
      env,
      now: () => { throw new Error('injected-clock-failure'); },
    });
    ext.register(host.pi);
    // Initialize the session in Observe mode first so the subsequent throw happens
    // after state creation and exercises the catch-side degraded bookkeeping.
    await host.emit('session_start', { reason: 'startup' });
    env.DEEPSTACK_MANAGED_EXPERIMENTAL = '1';
    const [res] = await host.emit('user_bash', { command: 'echo SHOULD-NOT-RUN' });
    assert.equal(res?.result?.exitCode, 126);
    assert.equal(res?.result?.cancelled, false);
    assert.equal(res?.result?.truncated, false);
    assert.match(res?.result?.output, /Fail-closed user_bash error: injected-clock-failure/);
    const state = ext.store.get('sess-ub-catch');
    assert.equal(state.degraded, true);
    assert.equal(state.degradeReason, 'user-bash-exception');
    assert.equal(state.guardStats.userBashBlocked, 1);
    assert.equal(state.guardStats.blocked, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-5 installer Git probe distinguishes UNKNOWN from NOT_GIT and bounds every probe', () => {
  const timeout = inspectSourceGit('/tmp/unused', {
    spawn: () => ({
      error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
      status: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
    }),
  });
  assert.equal(timeout.status, 'UNKNOWN');
  assert.equal(timeout.reason, 'git-timeout');

  const missing = inspectSourceGit('/tmp/unused', {
    spawn: () => ({
      error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }),
      status: null,
      stdout: '',
      stderr: '',
    }),
  });
  assert.equal(missing.status, 'UNKNOWN');
  assert.equal(missing.reason, 'git-not-found');

  const nonGit = inspectSourceGit('/tmp/unused', {
    spawn: () => ({
      status: 128,
      stdout: '',
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    }),
  });
  assert.equal(nonGit.status, 'NOT_GIT');
  assert.equal(nonGit.isGitRepo, false);

  const opaqueFailure = inspectSourceGit('/tmp/unused', {
    spawn: () => ({ status: 128, stdout: '', stderr: 'fatal: unable to read repository\n' }),
  });
  assert.equal(opaqueFailure.status, 'UNKNOWN');
  assert.equal(opaqueFailure.reason, 'git-probe-failed:128');

  const missingRoot = inspectSourceGit(path.join(os.tmpdir(), 'ds-no-such-source-root-20261208'));
  assert.equal(missingRoot.status, 'UNKNOWN');
  assert.equal(missingRoot.reason, 'source-root-missing');

  const calls = [];
  const ok = inspectSourceGit('/repo', {
    spawn: (_cmd, args, opts) => {
      calls.push({ args, opts });
      if (args.includes('--is-inside-work-tree')) return { status: 0, stdout: 'true\n', stderr: '' };
      if (args.includes('symbolic-ref')) return { status: 0, stdout: 'main\n', stderr: '' };
      if (args.includes('HEAD')) return { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      if (args.includes('--porcelain')) return { status: 0, stdout: ' M src/x\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(ok.status, 'GIT');
  assert.equal(ok.head, 'a'.repeat(40));
  assert.equal(ok.branch, 'main');
  assert.equal(ok.dirty, true);
  assert.ok(calls.length >= 4);
  assert.ok(calls.every((c) => c.opts.timeout === 30_000 && c.opts.shell === false));
});

test('P2-5 installer refuses an UNKNOWN Git state instead of treating it as non-git', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell fixture');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-install-git-unknown-'));
  try {
    const fakeBin = path.join(base, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeGit = path.join(fakeBin, 'git');
    fs.writeFileSync(fakeGit, '#!/bin/sh\necho "fatal: unable to read repository" >&2\nexit 128\n', 'utf8');
    fs.chmodSync(fakeGit, 0o755);
    const agentDir = path.join(base, 'agent');
    const res = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--install', '--mode', 'pinned', '--source-root', root],
      {
        cwd: root,
        encoding: 'utf8',
        shell: false,
        env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` },
      },
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /source Git state is UNKNOWN/);
    assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2-5 dev-link install records an UNKNOWN Git probe without refusing a mutable local tree', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell fixture');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-install-git-devl-'));
  try {
    const fakeBin = path.join(base, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeGit = path.join(fakeBin, 'git');
    fs.writeFileSync(fakeGit, '#!/bin/sh\necho "fatal: unable to read repository" >&2\nexit 128\n', 'utf8');
    fs.chmodSync(fakeGit, 0o755);
    const agentDir = path.join(base, 'agent');
    const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` };
    const install = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--install', '--mode', 'dev-link', '--source-root', root],
      { cwd: root, encoding: 'utf8', shell: false, env },
    );
    assert.equal(install.status, 0, install.stderr);
    const installed = JSON.parse(install.stdout);
    assert.equal(installed.gitStatus, 'UNKNOWN');
    assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi', 'index.js')), true);
    const marker = JSON.parse(fs.readFileSync(path.join(agentDir, 'extensions', 'deepstack-pi', '.deepstack-managed.json'), 'utf8'));
    assert.equal(marker.gitStatus, 'UNKNOWN');
    assert.equal(marker.installMode, 'dev-link');

    // A dev-link source is mutable by design: UNKNOWN is reported, not turned into drift.
    const status = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false, env },
    );
    assert.equal(status.status, 0, status.stderr);
    const statusOut = JSON.parse(status.stdout);
    assert.equal(statusOut.gitStatus, 'UNKNOWN');
    assert.equal(statusOut.healthy, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('R2-05 search-rewrite wiring: enabled prefs drive the availability-probed signal and fail closed without rg on PATH', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-sr-'));
  try {
    initGitRepo(base, { 'README.md': '# sr wiring\n' });
    const repo = base;
    // The workbench persists prefs under <repo>/.git/deepstack/workbench-prefs.json.
    const dsDir = path.join(repo, '.git', 'deepstack');
    fs.mkdirSync(dsDir, { recursive: true });
    fs.writeFileSync(path.join(dsDir, 'workbench-prefs.json'), JSON.stringify({ searchRewriteEnabled: true }), 'utf8');

    const host = createMockPiHost({ sessionId: 'sess-sr', cwd: repo });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });

    const haveRg = spawnSync('rg', ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0;
    const [allowed] = await host.emit('tool_call', {
      toolCallId: 'tc-sr-1', toolName: 'bash', input: { command: 'grep -rn foo src/' },
    });
    assert.equal(allowed, undefined, 'the guard allows the command; the rewrite signal is advisory');
    const snap1 = JSON.parse((await host.callTool('deepstack_status')).content[0].text);
    assert.equal(snap1.searchRewrite.enabled, true, 'the persisted pref actually drives the wiring');
    assert.equal(snap1.searchRewrite.inspected, 1);
    assert.equal(snap1.searchRewrite.rewrites, haveRg ? 1 : 0, 'with rg on PATH the rewritable command is counted');

    // Fail-closed: a fresh session probed with a PATH narrowed to exclude rg/fd must not claim a rewrite.
    const savedPath = process.env.PATH || '';
    const narrowed = savedPath.split(path.delimiter).filter((entry) => {
      if (!entry) return true;
      for (const bin of ['rg', 'fd']) {
        for (const suffix of ['', '.exe', '.cmd', '.bat']) {
          try { if (fs.existsSync(path.join(entry, bin + suffix))) return false; } catch { /* keep the entry */ }
        }
      }
      return true;
    }).join(path.delimiter);
    process.env.PATH = narrowed;
    try {
      const gitOk = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0;
      if (!gitOk) {
        t.skip('git is not reachable after narrowing PATH; fail-closed phase skipped');
        return;
      }
      host.switchSession('sess-sr2');
      await host.emit('session_start', { reason: 'startup' });
      await host.emit('tool_call', {
        toolCallId: 'tc-sr-2', toolName: 'bash', input: { command: 'grep -rn foo src/' },
      });
      const snap2 = JSON.parse((await host.callTool('deepstack_status')).content[0].text);
      assert.equal(snap2.searchRewrite.enabled, true);
      assert.equal(snap2.searchRewrite.inspected, 1, 'the fresh session probes again (availability is per-state)');
      assert.equal(snap2.searchRewrite.rewrites, 0, 'without rg on PATH the signal stays honest: no rewrite claimed');
    } finally {
      process.env.PATH = savedPath;
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('D-01 workbench reopens after Pi-Web style panel teardown (custom() promise never settles)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ext-workbench-reopen-'));
  const until = async (predicate, message) => {
    for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), message);
  };
  try {
    initGitRepo(dir, { 'README.md': 'hello\n' });
    const ext = createDeepStackExtension({ deepstackRoot: root, env: {} });
    const handlers = new Map();
    const cmds = new Map();
    const notices = [];
    ext.register({
      on: (event, fn) => { handlers.set(event, fn); return () => {}; },
      registerCommand: (name, opts) => cmds.set(name, opts),
      registerTool: () => {},
      events: { emit: () => {} },
    });

    // Pi Web panel semantics: custom() settles only when the extension calls done();
    // navigating away tears the panel down and leaves the promise pending forever.
    const customs = [];
    const ctx = {
      mode: 'tui',
      hasUI: true,
      cwd: dir,
      sessionManager: {
        getSessionId: () => 'sess-piweb',
        getSessionFile: () => path.join(dir, 'sess-piweb.jsonl'),
      },
      ui: {
        setStatus: () => {},
        setWidget: () => {},
        notify: (message, level) => notices.push({ message, level }),
        custom: (factory) => new Promise((resolve) => {
          const entry = { settled: false };
          entry.done = (value) => { entry.settled = true; resolve(value); };
          customs.push(entry);
          factory({ requestRender: () => {} }, {}, {}, entry.done);
        }),
      },
    };

    await handlers.get('session_start')({ reason: 'startup' }, ctx);
    const openWorkbench = () => cmds.get('deepstack').handler('', ctx);

    const first = openWorkbench();
    await until(() => customs.length === 1, 'first /deepstack must claim one UI');

    // Switch away and back: Pi Web never settles the first promise.
    const second = openWorkbench();
    await until(() => customs.length === 2, 'reopen must claim a fresh UI instead of refusing');
    assert.equal(customs[0].settled, true, 'the stale UI must be closed explicitly');
    assert.equal(notices.some((n) => /already open/i.test(n.message)), false);
    await first;

    // The first handler settling must not clear the token of the live second UI.
    const third = openWorkbench();
    await until(() => customs.length === 3, 'live token must survive the previous handler settling');
    assert.equal(customs[1].settled, true);

    // A host-side close (Esc / panel close) still releases the token for the next open.
    customs[2].done();
    await Promise.all([second, third]);
    const fourth = openWorkbench();
    await until(() => customs.length === 4, 'host-side close must clear the token');
    customs[3].done();
    await fourth;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
