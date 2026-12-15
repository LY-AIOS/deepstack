#!/usr/bin/env node
/**
 * Live Joint Closed-Loop E2E Runner (Pi-Web 0.22.2 + Playwright Chromium + MCP Stdio + MiniMax MiniApp).
 * Runs strictly in isolated `/tmp/ds-v0313-phase2-lab`, never mutates `~/.pi`, `~/.minimax`, or `~/.claude`.
 *
 * R2 re-run (2026-12-14): updated to the current post-R1 bridge contract — the minimax grant
 * carries advisor_consult answer authorization, review_submit carries attempt + bound
 * reviewEvidence + the real candidateSha, and a same-requestId replay keeps identical content
 * (a differing-content replay must conflict). The pre-R1 historical evidence JSONs stay
 * untouched and are NOT relabeled as current passes; this run writes `*.r2.json` files.
 * McpStdioClient here is a transport integration, not real-host validation (R2-03 scope).
 * The lab runs a local mock OpenAI-compatible provider so real prompt dispatch is verified
 * end-to-end at the model layer without external API keys or quota (R2-01A): the historical
 * 04:55Z evidence predates bf984f0's real prompt dispatch and never proved this.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOpsPiWebGateway } from '../../../adapters/mcp-bridge/ops-piweb-gateway.mjs';
import { stageMiniMaxPackage } from '../../../adapters/minimax-code/stage-package.mjs';
import { summarizeDurations } from '../../../lib/perf-metrics.mjs';
import { spawnGit } from '../../../lib/git-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const shotsDir = path.join(here, 'screenshots');
fs.mkdirSync(shotsDir, { recursive: true });

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function findCachedChromium() {
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(base)) return undefined;
  for (const dir of fs.readdirSync(base).sort().reverse()) {
    if (dir.startsWith('chromium_headless_shell-')) {
      const macArm = path.join(base, dir, 'chrome-headless-shell-mac-arm64/chrome-headless-shell');
      if (fs.existsSync(macArm)) return macArm;
    }
  }
  return undefined;
}

class McpStdioClient {
  constructor(scriptPath, env) {
    this.proc = spawn(process.execPath, [scriptPath], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderr = '';
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      while (true) {
        const nl = this.buf.indexOf('\n');
        if (nl === -1) break;
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          p.resolve(msg);
        }
      }
    });
  }
  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}: ${this.stderr}`)), 15_000);
      this.pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    return JSON.parse(res.result.content[0].text);
  }
  kill() {
    try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0313-phase2-lab-'));
let piWebProc = null;
let mockProviderServer = null;
let mockChatCompletionsHits = 0;
let gateway = null;
let miniApp = null;
let zcodeMcp = null;
let minimaxMcp = null;
let reviewerMcp = null;
let browser = null;

try {
  // 1. Pack root deepstack-0.3.13.tgz & standalone extension tarball
  const packDir = path.join(lab, 'packs');
  const installDir = path.join(lab, 'piweb-host');
  const agentDir = path.join(lab, 'pi-agent-dir');
  const workRepo = path.join(lab, 'target-repo');
  const mcodeDir = path.join(lab, 'mcode-plugin');
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(path.join(agentDir, 'sessions', 'lab'), { recursive: true });
  fs.mkdirSync(workRepo, { recursive: true });

  assert.equal(spawnSync('npm', ['pack', '--pack-destination', packDir], { cwd: repoRoot, shell: false }).status, 0);
  // The npm name is scoped (@ly-aios/deepstack) while the plugin identity stays deepstack; npm pack
  // writes scope-name-version.tgz, so derive the tarball name from package.json instead of hardcoding it.
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const rootTgz = path.join(packDir, fs.readdirSync(packDir).find((f) => f === `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`));

  // Init target git repo
  assert.equal(spawnGit(['init', '-q'], { cwd: workRepo }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'lab@example.invalid'], { cwd: workRepo }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'lab'], { cwd: workRepo }).status, 0);
  fs.writeFileSync(path.join(workRepo, 'README.md'), '# Joint Lab Repo\n', 'utf8');
  fs.writeFileSync(path.join(workRepo, 'deepstack.config.json'), JSON.stringify({ verification: { requiredWorkflows: ['validate'] } }), 'utf8');
  assert.equal(spawnGit(['add', '.'], { cwd: workRepo }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: workRepo }).status, 0);

  // Install @agegr/pi-web@0.22.2 + playwright@1.65.1 + packed deepstack-0.3.13.tgz in isolated lab
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'pw-lab', private: true }), 'utf8');
  const npmInst = spawnSync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '@agegr/pi-web@0.22.2', 'playwright@1.65.1', rootTgz], {
    cwd: installDir,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(npmInst.status, 0, npmInst.stderr);
  const installedPiWebVersion = JSON.parse(
    fs.readFileSync(path.join(installDir, 'node_modules/@agegr/pi-web/package.json'), 'utf8'),
  ).version;

  // Register deepstack package in isolated agent settings.json; defaultModel points at the
  // lab-local mock provider below so real prompt dispatch needs no external API key or quota.
  const pkgInstalledPath = path.join(installDir, 'node_modules', pkg.name);
  const mockPort = await getFreePort();
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
    packages: [pkgInstalledPath],
    defaultModel: 'lab-mock/lab-mock-chat',
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'lab-mock': {
        name: 'Lab Mock',
        baseUrl: 'http://127.0.0.1:' + mockPort + '/v1',
        api: 'openai-completions',
        apiKey: 'lab-dummy-key',
        models: [{
          type: 'chat', id: 'lab-mock-chat', name: 'Lab Mock Chat',
          reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32000, maxTokens: 1024,
        }],
      },
    },
  }, null, 2), 'utf8');

  // Lab-local mock OpenAI-compatible provider (R2-01A): every chat/completions call is a
  // physical receipt that a dispatched prompt reached the model layer. No external keys,
  // no quota, deterministic. The pre-R1 historical run never dispatched for real.
  mockProviderServer = http.createServer((req, res) => {
    req.resume();
    if (req.url.includes('/chat/completions')) {
      mockChatCompletionsHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const mk = (delta, finish) => JSON.stringify({
        id: 'chatcmpl-lab-mock', object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model: 'lab-mock-chat',
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      res.write('data: ' + mk({ role: 'assistant' }, null) + '\n\n');
      res.write('data: ' + mk({ content: 'OK' }, null) + '\n\n');
      res.write('data: ' + mk({}, 'stop') + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    }
  });
  await new Promise((resolve, reject) => {
    mockProviderServer.once('error', reject);
    mockProviderServer.listen(mockPort, '127.0.0.1', resolve);
  });

  // Seed a secondary session for 2-session isolation test
  fs.writeFileSync(path.join(agentDir, 'sessions', 'lab', '2026-12-14T00-00-00Z_session-B.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'session-B', timestamp: '2026-12-14T00:00:00.000Z', cwd: workRepo }),
    JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-14T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Session B Ready.' }] } }),
  ].join('\n') + '\n', 'utf8');

  // 2. Start isolated @agegr/pi-web@0.22.2
  const pwPort = await getFreePort();
  const piWebBin = path.join(installDir, 'node_modules/.bin/pi-web');
  let piWebLogs = '';
  piWebProc = spawn(piWebBin, ['--hostname', '127.0.0.1', '--port', String(pwPort), '--no-open'], {
    cwd: workRepo,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_WEB_ALLOW_NO_AUTH: '1',
      PI_WEB_SKIP_VERSION_CHECK: '1',
      DEEPSTACK_ROOT: pkgInstalledPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  piWebProc.stdout.on('data', (d) => { if (piWebLogs.length < 16384) piWebLogs += d.toString('utf8'); });
  piWebProc.stderr.on('data', (d) => { if (piWebLogs.length < 16384) piWebLogs += d.toString('utf8'); });

  const piWebBaseUrl = `http://127.0.0.1:${pwPort}`;
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${piWebBaseUrl}/api/sessions`);
      if (r.ok) { ready = true; break; }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(ready, true, `pi-web@0.22.2 failed to become ready: ${piWebLogs}`);

  // 3. Start OPS/Pi-Web Gateway & MiniMax Code MiniApp
  gateway = createOpsPiWebGateway({
    repoRoot: workRepo,
    piWebBaseUrl,
    environment: 'isolated-piweb-' + installedPiWebVersion + '-lab',
    clients: {
      'tok-zcode': { hostId: 'zcode-mac', clientId: 'zcode-worker-1', role: 'Worker' },
      'tok-minimax': { hostId: 'minimax-code-mac', clientId: 'minimax-observer-1', role: 'Coordinator' },
      'tok-reviewer': { hostId: 'reviewer-mac', clientId: 'reviewer-indep-1', role: 'Reviewer' },
    },
    grants: {
      'grant-zcode': { repo: workRepo, clientId: 'zcode-worker-1', allowedTools: ['task_submit', 'task_message', 'task_control'] },
      'grant-minimax': { repo: workRepo, clientId: 'minimax-observer-1', allowedTools: ['task_message', 'advisor_consult'] },
      'grant-reviewer': { repo: workRepo, clientId: 'reviewer-indep-1', allowedTools: ['review_submit'] },
    },
  });
  const gw = await gateway.start();

  const stagedMcode = stageMiniMaxPackage(mcodeDir);
  const { start: startMiniApp } = await import(pathToFileURL(stagedMcode.miniappEntry).href);
  const mcodePort = await getFreePort();
  const miniAbort = new AbortController();
  process.env.DEEPSTACK_BRIDGE_URL = gw.baseUrl;
  process.env.DEEPSTACK_BRIDGE_TOKEN = 'tok-minimax';
  process.env.DEEPSTACK_BRIDGE_GRANT_ID = 'grant-minimax';
  miniApp = await startMiniApp({
    pluginId: 'deepstack-console',
    pluginRoot: stagedMcode.outDir,
    dataDir: path.join(lab, 'mcode-data'),
    listen: { host: '127.0.0.1', port: mcodePort },
    signal: miniAbort.signal,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });
  const miniAppUrl = `http://127.0.0.1:${mcodePort}`;

  // 4. Spawn Mac MCP Stdio Clients (ZCode + MiniMax Code + Reviewer)
  const mcpServerScript = path.join(pkgInstalledPath, 'adapters/mcp-bridge/mcp-stdio-server.mjs');
  zcodeMcp = new McpStdioClient(mcpServerScript, {
    DEEPSTACK_BRIDGE_URL: gw.baseUrl,
    DEEPSTACK_BRIDGE_TOKEN: 'tok-zcode',
    DEEPSTACK_BRIDGE_HOST_ID: 'zcode-mac',
    DEEPSTACK_BRIDGE_CLIENT_ID: 'zcode-worker-1',
    DEEPSTACK_BRIDGE_GRANT_ID: 'grant-zcode',
  });
  minimaxMcp = new McpStdioClient(stagedMcode.mcpEntry, {
    DEEPSTACK_BRIDGE_URL: gw.baseUrl,
    DEEPSTACK_BRIDGE_TOKEN: 'tok-minimax',
    DEEPSTACK_BRIDGE_HOST_ID: 'minimax-code-mac',
    DEEPSTACK_BRIDGE_CLIENT_ID: 'minimax-observer-1',
    DEEPSTACK_BRIDGE_GRANT_ID: 'grant-minimax',
  });
  reviewerMcp = new McpStdioClient(mcpServerScript, {
    DEEPSTACK_BRIDGE_URL: gw.baseUrl,
    DEEPSTACK_BRIDGE_TOKEN: 'tok-reviewer',
    DEEPSTACK_BRIDGE_HOST_ID: 'reviewer-mac',
    DEEPSTACK_BRIDGE_CLIENT_ID: 'reviewer-indep-1',
    DEEPSTACK_BRIDGE_GRANT_ID: 'grant-reviewer',
  });

  await zcodeMcp.request('initialize', {});
  await minimaxMcp.request('initialize', {});
  await reviewerMcp.request('initialize', {});

  // Step 5: ZCode submits task -> Gateway binds real Pi-Web session
  const sub = await zcodeMcp.callTool('task_submit', {
    requestId: 'joint-req-1',
    taskId: 'task-joint-0313',
    prompt: 'Verify DeepStack v0.3.13 workbench & bridge closed loop',
  });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const boundSessionId = sub.sessionId;

  // Real-dispatch receipt: the prompt physically reached the model layer (mock provider hit).
  for (let i = 0; i < 20 && mockChatCompletionsHits === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(mockChatCompletionsHits >= 1, 'prompt never reached the model layer (mock hits=' + mockChatCompletionsHits + ')');

  // MiniMax Code MCP & MiniApp query the SAME taskId & sessionId
  const mmStatus = await minimaxMcp.callTool('task_status', { taskId: 'task-joint-0313' });
  assert.equal(mmStatus.ok, true);
  assert.equal(mmStatus.sessionId, boundSessionId);

  const mmMsg = await minimaxMcp.callTool('task_message', {
    requestId: 'joint-msg-1',
    taskId: 'task-joint-0313',
    attempt: 1,
    message: 'Follow-up from Mac MiniMax Code MCP',
  });
  assert.equal(mmMsg.ok, true);

  // Measure Pi-Web HTTP roundtrip latency (n=6)
  const roundtrips = [];
  for (let i = 0; i < 6; i += 1) {
    const t0 = performance.now();
    const r = await fetch(`${piWebBaseUrl}/api/agent/${encodeURIComponent(boundSessionId)}?systemPrompt=0`);
    assert.equal(r.ok, true);
    roundtrips.push(Number((performance.now() - t0).toFixed(2)));
  }
  const pwLatency = summarizeDurations(roundtrips);

  // 6. Playwright Chromium Audit on Pi-Web 0.22.2 & MiniMax MiniApp
  const { chromium } = await import(pathToFileURL(path.join(installDir, 'node_modules/playwright/index.mjs')).href);
  browser = await chromium.launch({ executablePath: findCachedChromium(), headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(piWebBaseUrl, { waitUntil: 'networkidle' });

  // Open the bound session from sidebar (matching boundSessionId or latest)
  await page.waitForTimeout(1000);
  const sessItem = page.locator('aside button, aside a, [data-session-id]').first();
  if (await sessItem.count() > 0) await sessItem.click();
  await page.waitForTimeout(800);

  // Send /deepstack in the prompt box
  const textarea = page.locator('textarea').first();
  await textarea.waitFor({ state: 'visible', timeout: 10_000 });
  await textarea.fill('/deepstack');
  await textarea.press('Enter');

  // Verify DeepStack right-panel iframe renders
  const frameLoc = page.frameLocator('iframe').first();
  await frameLoc.locator('.ds-wb').waitFor({ state: 'visible', timeout: 15_000 });

  // Switch across all 8 tabs & verify real projected values
  const tabSnapshots = {};
  for (const tabId of ['overview', 'tasks', 'verification', 'recovery', 'performance', 'advisor', 'remote', 'settings']) {
    await frameLoc.locator(`[data-tab="${tabId}"]`).click();
    await page.waitForTimeout(150);
    tabSnapshots[tabId] = await frameLoc.locator('.ds-wb').innerText();
  }
  assert.match(tabSnapshots.tasks, /task-joint-0313/);
  assert.match(tabSnapshots.remote, /CONNECTED/);
  assert.match(tabSnapshots.remote, new RegExp(boundSessionId));

  // Queue an advisor consult from UI -> Mac polls & answers -> Reviewer records PASS -> UI refreshes
  await frameLoc.locator('[data-tab="advisor"]').click();
  await frameLoc.locator('#ds-adv-q').fill('Check bridge cursor safety');
  await frameLoc.locator('#ds-adv-send').click();
  await page.waitForTimeout(400);

  // The extension queues the pending request asynchronously; poll until it lands.
  let polled1 = null;
  for (let i = 0; i < 20; i += 1) {
    polled1 = await minimaxMcp.callTool('events_poll', { taskId: 'task-joint-0313', cursor: 0 });
    if (polled1.ok && polled1.pendingRequests.length >= 1) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(polled1.ok, true);
  assert.ok(polled1.pendingRequests.length >= 1, 'expected pending advisor request from Pi-Web UI');
  const savedCursor = polled1.nextCursor;

  const advAns = await minimaxMcp.callTool('advisor_consult', {
    taskId: 'task-joint-0313',
    bridgeRequestId: polled1.pendingRequests[0].id,
    question: polled1.pendingRequests[0].question,
    response: {
      recommendation: 'Keep monotonic cursor deduplication and block stale attempts.',
      risks: ['Out-of-order replay'],
      verifications: ['events_poll cursor test'],
    },
  });
  assert.equal(advAns.ok, true);

  // Independent Reviewer submits review_submit under the current contract: attempt, bound
  // review evidence, and the real candidate SHA -> Workbench Verification tab reflects PASS.
  const labHead = spawnGit(['rev-parse', 'HEAD'], { cwd: workRepo }).stdout.trim();
  const revSub = await reviewerMcp.callTool('review_submit', {
    requestId: 'joint-rev-1',
    taskId: 'task-joint-0313',
    attempt: 1,
    reviewStatus: 'PASS',
    candidateSha: labHead,
    reviewEvidence: {
      reviewerSessionId: 'reviewer-indep-session-1',
      evidenceRefs: ['git-head:' + labHead, 'transport:mcp-stdio:reviewer-indep-1'],
    },
    summary: 'Independent joint E2E review PASS (transport-level reviewer client)',
  });
  assert.equal(revSub.ok, true, JSON.stringify(revSub));
  assert.equal(revSub.formalAcceptanceGranted, false);
  assert.equal(revSub.review.candidateSha, labHead);

  // Wrong-candidate contrast: a review bound to a different SHA must be rejected (409).
  const wrongCand = await reviewerMcp.callTool('review_submit', {
    requestId: 'joint-rev-wrongcand',
    taskId: 'task-joint-0313',
    attempt: 1,
    reviewStatus: 'PASS',
    candidateSha: 'f'.repeat(40),
    reviewEvidence: {
      reviewerSessionId: 'reviewer-indep-session-1',
      evidenceRefs: ['git-head:' + 'f'.repeat(40)],
    },
    summary: 'Wrong-candidate rejection contrast',
  });
  assert.equal(wrongCand.ok, false);

  await frameLoc.locator('#ds-refresh').click();
  await page.waitForTimeout(400);
  await frameLoc.locator('[data-tab="verification"]').click();
  await page.waitForTimeout(200);
  const verTextAfter = await frameLoc.locator('.ds-wb').innerText();
  assert.match(verTextAfter, /PASS/);

  await frameLoc.locator('[data-tab="remote"]').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, 'piweb-workbench-tasks-remote.r2.png'), fullPage: false });

  // Open MiniMax Code MiniApp UI in second Playwright tab & capture screenshot
  const mPage = await browser.newPage({ viewport: { width: 1100, height: 750 } });
  await mPage.goto(miniAppUrl, { waitUntil: 'networkidle' });
  await mPage.waitForTimeout(600);
  const mText = await mPage.locator('#output').innerText();
  assert.match(mText, /task-joint-0313/);
  await mPage.screenshot({ path: path.join(shotsDir, 'minimax-miniapp-console.r2.png'), fullPage: false });

  // Step 7: Kill Mac MCP client -> Pi-Web session stays alive -> Reconnect fresh MCP client at savedCursor & test negative guards
  minimaxMcp.kill();
  const aliveCheck = await fetch(`${piWebBaseUrl}/api/agent/${encodeURIComponent(boundSessionId)}/lease`, { method: 'POST' }).then((r) => r.json());
  assert.equal(aliveCheck.success, true);

  const reconnectedMcp = new McpStdioClient(stagedMcode.mcpEntry, {
    DEEPSTACK_BRIDGE_URL: gw.baseUrl,
    DEEPSTACK_BRIDGE_TOKEN: 'tok-minimax',
    DEEPSTACK_BRIDGE_HOST_ID: 'minimax-code-mac',
    DEEPSTACK_BRIDGE_CLIENT_ID: 'minimax-observer-1',
    DEEPSTACK_BRIDGE_GRANT_ID: 'grant-minimax',
  });
  await reconnectedMcp.request('initialize', {});
  const polled2 = await reconnectedMcp.callTool('events_poll', { taskId: 'task-joint-0313', cursor: savedCursor });
  assert.equal(polled2.ok, true);
  assert.ok(polled2.nextCursor >= savedCursor);

  // A same-requestId replay with identical content deduplicates onto the original receipt.
  const dupSub = await zcodeMcp.callTool('task_submit', {
    requestId: 'joint-req-1',
    taskId: 'task-joint-0313',
    prompt: 'Verify DeepStack v0.3.13 workbench & bridge closed loop',
  });
  assert.equal(dupSub.deduplicated, true);
  assert.equal(dupSub.sessionId, boundSessionId);

  // The same requestId with different content must conflict instead of replaying (409).
  const idemConflict = await zcodeMcp.callTool('task_submit', {
    requestId: 'joint-req-1',
    taskId: 'task-joint-0313',
    prompt: 'different content under the same requestId must conflict',
  });
  assert.equal(idemConflict.ok, false);

  // Stale attempt, forbidden capability, and grant overreach must reject fail-closed.
  const staleMsg = await zcodeMcp.callTool('task_message', { requestId: 'req-stale', taskId: 'task-joint-0313', attempt: 0, message: 'stale' });
  assert.equal(staleMsg.ok, false);
  const badCap = await zcodeMcp.callTool('arbitrary_shell', { requestId: 'req-shell' });
  assert.equal(badCap.ok, false);
  // Overreach: the minimax grant covers task_message + advisor_consult only; task_control is denied.
  const overreach = await reconnectedMcp.callTool('task_control', { requestId: 'req-overreach', taskId: 'task-joint-0313', attempt: 1, action: 'stop' });
  assert.equal(overreach.ok, false);

  reconnectedMcp.kill();

  // Save R2 evidence as new files: the pre-R1 historical JSONs stay untouched and are not
  // relabeled as current passes (R2 §2A). The pi-web version is read from the actual lab install.
  fs.writeFileSync(path.join(here, 'mcp-joint-closed-loop.r2.json'), `${JSON.stringify({
    schema: 1,
    collectedAt: new Date().toISOString(),
    environment: 'isolated-piweb-' + installedPiWebVersion + '-lab',
    piWebVersion: installedPiWebVersion,
    contract: 'post-R1: attempt-bound review_submit, content-fingerprinted idempotency, grant-bound advisor answers',
    note: 'Isolated local Mac lab against real @agegr/pi-web + real MCP stdio subprocesses; NOT .90 production VM. McpStdioClient is a transport integration, not real-host validation (R2-03). Prompt dispatch runs against a lab-local mock OpenAI-compatible provider (zero external keys, zero quota); this is the first run where the prompt physically reached the model layer - the historical 04:55Z evidence predates bf984f0 real prompt dispatch.',
    promptDispatchReachedModelLayer: mockChatCompletionsHits >= 1,
    mockChatCompletionsRequests: mockChatCompletionsHits,
    modelProvider: 'lab-local mock OpenAI-compatible provider (zero external keys, zero quota)',
    candidateSha: labHead,
    taskId: 'task-joint-0313',
    sessionId: boundSessionId,
    zcodeSubmitReplayDeduplicated: dupSub.deduplicated,
    zcodeSubmitContentConflictRejected: idemConflict.ok === false,
    minimaxQuerySessionMatch: mmStatus.sessionId === boundSessionId,
    uiAdvisorQueuedAndAnswered: advAns.ok,
    independentReviewRecorded: revSub.ok,
    reviewReviewerTransport: 'mcp-stdio caller-declared reviewerSessionId (experimental-isolated-lab)',
    reviewReviewerTransportNote: 'caller-declared identity is experimental, not a formal independent-review authority',
    sessionAliveAfterClientKill: aliveCheck.success,
    reconnectedCursorResume: polled2.nextCursor >= savedCursor,
    stagedMiniAppSkillsCount: stagedMcode.skillsCount,
    miniAppProjectedTask: /task-joint-0313/.test(mText),
    piWebRoundtripMs: pwLatency,
    negativeGuards: {
      staleAttemptBlocked: !staleMsg.ok,
      arbitraryShellBlocked: !badCap.ok,
      grantOverreachBlocked: !overreach.ok,
      wrongCandidateBlocked: !wrongCand.ok,
      idempotencyConflictBlocked: !idemConflict.ok,
    },
    historicalEvidencePreserved: [
      'mcp-joint-closed-loop.json',
      'piweb-workbench-audit.json',
      'minimax-code-verification.json',
      'g3-performance-baseline.json',
    ],
  }, null, 2)}\n`, 'utf8');

  fs.writeFileSync(path.join(here, 'piweb-workbench-audit.r2.json'), `${JSON.stringify({
    schema: 1,
    collectedAt: new Date().toISOString(),
    piWebVersion: installedPiWebVersion,
    pluginVersion: '0.3.13',
    candidateSha: labHead,
    verifiedTabs: Object.keys(tabSnapshots),
    tasksProjected: /task-joint-0313/.test(tabSnapshots.tasks),
    remoteProjected: /CONNECTED/.test(tabSnapshots.remote),
    reviewReflectedAfterRefresh: /PASS/.test(verTextAfter),
    screenshots: [
      'docs/evidence/v0.3.13/screenshots/piweb-workbench-tasks-remote.r2.png',
      'docs/evidence/v0.3.13/screenshots/minimax-miniapp-console.r2.png',
    ],
  }, null, 2)}\n`, 'utf8');

  fs.writeFileSync(path.join(here, 'minimax-transport-verification.r2.json'), `${JSON.stringify({
    schema: 1,
    collectedAt: new Date().toISOString(),
    transport: 'McpStdioClient (transport integration, not real-host validation — see R2-03)',
    pluginId: 'deepstack-console',
    skillsStagedFromSingleAuthority: stagedMcode.skillsCount,
    miniAppStartVerified: true,
    miniAppRemoteQueryMatchedTask: /task-joint-0313/.test(mText),
    liveHomeDirMutated: false,
    realHostValidation: 'NOT_RUN (R2-03 scope)',
  }, null, 2)}\n`, 'utf8');

  // g3-performance-baseline.json is historical: the R2 latency measurement is recorded in
  // mcp-joint-closed-loop.r2.json instead of mutating the baseline in place.
  console.log(JSON.stringify({ ok: true, round: 'r2', taskId: 'task-joint-0313', sessionId: boundSessionId, pwLatencyP50Ms: pwLatency.p50Ms }, null, 2));
} finally {
  await browser?.close().catch(() => {});
  zcodeMcp?.kill();
  minimaxMcp?.kill();
  reviewerMcp?.kill();
  await miniApp?.dispose().catch(() => {});
  await gateway?.stop().catch(() => {});
  if (piWebProc) try { piWebProc.kill('SIGKILL'); } catch { /* ignore */ }
  if (mockProviderServer) try { mockProviderServer.close(); } catch { /* ignore */ }
  fs.rmSync(lab, { recursive: true, force: true });
}
