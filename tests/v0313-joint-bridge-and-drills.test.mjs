import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';
import { rewriteSearchCommand } from '../lib/search-rewrite.mjs';
import { diagnoseRecoveryState } from '../lib/recovery-diagnostics.mjs';
import { acquireWriter, inspectWriter, releaseWriter } from '../lib/writer-lease.mjs';
import { claimTask, completeTask, createTask, handoffTask, redispatchTask, verifyTask } from '../lib/task-envelope.mjs';
import { createMcpRouter } from '../adapters/mcp-bridge/mcp-stdio-server.mjs';
import { createOpsPiWebGateway } from '../adapters/mcp-bridge/ops-piweb-gateway.mjs';
import { stageMiniMaxPackage } from '../adapters/minimax-code/stage-package.mjs';
import { cleanGitEnv, spawnGit } from '../lib/git-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function makeTempGitRepo(prefix = 'ds-p2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(spawnGit(['init', '-q'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'test@example.invalid'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'tester'], { cwd: dir }).status, 0);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  assert.equal(spawnGit(['add', '.'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir }).status, 0);
  return dir;
}

test('dual npm pack tarballs load cleanly in isolation without ERR_MODULE_NOT_FOUND', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-tarballs-'));
  try {
    const extPackDir = path.join(tmp, 'ext-pack');
    const extUnpackDir = path.join(tmp, 'ext-unpack');
    fs.mkdirSync(extPackDir, { recursive: true });
    fs.mkdirSync(extUnpackDir, { recursive: true });

    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const packRes = spawnSync(npmBin, ['pack', '--pack-destination', extPackDir], {
      cwd: path.join(repoRoot, 'extensions/deepstack-pi'),
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    assert.equal(packRes.status, 0, packRes.stderr || packRes.error?.message);
    const tgz = fs.readdirSync(extPackDir).find((f) => f.endsWith('.tgz'));
    assert.ok(tgz, 'expected standalone extension tgz');

    const tarRes = spawnSync('tar', ['-xzf', path.join(extPackDir, tgz), '-C', extUnpackDir], {
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(tarRes.status, 0, tarRes.stderr);

    const mod = await import(pathToFileURL(path.join(extUnpackDir, 'package/index.js')).href);
    const extNoCore = mod.createDeepStackExtension({ deepstackRoot: extUnpackDir });
    const buildNoCore = await extNoCore.verifyBuildIdentityAsync(extUnpackDir);
    assert.equal(buildNoCore.ok, false);
    assert.equal(buildNoCore.reason, 'core-scripts-missing');

    const extWithCore = mod.createDeepStackExtension({ deepstackRoot: repoRoot });
    const buildWithCore = await extWithCore.verifyBuildIdentityAsync(repoRoot);
    assert.equal(buildWithCore.ok, true);
    const canonicalVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8')).version;
    assert.equal(buildWithCore.extVersion, canonicalVersion);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('workbench projects real .deepstack state and rejects unauthorized UI messages', async () => {
  const repo = makeTempGitRepo('ds-wb-proj-');
  try {
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    const lease = acquireWriter(repo, 'wb-owner', { ttlSeconds: 120 });
    assert.equal(lease.status, 'PASS');
    const cr = createTask(repo, {
      taskId: 'task-wb-real',
      authorityKind: 'external',
      authorityRef: 'ref-wb',
      authorityRevision: '1',
      expectedRevision: head,
      baselineHeadSha: head,
      authorizationRef: 'auth-wb',
      dispatchedBy: 'coord',
    });
    assert.equal(cr.status, 'PASS', cr.reason);
    fs.writeFileSync(
      path.join(repo, 'deepstack.config.json'),
      JSON.stringify({ verification: { requiredWorkflows: ['validate'] } }),
      'utf8',
    );

    const ext = createDeepStackExtension({ deepstackRoot: repoRoot });
    const handlers = new Map();
    const commands = new Map();
    const emitted = [];
    const fakePi = {
      on: (ev, fn) => handlers.set(ev, fn),
      registerCommand: (name, def) => commands.set(name, def),
      registerTool: () => {},
      events: { emit: (ev, payload) => emitted.push({ ev, payload }) },
    };
    ext.register(fakePi);

    const ctx = {
      cwd: repo,
      mode: 'tui',
      sessionManager: { getSessionId: () => 'sess-wb-1' },
      ui: {
        notify: () => {},
        setStatus: () => {},
        setWidget: () => {},
        custom: async (factory) => {
          factory({ requestRender: () => {} }, {}, {}, () => {});
        },
      },
    };
    await handlers.get('session_start')({ reason: 'startup' }, ctx);
    await commands.get('deepstack').handler('', ctx);

    const claim = emitted.find((e) => e.ev === 'pi-web/v1/claim-ui');
    assert.ok(claim, 'expected pi-web/v1/claim-ui');
    const props = claim.payload.props();
    assert.equal(props.lease.status, 'LOCKED');
    assert.equal(props.lease.owner, 'wb-owner');
    assert.equal(props.envelope.taskId, 'task-wb-real');
    assert.equal(props.recovery.executionReconciled, 'ACTIVE');
    assert.ok(props.recovery.next.some((n) => n.action === 'verify-or-break-after-confirm'));

    // Forged privileged UI messages must be rejected fail-closed
    claim.payload.onMessage({ type: 'enable-managed' });
    claim.payload.onMessage({ type: 'break-lease' });
    claim.payload.onMessage({ type: 'exec-shell', cmd: 'rm -rf /' });
    assert.equal(claim.payload.props().rejectedUiMessages, 3);

    // Allowed preference persists asynchronously: wait for the write, do not guess a delay.
    claim.payload.onMessage({ type: 'set-advisor-mode', mode: 'bounded-auto' });
    const prefsPath = path.join(repo, '.git', 'deepstack', 'workbench-prefs.json');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(prefsPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(prefsPath));
    assert.equal(JSON.parse(fs.readFileSync(prefsPath, 'utf8')).advisorMode, 'bounded-auto');

    releaseWriter(repo, lease.token);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('search-rewrite defaults to exact semantics (--hidden --no-ignore) with 0 omissions', () => {
  const exact = rewriteSearchCommand('grep -rn NEEDLE .', { enabled: true });
  assert.equal(exact.rewritten, true);
  assert.equal(exact.semanticMode, 'exact');
  assert.match(exact.command, /--hidden/);
  assert.match(exact.command, /--no-ignore/);
  assert.match(exact.command, /-- NEEDLE \.$/);

  const filtered = rewriteSearchCommand('grep -rn NEEDLE .', { enabled: true, respectGitignore: true });
  assert.equal(filtered.semanticMode, 'gitignore-filtered');
  assert.doesNotMatch(filtered.command, /--no-ignore/);

  // R2-05: the find rewrite now requires a literal -name plus -type f (verified
  // equivalent output form); the glob-less/no-type forms DECLINE by design.
  const fdExact = rewriteSearchCommand('find . -type f -name app.mjs', { enabled: true });
  assert.equal(fdExact.rewritten, true);
  assert.match(fdExact.command, /--hidden --no-ignore/);
});

test('MiniMax Code 3.1.26 MiniApp start(context) lifecycle, staging, and MCP stdio router work end-to-end', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mcode-'));
  const repo = makeTempGitRepo('ds-mcode-repo-');
  let piWebStub;
  let gateway;
  let miniApp;
  try {
    // Minimal HTTP stub mimicking Pi-Web /api/agent/* endpoints for unit test (live Pi-Web 0.22.2 tested separately in E2E)
    const { default: http } = await import('node:http');
    piWebStub = http.createServer((req, res) => {
      if (req.url === '/api/agent/new' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, sessionId: 'pw-sess-1', model: { provider: 'mock', id: 'm1' } }));
        return;
      }
      if (req.url?.startsWith('/api/agent/pw-sess-1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"type":"ready"}\n\n');
        return;
      }
      if (req.url?.startsWith('/api/agent/pw-sess-1/lease')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, running: false, awaitingInput: false }));
        return;
      }
      if (req.url?.startsWith('/api/agent/pw-sess-1')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.method === 'POST' ? { success: true } : { running: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => piWebStub.listen(0, '127.0.0.1', resolve));
    const pwPort = piWebStub.address().port;

    gateway = createOpsPiWebGateway({
      repoRoot: repo,
      piWebBaseUrl: `http://127.0.0.1:${pwPort}`,
      clients: {
        'tok-worker': { hostId: 'zcode-mac', clientId: 'worker-1', role: 'Worker' },
        'tok-reviewer': { hostId: 'minimax-mac', clientId: 'reviewer-1', role: 'Reviewer' },
      },
      grants: {
        'grant-w1': { repo, clientId: 'worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
        'grant-r1': { repo, clientId: 'reviewer-1', allowedTools: ['review_submit'] },
      },
    });
    const gw = await gateway.start();

    const staged = stageMiniMaxPackage(path.join(tmp, 'deepstack-console'));
    assert.ok(staged.skillsCount >= 14);
    // Full skill directories must be staged, not just SKILL.md: playbooks and
    // references are the progressive-disclosure payload the host loads.
    const stagedDeepStack = path.join(staged.outDir, 'skills', 'deepstack');
    assert.ok(fs.existsSync(path.join(stagedDeepStack, 'playbooks', 'feature.md')));
    assert.ok(fs.existsSync(path.join(stagedDeepStack, 'references', 'governance.md')));
    assert.equal(
      fs.readFileSync(path.join(stagedDeepStack, 'playbooks', 'feature.md'), 'utf8'),
      fs.readFileSync(path.join(repoRoot, 'skills', 'deepstack', 'playbooks', 'feature.md'), 'utf8'),
    );
    // Staged bridge config must keep the canonical mcp.json shape.
    const stagedMcp = JSON.parse(fs.readFileSync(path.join(staged.outDir, 'deepstack-bridge.mcp.json'), 'utf8'));
    assert.equal(stagedMcp.schemaVersion, 1);
    assert.equal(stagedMcp.mcpServers['deepstack-bridge'].type, 'stdio');
    assert.equal(stagedMcp.mcpServers['deepstack-bridge'].timeout, 30000);
    const { start } = await import(pathToFileURL(staged.miniappEntry).href);
    const ac = new AbortController();
    miniApp = await start({
      pluginId: 'deepstack-console',
      pluginRoot: staged.outDir,
      dataDir: path.join(tmp, 'data'),
      listen: { host: '127.0.0.1', port: 0 },
      signal: ac.signal,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    assert.equal(typeof miniApp.dispose, 'function');
    await miniApp.dispose();

    const mcp = createMcpRouter({
      bridgeUrl: gw.baseUrl,
      clientToken: 'tok-worker',
      hostId: 'zcode-mac',
      clientId: 'worker-1',
      grantId: 'grant-w1',
    });
    const toolsRes = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(toolsRes.result.tools.length, 10);

    const sub1 = await mcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'task_submit', arguments: { requestId: 'req-idem-1', taskId: 'task-m1' } },
    });
    const sub1Body = JSON.parse(sub1.result.content[0].text);
    assert.equal(sub1Body.ok, true);
    assert.equal(sub1Body.deduplicated, false);

    // Duplicate requestId must NOT create a second task/session
    const sub2 = await mcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'task_submit', arguments: { requestId: 'req-idem-1', taskId: 'task-m1' } },
    });
    const sub2Body = JSON.parse(sub2.result.content[0].text);
    assert.equal(sub2Body.deduplicated, true);
    assert.equal(sub2Body.sessionId, sub1Body.sessionId);

    // Self-review by worker-1 must be blocked even with a grant
    const mcpRev = createMcpRouter({
      bridgeUrl: gw.baseUrl,
      clientToken: 'tok-reviewer',
      hostId: 'minimax-mac',
      clientId: 'reviewer-1',
      grantId: 'grant-r1',
    });
    const drillHead = spawnGit(['rev-parse', 'HEAD'], { cwd: repo, env: cleanGitEnv() }).stdout.trim();
    const revOk = await mcpRev({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'review_submit',
        arguments: {
          requestId: 'req-rev-1',
          taskId: 'task-m1',
          attempt: 1,
          candidateSha: drillHead,
          reviewStatus: 'PASS',
          reviewEvidence: { reviewerSessionId: 'reviewer-sess-1', evidenceRefs: ['node --test tests/v0313-joint-bridge-and-drills.test.mjs'] },
        },
      },
    });
    const revBody = JSON.parse(revOk.result.content[0].text);
    assert.equal(revBody.ok, true, JSON.stringify(revBody));
    assert.equal(revBody.formalAcceptanceGranted, false);
    // R2-01B: envelope vocabulary + caller-declared trust labels; missing candidate must 400.
    assert.equal(revBody.review.independence, 'separate-session');
    assert.equal(revBody.review.identityTrust, 'caller-declared');
    assert.match(revBody.review.candidateTree, /^[0-9a-f]{40}$/);
    const revNoCandidate = await mcpRev({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'review_submit', arguments: { requestId: 'req-rev-3', taskId: 'task-m1', attempt: 1, reviewStatus: 'PASS', reviewEvidence: { reviewerSessionId: 'reviewer-sess-2', evidenceRefs: ['x'] } } },
    });
    assert.equal(JSON.parse(revNoCandidate.result.content[0].text).ok, false, 'R2-01B: missing candidate identity must be rejected');

    // A verdict without evidence is not a review, and must never be recorded as PASS.
    const revNoEvidence = await mcpRev({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'review_submit', arguments: { requestId: 'req-rev-2', taskId: 'task-m1', attempt: 1, reviewStatus: 'PASS' } },
    });
    assert.equal(JSON.parse(revNoEvidence.result.content[0].text).ok, false);
  } finally {
    await gateway?.stop().catch(() => {});
    await new Promise((resolve) => (piWebStub ? piWebStub.close(resolve) : resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('P0 reliability drills: killed lease-holder residual lock, corrupted evidence, T3 recovery', () => {
  const repo = makeTempGitRepo('ds-p0-drill-');
  try {
    const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
    // 1. Acquire lease and simulate abrupt holder exit (lease remains LOCKED)
    const l1 = acquireWriter(repo, 'crashed-proc', { ttlSeconds: 60 });
    assert.equal(l1.status, 'PASS');
    assert.equal(createTask(repo, {
      taskId: 'task-p0-1',
      authorityKind: 'external',
      authorityRef: 'ref-p0',
      authorityRevision: '1',
      expectedRevision: head,
      baselineHeadSha: head,
      authorizationRef: 'auth-p0',
      dispatchedBy: 'coord',
    }).status, 'PASS');
    const claim1 = claimTask(repo, 'task-p0-1', {
      attempt: 1,
      writerToken: l1.token,
      leaseId: l1.id,
      owner: 'crashed-proc',
      expectedRevision: head,
    });
    assert.equal(claim1.status, 'PASS', JSON.stringify(claim1));

    // Simulate dangling .tx.lock directory and corrupted review-evidence.json
    const dsDir = path.join(repo, '.git', 'deepstack');
    const lockDir = path.join(dsDir, 'envelopes', 'task-p0-1', '.tx.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'pid'), '999999\n', 'utf8');
    fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), '{"status":', 'utf8');

    const diag = diagnoseRecoveryState(repo, { taskId: 'task-p0-1' });
    assert.equal(diag.executionReconciled, 'UNKNOWN');
    assert.equal(diag.storageSettled, false);
    assert.ok(diag.problemCodes.includes('task-tx-lock-present'));
    assert.ok(diag.next.some((n) => n.action === 'recover-task-lock-after-confirm'));
    // Must NEVER auto-delete locks during diagnosis
    assert.ok(fs.existsSync(lockDir));
    assert.equal(inspectWriter(repo).held, true);

    // Legal recovery order: clean confirmed dead tx.lock -> handoff -> release -> redispatch -> acquire -> claim -> complete
    fs.rmSync(lockDir, { recursive: true, force: true });
    assert.equal(handoffTask(repo, 'task-p0-1', {
      attempt: 1,
      writerToken: l1.token,
      leaseId: l1.id,
      stopReason: 'process interrupted',
      workspaceClean: true,
      leaseReleased: false,
    }).status, 'PASS');
    assert.equal(releaseWriter(repo, l1.token).status, 'PASS');
    assert.equal(redispatchTask(repo, 'task-p0-1', {
      expectedRevision: head,
      baselineHeadSha: head,
      dispatchedBy: 'coord',
      authorizationRef: 'auth-p0-2',
    }).status, 'PASS');
    const l2 = acquireWriter(repo, 'recovered-proc', { ttlSeconds: 60 });
    assert.equal(l2.status, 'PASS');
    assert.equal(claimTask(repo, 'task-p0-1', {
      attempt: 2,
      writerToken: l2.token,
      leaseId: l2.id,
      owner: 'recovered-proc',
      expectedRevision: head,
    }).status, 'PASS');
    assert.equal(completeTask(repo, 'task-p0-1', {
      attempt: 2,
      writerToken: l2.token,
      leaseId: l2.id,
      expectedRevision: head,
      candidateHeadSha: head,
      candidateTreeSha: tree,
      evidenceRefs: [`check:verify@${tree}`],
      resultStatus: 'completed',
    }).status, 'PASS');
    assert.equal(verifyTask(repo, 'task-p0-1', { verifyGitObjects: true }).status, 'PASS');
    assert.equal(releaseWriter(repo, l2.token).status, 'PASS');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('miniapp runtime: bridge configure applies immediately, merges field-wise, and proxies tool calls', async () => {
  const { default: http } = await import('node:http');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-miniapp-cfg-'));
  let stub = null;
  let miniApp = null;
  try {
    // Stub bridge gateway recording exactly what the miniapp proxied to it.
    let received = null;
    stub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received = {
          url: req.url,
          auth: req.headers.authorization ?? null,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, head: 'cafe1234', lease: { status: 'UNLOCKED' } }));
      });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const stubBase = `http://127.0.0.1:${stub.address().port}`;

    const staged = stageMiniMaxPackage(path.join(tmp, 'pkg'));
    // start() returns only dispose, so reserve an ephemeral port for the runtime.
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const runtimePort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const { start } = await import(pathToFileURL(staged.miniappEntry).href);
    miniApp = await start({
      pluginId: 'deepstack-console',
      pluginRoot: staged.outDir,
      dataDir: path.join(tmp, 'data'),
      listen: { host: '127.0.0.1', port: runtimePort },
      signal: new AbortController().signal,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    const base = `http://127.0.0.1:${runtimePort}`;
    const getJson = (p) => fetch(base + p).then((r) => r.json());
    const postJson = (p, body) => fetch(base + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json());

    // Unconfigured by default (no DEEPSTACK_BRIDGE_* env in the test process).
    const cfg0 = await getJson('/api/config');
    assert.equal(cfg0.bridgeConfigured, false);
    assert.equal(cfg0.bridgeUrl, null);

    // configure takes effect immediately (no separate save step).
    const cfgRes = await postJson('/api/bridge', { action: 'configure', bridgeUrl: stubBase, clientToken: 'tok-1', grantId: 'grant-1' });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.bridgeConfigured, true);
    const cfg1 = await getJson('/api/config');
    assert.equal(cfg1.bridgeUrl, stubBase);

    // Tool calls are proxied with bearer token + grant + caller identity.
    const proj = await postJson('/api/bridge', { tool: 'project_query', params: {} });
    assert.equal(proj.ok, true);
    assert.equal(proj.head, 'cafe1234');
    assert.equal(received.url, '/bridge/call');
    assert.equal(received.auth, 'Bearer tok-1');
    assert.equal(received.body.tool, 'project_query');
    assert.equal(received.body.authorization.grantId, 'grant-1');
    assert.equal(received.body.callerIdentity.hostId, 'minimax-code-miniapp');

    // Idempotent re-configure, and field-wise merge: sending only the token must
    // not wipe the URL or grant (this is what the Console form's dirty-field
    // submission relies on).
    const again = await postJson('/api/bridge', { action: 'configure', bridgeUrl: stubBase, clientToken: 'tok-1', grantId: 'grant-1' });
    assert.equal(again.ok, true);
    await postJson('/api/bridge', { action: 'configure', clientToken: 'tok-2' });
    const cfg2 = await getJson('/api/config');
    assert.equal(cfg2.bridgeUrl, stubBase);
    await postJson('/api/bridge', { tool: 'project_query', params: {} });
    assert.equal(received.auth, 'Bearer tok-2');

    // Clearing the URL disables the bridge; further tool calls fail closed.
    await postJson('/api/bridge', { action: 'configure', bridgeUrl: '' });
    const cfg3 = await getJson('/api/config');
    assert.equal(cfg3.bridgeConfigured, false);
    const disabled = await postJson('/api/bridge', { tool: 'project_query', params: {} });
    assert.equal(disabled.reason, 'bridge-url-not-configured');
  } finally {
    await miniApp?.dispose?.();
    if (stub) await new Promise((resolve) => stub.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
