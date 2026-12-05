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
  createAsyncBridge,
  validateBatchPlan,
} from '../extensions/deepstack-pi/lib/async-bridge.js';
import {
  evaluateToolCallGuardAsync,
  evaluateUserBashPolicy,
  loadProtectedPathsConfigAsync,
  resolveRealFollowingSymlinksAsync,
} from '../extensions/deepstack-pi/lib/path-guard.js';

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

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    registerCommand(name, opts) {
      commands.set(name, opts);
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

  return { pi, handlers, commands, statuses, widgets, notices, emit, runCommand, switchSession };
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
    assert.equal(fs.existsSync(path.join(dir, '.git', 'deepstack', 'tasks')), false);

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
    assert.equal(fs.existsSync(path.join(dir, '.git', 'deepstack', 'tasks')), false);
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

    // Hold a writer lease on repo; uninstall MUST report LOCKED and keep locks untouched!
    lease = acquireWriter(repo, 'active-worker');
    assert.equal(lease.status, 'PASS');

    const uninst = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', repo, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    const uninstJson = JSON.parse(uninst.stdout);
    assert.equal(uninstJson.removed, true);
    assert.equal(uninstJson.locksUntouched, true);
    assert.equal(uninstJson.writerLeaseStatus.status, 'LOCKED');
    assert.match(uninstJson.warning, /NOT deleted/);
    assert.equal(inspectWriter(repo).status, 'LOCKED');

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
