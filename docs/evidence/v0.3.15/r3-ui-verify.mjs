#!/usr/bin/env node
/**
 * v0.3.15 R3 Workbench V2 real browser verification (Playwright + system Chrome).
 * - Serves the real extensions/deepstack-pi/web/workbench.js plus a host harness that uses
 *   lib/workbench-view.mjs to normalize fixtures and answer UI messages.
 * - Drives all five tabs, settings, local/remote views, 480px/320px, light/dark, zh/en,
 *   keyboard navigation, focus/scroll stability during stream updates, and S01-S06 states.
 * - Writes screenshots and a JSON report under docs/evidence/v0.3.15/r3-ui/.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeWorkbenchView } from '../../../lib/workbench-view.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT_DIR = path.join(HERE, 'r3-ui');
const SHOT_DIR = path.join(OUT_DIR, 'screenshots');
const WORKBENCH_JS = path.join(ROOT, 'extensions', 'deepstack-pi', 'web', 'workbench.js');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_MODULE,
  '/Users/pwl/.npm/_npx/9833c18b2d85bc59/node_modules/playwright/index.mjs',
].filter(Boolean);

function gitOutput(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', shell: false, timeout: 30_000 });
  return res.status === 0 ? String(res.stdout || '').trim() : null;
}
const CANDIDATE_SHA = gitOutput(['rev-parse', 'HEAD']) || null;
const CANDIDATE_TREE = gitOutput(['rev-parse', 'HEAD^{tree}']) || null;
const WORKTREE_CLEAN = gitOutput(['status', '--porcelain']) === '';

const SHA = 'a1b2c3d4e5f6'.padEnd(40, '0');
const TREE_A = 'e4f5a6b7c8d9'.padEnd(40, '1');
const TREE_B = '000ffff00000'.padEnd(40, '2');

function makeController(receipts = []) {
  return {
    configured: true,
    provider: {
      id: 'ops-lab', kind: 'external', status: 'CONNECTED', source: 'control-plane',
      lastSyncAt: '2026-12-16T08:00:01.000Z', connectionRef: 'development-labs', environment: 'isolated-experimental-lab',
    },
    identity: { role: 'Controller', clientId: 'controller-1', hostId: 'pi-web' },
    capabilities: Object.fromEntries(['propose', 'message', 'pause', 'resume', 'stop', 'retry', 'takeover'].map((k) => [k, { supported: true }])),
    receipts,
    approvals: [{ approvalId: 'apr-example-01', action: 'stop', taskId: 'T-02', attempt: 2, status: 'approved' }],
  };
}

const REMOTE_DATA = {
  updatedAt: '2026-12-16T08:00:01.000Z',
  projects: [
    { id: 'p1', name: 'DeepStack · R1', host: 'MCode CLI', status: 'RUNNING', attempt: 1, note: '执行中' },
    { id: 'p2', name: '示例项目 B', host: 'Pi-Web', status: 'BLOCKED', attempt: 2, note: '等待范围确认' },
    { id: 'p3', name: '示例项目 C', host: 'Pi CLI', status: 'REVIEW', attempt: 1, note: 'CI 已提交' },
  ],
  tasks: [
    { id: 'T-1', title: 'R1 · 核心基础', project: 'DeepStack', host: 'MCode CLI', attempt: 1, status: 'RUNNING' },
    { id: 'T-02', title: 'T-02 · 媒资接口', project: '示例项目 B', host: 'Pi-Web', attempt: 2, status: 'BLOCKED', blockReason: '接口契约与实现不一致，需明确修改范围。', authorization: '允许补充要求', candidateHead: SHA, candidateTree: TREE_A },
    { id: 'T-03', title: 'T-03 · 稳定性测试', project: '示例项目 C', host: 'Pi CLI', attempt: 1, status: 'REVIEW' },
  ],
  counts: { running: 3, intervention: 1, queued: 8, review: 2 },
  quality: {
    taskId: 'T-03', attempt: 1, candidateHead: SHA, candidateTree: TREE_A,
    checks: [
      { id: 'review', status: 'REWORK_REQUIRED', rawStatus: 'REWORK_REQUIRED', binding: 'bound', detail: 'reviewer-01' },
      { id: 'ci', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
      { id: 'candidate-binding', status: 'PASS', rawStatus: 'PASS', binding: 'bound' },
      { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority' },
    ],
    link: 'https://example.invalid/evidence/T-03',
  },
  nodes: [
    { id: 'worker-a', label: 'Worker A', host: 'MCode CLI', status: 'ONLINE', heartbeatSeconds: 5, activity: '执行中' },
    { id: 'worker-b', label: 'Worker B', host: 'Pi-Web', status: 'ONLINE', heartbeatSeconds: 8, activity: '等待介入' },
    { id: 'worker-c', label: 'Worker C', host: 'Pi CLI', status: 'UNKNOWN', heartbeatSeconds: 120, activity: '最后见于 2 分钟前' },
  ],
  costThisRound: null,
  eventLagMs: null,
  stateSource: 'control-plane',
  attention: [{ code: 'intervention', tone: 'warn', count: 1, detail: '1 个任务需要人工确认。' }],
  worker: { id: 'worker-b', host: 'Pi-Web' },
  writer: 'worker-b',
};

const ACCEPTED_RECEIPT = {
  commandId: 'cmd-accepted-01', kind: 'message', state: 'accepted', reason: 'accepted-by-provider',
  target: { taskId: 'T-02', attempt: 2 }, reconcileAttempts: 0,
  stages: { submitted: true, submittedAt: '2026-12-16T08:00:01.000Z', accepted: true, acceptedAt: '2026-12-16T08:00:02.000Z', delivered: false, deliveredAt: null, effected: false, effectedAt: null },
  history: [
    { state: 'proposed', at: '2026-12-16T08:00:01.000Z', reason: null },
    { state: 'accepted', at: '2026-12-16T08:00:02.000Z', reason: 'accepted-by-provider' },
  ],
  createdAt: '2026-12-16T08:00:01.000Z', updatedAt: '2026-12-16T08:00:02.000Z',
};

function baseRaw() {
  return {
    now: '2026-12-16T08:00:01.000Z',
    version: '0.3.15',
    locale: 'zh',
    viewMode: 'local',
    host: 'pi-web',
    repoRoot: '/Users/example/deepstack',
    sessionId: 'sess-demo',
    mode: 'observe',
    modelReference: 'group/model-large',
    lease: { status: 'LOCKED', held: true, owner: 'writer-1' },
    envelope: { taskId: 'DS-R1', title: 'R3 · 基础重构', status: 'claimed', attempt: 1, candidateHead: SHA, candidateTree: TREE_A, taskSessionBound: true },
    verification: {
      ci: 'PASS', ciRawStatus: 'PASS', ciBinding: 'bound',
      review: 'PASS', reviewRawStatus: 'PASS', reviewBinding: 'bound',
      formalAcceptance: 'NOT_QUALIFIED',
      ciRecord: { rawStatus: 'PASS', status: 'PASS', binding: 'bound', candidateTree: TREE_A, commitSha: SHA, runId: 42 },
      reviewRecord: { status: 'PASS', rawStatus: 'PASS', binding: 'bound', candidateTree: TREE_A, reviewerClientId: 'reviewer-01', reviewerHostId: 'minimax-code', evidenceGrade: 'experimental-isolated-lab' },
    },
    quality: {
      unitTest: { status: 'PASS' }, integrationTest: { status: 'PASS' },
      ci: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      review: { rawStatus: 'PASS', effectiveStatus: 'PASS', binding: 'bound' },
      acceptance: 'NOT_QUALIFIED',
    },
    recovery: { stateReadable: true, executionReconciled: 'ACTIVE', storageSettled: true, problemCodes: [], next: [] },
    performance: { toolCalls: 18 },
    advisor: {
      mode: 'bounded-auto', model: 'host:advisor-model', owner: 'native',
      intervalSteps: 10, finalReview: true, steps: 7, callsUsed: 2, callsKnown: true, maxCalls: 12,
      pending: { active: false }, lastOutcome: { status: 'NO_CONCERNS', recommendation: 'No material concerns.' },
      history: [{ id: 'adv-h1', status: 'ANSWERED', question: 'Check ordering', recommendation: 'Proceed with counterexample first.', taskId: 'DS-R1', attempt: 1 }],
    },
    settings: {
      connectors: { github: false, ops: false },
      model: { reference: 'host:model', advisorModel: 'host:advisor-model', known: true },
      configSources: [{ layer: 'project', path: '/repo/deepstack.config.json', present: true }, { layer: 'user', path: '/home/user/.deepstack/config.json', present: true }],
      profile: '/Users/example/deepstack', configState: 'VALID',
      build: { version: '0.3.15', manifestSha256: '9f8e7d6c5b4a3210' },
    },
    insights: {
      tokens: { mainInput: 24800, mainOutput: 3200, advisorTokens: null, totalCost: null, cacheHitRate: null, runtimeSeconds: 272 },
      checkpoint: 'SETTLED', usageSource: 'host-usage',
    },
    tasks: {
      session: [{ taskId: 'DS-R1', title: 'R1 · 核心基础', status: 'dispatched', attempt: 1, bound: true, meta: '当前执行包' }],
      local: [
        { taskId: 'DS-R2', title: 'R2 · 执行宿主', status: 'pending', attempt: 2, bound: false, meta: '依赖 R1 验收' },
        { taskId: 'DS-R0', title: '近期历史任务', status: 'terminal', attempt: 1, bound: false, meta: '非当前会话绑定' },
      ],
      issues: [{ taskId: 'issue-43', title: 'Issue #43', status: 'dispatched', attempt: 1 }],
      ops: [{ taskId: 'ops-1', title: 'OPS task', status: 'dispatched', attempt: 1 }],
    },
    controller: makeController([ACCEPTED_RECEIPT]),
    remoteData: REMOTE_DATA,
  };
}

function scenarioRaw(scenario) {
  if (scenario === 'full') return baseRaw();
  if (scenario === 'mismatch') {
    const raw = baseRaw();
    raw.envelope = { ...raw.envelope, status: 'terminal', candidateTree: TREE_A };
    raw.verification = {
      ...raw.verification,
      ci: 'UNKNOWN', ciRawStatus: 'PASS', ciBinding: 'stale-tree',
      review: 'UNKNOWN', reviewRawStatus: 'PASS', reviewBinding: 'stale-tree',
      ciRecord: { rawStatus: 'PASS', status: 'UNKNOWN', binding: 'stale-tree', candidateTree: TREE_B, commitSha: SHA, runId: 43 },
      reviewRecord: { status: 'UNKNOWN', rawStatus: 'PASS', binding: 'stale-tree', candidateTree: TREE_B, reviewerClientId: 'reviewer-01', reviewerHostId: 'minimax-code', evidenceGrade: 'experimental-isolated-lab' },
    };
    raw.quality = {
      unitTest: { status: 'PASS' }, integrationTest: { status: 'NOT_RUN' },
      ci: { rawStatus: 'PASS', effectiveStatus: 'UNKNOWN', binding: 'stale-tree', candidateTree: TREE_B },
      review: { rawStatus: 'PASS', effectiveStatus: 'UNKNOWN', binding: 'stale-tree', candidateTree: TREE_B },
      acceptance: 'NOT_QUALIFIED',
    };
    return raw;
  }
  if (scenario === 'waiting') {
    const raw = baseRaw();
    raw.advisor = {
      ...raw.advisor,
      mode: 'bounded-auto', owner: 'native', steps: 10, callsUsed: 2, maxCalls: 12,
      pending: { active: true, trigger: 'every-n-steps', mode: 'periodic', requestId: 'adv2-wait-01', waitedSeconds: 8, since: '2026-12-16T08:00:01.000Z' },
    };
    return raw;
  }
  if (scenario === 'unknown') {
    const raw = baseRaw();
    raw.viewMode = 'remote';
    raw.controller = makeController([{
      commandId: 'cmd-example-01', kind: 'stop', state: 'unknown', reason: 'timeout',
      target: { taskId: 'T-02', attempt: 2 }, reconcileAttempts: 0,
      stages: { submitted: true, submittedAt: '2026-12-16T08:00:01.000Z', accepted: false, acceptedAt: null, delivered: false, deliveredAt: null, effected: false, effectedAt: null },
      history: [{ state: 'proposed', at: '2026-12-16T08:00:01.000Z', reason: null }, { state: 'unknown', at: '2026-12-16T08:00:06.000Z', reason: 'timeout' }],
      createdAt: '2026-12-16T08:00:01.000Z', updatedAt: '2026-12-16T08:00:06.000Z',
    }]);
    return raw;
  }
  if (scenario === 'stale') {
    const raw = baseRaw();
    raw.viewMode = 'remote';
    raw.controller = {
      ...makeController([]),
      provider: { id: 'ops-lab', kind: 'external', status: 'DISCONNECTED', source: 'control-plane', lastSyncAt: '2026-12-16T08:00:01.000Z', connectionRef: 'development-labs' },
    };
    return raw;
  }
  throw new Error('unknown scenario ' + scenario);
}

function propsFor(raw) {
  const view = normalizeWorkbenchView(raw);
  return {
    ...view,
    view,
    version: raw.version,
    locale: raw.locale,
    initialTab: 'overview',
    mode: raw.mode,
    host: raw.host,
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function reduceMessage(raw, message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'set-locale' && (message.locale === 'zh' || message.locale === 'en')) raw.locale = message.locale;
  else if (message.type === 'set-view-mode' && (message.viewMode === 'local' || message.viewMode === 'remote')) raw.viewMode = message.viewMode;
  else if (message.type === 'set-connectors') raw.settings.connectors = { github: message.connectors?.github === true, ops: message.connectors?.ops === true };
  else if (message.type === 'set-advisor-mode') raw.advisor.mode = message.mode;
  else if (message.type === 'controller-set-provider') {
    if (message.provider === 'local') {
      raw.controller = {
        configured: true,
        provider: { id: 'local', kind: 'local', status: 'CONNECTED', source: 'local-repository', lastSyncAt: '2026-12-16T08:00:01.000Z' },
        identity: { role: 'Controller', clientId: 'pi-web:sess-demo', hostId: 'pi-web' },
        capabilities: { propose: { supported: true }, message: { supported: true }, pause: { supported: false, reason: 'local-provider-cannot-pause-execution' }, resume: { supported: false }, stop: { supported: false, reason: 'local-provider-cannot-terminate-writer' }, retry: { supported: false }, takeover: { supported: false } },
        receipts: raw.controller?.receipts || [],
        approvals: [],
      };
    } else {
      raw.controller = { configured: false, provider: { id: 'none', kind: 'none', status: 'DISCONNECTED' }, identity: null, capabilities: null, receipts: [] };
    }
  } else if (message.type === 'controller-command') {
    const kind = message.kind;
    const receipt = {
      commandId: message.commandId,
      kind,
      state: 'accepted',
      reason: kind === 'stop' ? 'stop-request-accepted-not-stopped' : 'accepted-by-provider',
      target: message.target,
      refusal: null,
      reconcileAttempts: 0,
      stages: { submitted: true, submittedAt: '2026-12-16T08:00:10.000Z', accepted: true, acceptedAt: '2026-12-16T08:00:10.500Z', delivered: false, deliveredAt: null, effected: false, effectedAt: null },
      history: [{ state: 'proposed', at: '2026-12-16T08:00:10.000Z', reason: null }, { state: 'accepted', at: '2026-12-16T08:00:10.500Z', reason: 'accepted' }],
      createdAt: '2026-12-16T08:00:10.000Z',
      updatedAt: '2026-12-16T08:00:10.500Z',
    };
    raw.controller.receipts = [receipt, ...(raw.controller.receipts || [])];
  } else if (message.type === 'controller-reconcile') {
    const receipt = (raw.controller?.receipts || []).find((r) => r.commandId === message.commandId);
    if (receipt) {
      receipt.state = 'effected';
      receipt.reason = 'confirmed-effected';
      receipt.reconcileAttempts = (receipt.reconcileAttempts || 0) + 1;
      receipt.stages = { submitted: true, submittedAt: receipt.stages?.submittedAt || null, accepted: true, acceptedAt: receipt.stages?.acceptedAt || '2026-12-16T08:00:12.000Z', delivered: true, deliveredAt: '2026-12-16T08:00:12.000Z', effected: true, effectedAt: '2026-12-16T08:00:12.000Z' };
      receipt.updatedAt = '2026-12-16T08:00:12.000Z';
    }
  } else if (message.type === 'advisor-cancel') {
    raw.advisor.pending = { active: false };
    raw.advisor.lastOutcome = { status: 'CANCELLED', recommendation: null, concerns: [] };
  }
}

const sessions = new Map();

function serveHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DeepStack Workbench Harness</title>
<link rel="icon" href="data:," />
<style>
  html, body { margin: 0; padding: 0; background: #eef1f5; }
  body { display: flex; justify-content: center; padding: 16px; }
  #panel { width: 480px; height: 650px; background: #fff; overflow: hidden; box-shadow: 0 2px 12px rgba(15,23,42,0.14); }
  @media (prefers-color-scheme: dark) { html, body { background: #101820; } #panel { background: #1a2430; } }
</style></head><body>
<div id="panel"></div>
<script type="module">
import workbenchCard from '/workbench.js';
const params = new URLSearchParams(location.search);
const scenario = params.get('scenario') || 'full';
const sid = params.get('sid') || 's1';
window.__sent = [];
let props = await (await fetch('/api/props?scenario=' + encodeURIComponent(scenario) + '&sid=' + encodeURIComponent(sid))).json();
const panel = document.getElementById('panel');
const card = {
  el: panel,
  get props() { return props; },
  send(msg) {
    window.__sent.push(msg);
    handle(msg);
  },
  cancel() { window.__cancelled = true; },
};
const instance = workbenchCard(card);
async function handle(msg) {
  const res = await fetch('/api/message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid, message: msg }) });
  const next = await res.json();
  if (next.props) {
    props = next.props;
    instance.update({ ...card, props });
  }
}
window.__wb = {
  instance,
  get props() { return props; },
  sent: window.__sent,
  async streamUpdate() {
    const res = await fetch('/api/stream?sid=' + encodeURIComponent(sid));
    const next = await res.json();
    props = next.props;
    instance.update({ ...card, props });
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  },
  ready: true,
};
</script></body></html>`;
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(serveHtml());
      return;
    }
    if (url.pathname === '/workbench.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(WORKBENCH_JS, 'utf8'));
      return;
    }
    if (url.pathname === '/api/props') {
      const scenario = url.searchParams.get('scenario') || 'full';
      const sid = url.searchParams.get('sid') || 's1';
      if (!sessions.has(sid)) sessions.set(sid, { scenario, raw: scenarioRaw(scenario), tick: 0 });
      json(200, propsFor(sessions.get(sid).raw));
      return;
    }
    if (url.pathname === '/api/stream') {
      const sid = url.searchParams.get('sid') || 's1';
      const session = sessions.get(sid);
      if (session) {
        session.tick += 1;
        session.raw.now = `2026-12-16T08:00:0${Math.min(9, session.tick + 1)}.000Z`;
        session.raw.performance = { ...(session.raw.performance || {}), toolCalls: (session.raw.performance?.toolCalls || 0) + 1 };
      }
      json(200, { props: propsFor(session.raw) });
      return;
    }
    if (url.pathname === '/api/message' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const session = sessions.get(body.sid);
        if (!session) return json(404, { error: 'unknown session' });
        reduceMessage(session.raw, body.message);
        json(200, { props: propsFor(session.raw) });
      });
      return;
    }
    json(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const { server, port } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  let chromium;
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try { ({ chromium } = await import(pathToFileURL(candidate).href)); break; } catch { /* try next */ }
  }
  if (!chromium) throw new Error('playwright module not found; set PLAYWRIGHT_MODULE');
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const assertions = [];
  const consoleErrors = [];
  const pageErrors = [];
  const interactions = [];
  const screenshots = [];
  let sidCounter = 0;

  function check(name, condition, detail) {
    assertions.push({ name, pass: Boolean(condition), detail: detail === undefined ? null : detail });
  }
  async function openPage({ scenario = 'full', width = 480, height = 650, colorScheme = 'light' } = {}) {
    sidCounter += 1;
    const context = await browser.newContext({
      colorScheme, viewport: { width: width + 80, height: height + 80 }, deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(`${scenario}: ${msg.text()}`); });
    page.on('pageerror', (err) => pageErrors.push(`${scenario}: ${err.message}`));
    await page.goto(`${base}/?scenario=${scenario}&sid=s${sidCounter}`);
    await page.waitForFunction(() => window.__wb && window.__wb.ready === true);
    await page.evaluate(({ w, h }) => {
      const panel = document.getElementById('panel');
      panel.style.width = `${w}px`;
      panel.style.height = `${h}px`;
    }, { w: width, h: height });
    await page.waitForTimeout(60);
    return { page, context, sid: `s${sidCounter}` };
  }
  async function shot(page, name) {
    const file = path.join(SHOT_DIR, name);
    await page.locator('#panel').screenshot({ path: file });
    screenshots.push({ name, path: path.relative(ROOT, file), bytes: fs.statSync(file).size, sha256: sha256File(file) });
  }
  async function geometry(page) {
    return page.evaluate(() => {
      const root = document.querySelector('.ds-wb');
      const rect = root.getBoundingClientRect();
      const all = [...root.querySelectorAll('*')];
      const overflow = all.filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        if (el.closest('.ds-overlay')) return false;
        return r.right > rect.right + 1.5 || r.left < rect.left - 1.5;
      }).slice(0, 8).map((el) => ({ tag: el.tagName, cls: el.className, text: (el.textContent || '').slice(0, 30) }));
      const mode = root.querySelector('.ds-mode-switch')?.getBoundingClientRect();
      const settings = root.querySelector('.ds-settings-btn')?.getBoundingClientRect();
      const tabs = [...root.querySelectorAll('.ds-tab')].map((t) => {
        const r = t.getBoundingClientRect();
        return { text: t.textContent, width: Math.round(r.width * 10) / 10, selected: t.getAttribute('aria-selected') };
      });
      const styles = getComputedStyle(root);
      return {
        panelWidth: Math.round(rect.width), panelHeight: Math.round(rect.height),
        rootScrollWidth: root.scrollWidth, rootClientWidth: root.clientWidth,
        pageScrollWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth,
        overflow,
        modeWidth: mode ? Math.round(mode.width * 10) / 10 : null,
        modeHeight: mode ? Math.round(mode.height * 10) / 10 : null,
        settingsWidth: settings ? Math.round(settings.width * 10) / 10 : null,
        settingsHeight: settings ? Math.round(settings.height * 10) / 10 : null,
        tabs,
        fontSize: styles.fontSize,
        bg: styles.backgroundColor,
        fg: styles.color,
        tabCount: tabs.length,
        settingsButtonCount: root.querySelectorAll('.ds-settings-btn').length,
      };
    });
  }

  try {
    // ---------------- Local workbench: all tabs + settings at 480px, light, zh
    {
      const { page, context } = await openPage({ scenario: 'full', width: 480, height: 650, colorScheme: 'light' });
      const g0 = await geometry(page);
      check('480: five main tabs + settings entry', g0.tabCount === 5 && g0.settingsButtonCount === 1, g0.tabs);
      check('480: no horizontal overflow', g0.overflow.length === 0 && g0.rootScrollWidth <= g0.rootClientWidth + 1, g0.overflow);
      check('480: mode switch ~452x34', Math.abs(g0.modeWidth - 452) <= 1.5 && Math.abs(g0.modeHeight - 34) <= 1, { w: g0.modeWidth, h: g0.modeHeight });
      check('480: settings button 35x28', Math.abs(g0.settingsWidth - 35) <= 1.5 && Math.abs(g0.settingsHeight - 28) <= 1, { w: g0.settingsWidth, h: g0.settingsHeight });
      check('480: body font 14px', g0.fontSize === '14px', g0.fontSize);
      check('light: white surface + dark text', g0.bg === 'rgb(255, 255, 255)' && g0.fg === 'rgb(31, 41, 55)', { bg: g0.bg, fg: g0.fg });
      const overviewText = await page.locator('[data-panel="overview"]').innerText();
      check('local overview shows task/projection/attention/actions',
        overviewText.includes('当前研发任务') && overviewText.includes('统一任务与证据状态投影') && overviewText.includes('DS-R1')
        && overviewText.includes('存储') === false && overviewText.includes('需要关注') && overviewText.includes('查看当前任务'),
        overviewText.slice(0, 160));
      await shot(page, 'local-overview-480.png');

      for (const [tab, expect] of [
        ['tasks', ['统一任务中心', '当前会话', '本地任务', 'R1 · 核心基础']],
        ['collaboration', ['技术顾问', '当前会话 · 单一顾问机制', '顾问模型', '参与方式']],
        ['quality', ['质量与证据', '当前候选', '单元测试', '正式接收', 'NOT_QUALIFIED', '证据警告']],
        ['insights', ['运行与效率', '主模型输入', '24.8K', '3.2K', '工具调用', '18']],
      ]) {
        await page.click(`[data-tab="${tab}"]`);
        await page.waitForTimeout(30);
        const text = await page.locator(`[data-panel="${tab}"]`).innerText();
        check(`local ${tab} content renders`, expect.every((s) => text.includes(s)), text.slice(0, 180));
        const g = await geometry(page);
        check(`local ${tab} no overflow`, g.overflow.length === 0, g.overflow);
        await shot(page, `local-${tab}-480.png`);
      }
      // Source switching + connector opt-out: issues/ops hidden.
      await page.click('[data-tab="tasks"]');
      const sources = await page.locator('[data-source]').allInnerTexts();
      check('tasks: disabled connectors hidden', sources.length === 2 && sources.every((s) => !s.includes('Issues') && !s.includes('OPS')), sources);
      await page.click('[data-source="local"]');
      const localList = await page.locator('[data-panel="tasks"]').innerText();
      check('tasks: local source lists local tasks not mixed', localList.includes('R2 · 执行宿主') && !localList.includes('当前会话已绑定'), localList.slice(0, 160));

      // Settings entry + six sections.
      await page.click('.ds-settings-btn');
      await page.waitForTimeout(30);
      const settingsText = await page.locator('[data-panel="settings"]').innerText();
      for (const section of ['设置', '通用', '宿主与角色', '模型与顾问', '连接器', '权限与隐私', '版本与诊断', '配置说明']) {
        check(`settings section: ${section}`, settingsText.includes(section), null);
      }
      await shot(page, 'local-settings-480.png');

      // Language switch to English via real host message.
      await page.click('[data-settings-section="general"] [data-action="toggle-settings-section"]');
      await page.selectOption('[data-focus-key="settings-language"]', 'en');
      await page.waitForFunction(() => document.querySelector('.ds-wb')?.getAttribute('data-locale') === 'en');
      await page.waitForTimeout(50);
      const enText = await page.locator('.ds-wb').innerText();
      const sentLocale = await page.evaluate(() => window.__sent.some((m) => m.type === 'set-locale' && m.locale === 'en'));
      check('i18n: English tab labels and content', enText.includes('Overview') && enText.includes('Tasks') && enText.includes('Settings') && enText.includes('General'), enText.slice(0, 160));
      check('i18n: set-locale message sent', sentLocale, null);
      await page.click('[data-tab="overview"]');
      await page.waitForTimeout(30);
      await shot(page, 'local-overview-en-480.png');
      const stageGeometry = () => page.evaluate(() => {
        const root = document.querySelector('.ds-wb').getBoundingClientRect();
        const items = [...document.querySelectorAll('.ds-stage')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent, x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, scrollW: el.scrollWidth, clientW: el.clientWidth };
        });
        const overlaps = [];
        for (let i = 0; i < items.length; i += 1) {
          for (let j = i + 1; j < items.length; j += 1) {
            const a = items[i]; const b = items[j];
            const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
            const xOverlap = Math.min(a.right, b.right) - Math.max(a.x, b.x);
            if (yOverlap > 0.5 && xOverlap > 0.5) overlaps.push([a.text, b.text]);
          }
        }
        const clipped = items.filter((s) => s.scrollW > s.clientW + 1 || s.right > root.right + 1 || s.x < root.x - 1).map((s) => s.text);
        const offscreen = [...document.querySelectorAll('.ds-wb *')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.right > root.right + 1.5 || r.left < root.left - 1.5);
        }).length;
        const tabItems = [...document.querySelectorAll('.ds-tab')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent, x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, scrollW: el.scrollWidth, clientW: el.clientWidth };
        });
        const tabOverlaps = [];
        for (let i = 0; i < tabItems.length; i += 1) {
          for (let j = i + 1; j < tabItems.length; j += 1) {
            const a = tabItems[i]; const b = tabItems[j];
            if (Math.min(a.right, b.right) - Math.max(a.x, b.x) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 0.5) tabOverlaps.push([a.text, b.text]);
          }
        }
        const tabClipped = tabItems.filter((t) => t.scrollW > t.clientW + 1).map((t) => t.text);
        return { items, overlaps, clipped, offscreen, tabItems: tabItems.map((t) => ({ text: t.text, w: Math.round(t.w), scrollW: t.scrollW, clientW: t.clientW })), tabOverlaps, tabClipped, rootWidth: Math.round(root.width) };
      });
      const en480Stages = await stageGeometry();
      check('EN 480: stage badges and tabs do not overlap or clip', en480Stages.items.length === 5 && en480Stages.overlaps.length === 0 && en480Stages.clipped.length === 0 && en480Stages.offscreen === 0 && en480Stages.tabOverlaps.length === 0 && en480Stages.tabClipped.length === 0, { overlaps: en480Stages.overlaps, clipped: en480Stages.clipped, offscreen: en480Stages.offscreen, tabOverlaps: en480Stages.tabOverlaps, tabClipped: en480Stages.tabClipped, widths: en480Stages.items.map((s) => [s.text, Math.round(s.w), s.scrollW, s.clientW]) });
      await page.evaluate(() => { const p = document.getElementById('panel'); p.style.width = '320px'; p.style.height = '650px'; });
      await page.waitForTimeout(80);
      const en320Stages = await stageGeometry();
      check('EN 320: stage badges and tabs do not overlap or clip', en320Stages.items.length === 5 && en320Stages.overlaps.length === 0 && en320Stages.clipped.length === 0 && en320Stages.offscreen === 0 && en320Stages.tabOverlaps.length === 0 && en320Stages.tabClipped.length === 0, { overlaps: en320Stages.overlaps, clipped: en320Stages.clipped, offscreen: en320Stages.offscreen, tabOverlaps: en320Stages.tabOverlaps, tabClipped: en320Stages.tabClipped, tabs: en320Stages.tabItems, rootWidth: en320Stages.rootWidth });
      await shot(page, 'local-overview-en-320.png');
      await page.evaluate(() => { const p = document.getElementById('panel'); p.style.width = '480px'; p.style.height = '650px'; });
      await page.waitForTimeout(60);
      // switch back to zh for subsequent steps
      await page.click('.ds-settings-btn');
      if ((await page.locator('[data-focus-key="settings-language"]').count()) === 0) {
        await page.click('[data-settings-section="general"] [data-action="toggle-settings-section"]');
      }
      await page.selectOption('[data-focus-key="settings-language"]', 'zh');
      await page.waitForFunction(() => document.querySelector('.ds-wb')?.getAttribute('data-locale') === 'zh');

      // Keyboard navigation among tabs.
      await page.click('[data-tab="overview"]');
      await page.focus('[data-tab="overview"]');
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(30);
      const selectedTab = await page.evaluate(() => document.querySelector('.ds-tab[aria-selected="true"]')?.getAttribute('data-tab'));
      const focusedTab = await page.evaluate(() => document.activeElement?.getAttribute('data-tab'));
      check('keyboard: ArrowRight moves tab selection and focus', selectedTab === 'tasks' && focusedTab === 'tasks', { selectedTab, focusedTab });

      // Focus + draft survive stream update (local advisor input).
      await page.click('[data-tab="collaboration"]');
      await page.click('[data-action="toggle-advisor-history"]');
      await page.waitForSelector('[data-focus-key="advisor-question"]');
      await page.click('[data-focus-key="advisor-question"]');
      await page.keyboard.type('保持焦点与草稿');
      await page.evaluate(() => window.__wb.streamUpdate());
      await page.waitForTimeout(30);
      const focusState = await page.evaluate(() => ({
        key: document.activeElement?.getAttribute('data-focus-key') || null,
        value: document.querySelector('[data-focus-key="advisor-question"]')?.value || null,
      }));
      check('stream update preserves focus and input draft', focusState.key === 'advisor-question' && focusState.value === '保持焦点与草稿', focusState);
      interactions.push({ name: 'local focus preservation', ...focusState });

      // Mode switch to remote (identity/role visible and not mutated).
      await page.click('[data-mode-view="remote"]');
      await page.waitForFunction(() => document.querySelector('.ds-wb')?.getAttribute('data-view-mode') === 'remote');
      await page.waitForTimeout(40);
      const remoteSub = await page.locator('.ds-brand-sub').innerText();
      check('mode switch: remote subtitle shows OPS connected + Controller', remoteSub.includes('OPS') && remoteSub.includes('已连接') && remoteSub.includes('Controller'), remoteSub);
      check('mode switch: set-view-mode sent', await page.evaluate(() => window.__sent.some((m) => m.type === 'set-view-mode' && m.viewMode === 'remote')), null);
      await context.close();
    }

    // ---------------- Remote workbench all tabs + settings at 480px
    {
      const { page, context } = await openPage({ scenario: 'full', width: 480, height: 650, colorScheme: 'light' });
      await page.click('[data-mode-view="remote"]');
      await page.waitForFunction(() => document.querySelector('.ds-wb')?.getAttribute('data-view-mode') === 'remote');
      await page.waitForTimeout(40);
      const overview = await page.locator('[data-panel="overview"]').innerText();
      check('remote overview counts/projects/attention', overview.includes('远程研发总览') && overview.includes('待介入') && overview.includes('示例项目 B') && overview.includes('待处理'), overview.slice(0, 160));
      await shot(page, 'remote-overview-480.png');
      for (const [tab, expect] of [
        ['tasks', ['跨项目任务', '权威来源', '全部', '新建任务提案', 'T-02 · 媒资接口']],
        ['collaboration', ['待介入任务', '任务阻塞', 'Worker / 宿主', '实际授权', '补充指令', '预览并确认指令', '请求停止任务', '回执：已提交 ≠ 已送达 ≠ 已生效']],
        ['quality', ['远程任务证据', '候选 SHA / Tree', '独立 Reviewer', '产品 CI', '正式接收', 'NOT_QUALIFIED', '打开权威证据链接']],
        ['insights', ['节点与运行洞察', 'Worker A', '在线', 'Worker C', '未知', '本轮费用', '事件延迟', '状态来源']],
      ]) {
        await page.click(`[data-tab="${tab}"]`);
        await page.waitForTimeout(30);
        const text = await page.locator(`[data-panel="${tab}"]`).innerText();
        check(`remote ${tab} content renders`, expect.every((s) => text.includes(s)), text.slice(0, 200));
        const g = await geometry(page);
        check(`remote ${tab} no overflow`, g.overflow.length === 0, g.overflow);
        await shot(page, `remote-${tab}-480.png`);
      }
      await page.click('.ds-settings-btn');
      await page.waitForTimeout(30);
      const rSettings = await page.locator('[data-panel="settings"]').innerText();
      check('remote settings shows connection/role/capabilities/security boundary',
        ['远程连接', 'Control Provider', 'Controller', '授权能力', '写入凭据', '不在客户端保存', '测试连接', '保存设置', '安全边界'].every((s) => rSettings.includes(s)), rSettings.slice(0, 200));
      const providerSelectState = await page.evaluate(() => {
        const sel = document.querySelector('[data-focus-key="control-provider"]');
        if (!sel) return null;
        return { value: sel.value, disabled: sel.disabled, label: sel.options[sel.selectedIndex]?.textContent || '' };
      });
      check('remote external provider shown as selected and locked (not none)', providerSelectState?.value === 'external' && providerSelectState?.disabled === true && providerSelectState?.label.includes('OPS · ops-lab'), providerSelectState);
      await page.evaluate(() => { const b = [...document.querySelectorAll('[data-panel="settings"] button')].find((x) => x.textContent === '保存设置'); b?.click(); });
      await page.waitForTimeout(40);
      const sentAfterSave = await page.evaluate(() => window.__sent.map((m) => m.type));
      check('remote external provider save does not send controller-set-provider', !sentAfterSave.includes('controller-set-provider'), sentAfterSave);
      await shot(page, 'remote-settings-480.png');

      // Interaction: task select -> collaboration -> instruction preview -> confirm message.
      await page.click('[data-tab="tasks"]');
      await page.click('[data-task-id="T-02"]');
      await page.waitForTimeout(40);
      check('task card selects task and opens collaboration', await page.evaluate(() => document.querySelector('[data-panel="collaboration"]') !== null), null);
      await page.click('[data-focus-key="supplement-instruction"]');
      await page.keyboard.type('先复现缺陷，只修改已授权接口。');
      await page.evaluate(() => window.__wb.streamUpdate());
      await page.waitForTimeout(30);
      const remoteFocus = await page.evaluate(() => ({
        key: document.activeElement?.getAttribute('data-focus-key') || null,
        value: document.querySelector('[data-focus-key="supplement-instruction"]')?.value || null,
      }));
      check('remote stream update preserves instruction focus/draft', remoteFocus.key === 'supplement-instruction' && remoteFocus.value === '先复现缺陷，只修改已授权接口。', remoteFocus);
      await page.click('[data-action="preview-message"]');
      await page.waitForSelector('[data-modal="confirm"]');
      const previewText = await page.locator('[data-modal="confirm"]').innerText();
      check('message preview shows target/attempt/candidate/scope and not-sent receipt',
        previewText.includes('T-02 / Attempt 2') && previewText.includes(SHA) && previewText.includes('补充指令') && previewText.includes('请求回执：尚未发送'), previewText.slice(0, 200));
      await page.click('[data-action="confirm-submit"]');
      await page.waitForFunction(() => window.__sent.some((m) => m.type === 'controller-command' && m.kind === 'message'));
      await page.waitForSelector('[data-modal="confirm"] [data-receipt-state]');
      const sentMessage = await page.evaluate(() => window.__sent.find((m) => m.type === 'controller-command' && m.kind === 'message'));
      check('message command carries target/attempt/instruction', sentMessage.target.taskId === 'T-02' && sentMessage.target.attempt === 2 && sentMessage.payload.instruction.includes('先复现缺陷'), sentMessage);
      await page.click('[data-action="modal-cancel"]');

      // Interaction: proposal modal S01.
      await page.click('[data-tab="tasks"]');
      await page.click('[data-action="open-proposal"]');
      await page.waitForSelector('[data-modal="proposal"]');
      const proposalText = await page.locator('[data-modal="proposal"]').innerText();
      check('proposal modal S01 copy', ['新建任务提案', '先明确范围', '目标项目', '任务目标', '范围与验收', '提案不代表已派发或已获 Writer 权限', '提交提案至控制平面'].every((s) => proposalText.includes(s)), proposalText.slice(0, 200));
      await page.fill('[data-focus-key="proposal-goal"]', '修复媒资接口异常');
      await page.fill('[data-focus-key="proposal-scope"]', '仅限授权模块；复现 → 修复 → 测试。提供候选 SHA/tree 及独立评审。');
      await shot(page, 's01-proposal-480.png');
      await page.click('[data-action="proposal-submit"]');
      await page.waitForFunction(() => window.__sent.some((m) => m.type === 'controller-command' && m.kind === 'propose'));
      await page.waitForSelector('[data-modal="proposal"] [data-receipt-state]');
      const sentProposal = await page.evaluate(() => window.__sent.find((m) => m.type === 'controller-command' && m.kind === 'propose'));
      check('proposal submit sends structured command', sentProposal.payload.goal === '修复媒资接口异常' && sentProposal.payload.scope.includes('仅限授权模块') && sentProposal.commandId.startsWith('proposal-'), sentProposal);
      check('proposal submit button disabled after send', await page.locator('[data-action="proposal-submit"]').isDisabled(), null);
      await page.click('[data-action="modal-cancel"]');

      // Interaction: stop confirmation S02.
      await page.click('[data-tab="collaboration"]');
      await page.waitForTimeout(30);
      await page.click('[data-action="stop-task"]');
      await page.waitForSelector('[data-modal="confirm"]');
      const confirmText = await page.locator('[data-modal="confirm"]').innerText();
      check('stop confirmation S02 warning and targets',
        confirmText.includes('确认停止请求') && confirmText.includes('T-02 / Attempt 2') && confirmText.includes('停止当前任务')
        && confirmText.includes('停止请求不是已停止') && confirmText.includes('确认提交停止请求') && confirmText.includes('请求回执：尚未发送'), confirmText.slice(0, 240));
      await shot(page, 's02-stop-confirm-480.png');
      await page.click('[data-action="confirm-submit"]');
      await page.waitForFunction(() => window.__sent.some((m) => m.type === 'controller-command' && m.kind === 'stop'));
      await page.waitForSelector('[data-modal="confirm"] [data-receipt-state]');
      const sentStop = await page.evaluate(() => window.__sent.find((m) => m.type === 'controller-command' && m.kind === 'stop'));
      check('stop command carries explicit confirmation', sentStop.confirmed === true && sentStop.target.taskId === 'T-02' && sentStop.target.attempt === 2, sentStop);
      await page.click('[data-action="modal-cancel"]');
      await context.close();
    }

    // ---------------- S03 unknown receipt + reconcile
    {
      const { page, context } = await openPage({ scenario: 'unknown', width: 480, height: 650 });
      await page.click('[data-tab="collaboration"]');
      await page.waitForTimeout(40);
      const text = await page.locator('[data-panel="collaboration"]').innerText();
      check('S03 unknown receipt shows UNKNOWN, timeout warning, reconcile and disabled resubmit',
        text.includes('cmd-example-01') && text.includes('UNKNOWN') && text.includes('响应超时') && text.includes('不能判断操作是否已生效')
        && text.includes('重新对账') && text.includes('再次提交（禁用）'), text.slice(0, 240));
      check('S03 resubmit disabled', await page.locator('[data-action="resubmit-disabled"]').first().isDisabled(), null);
      await shot(page, 's03-unknown-receipt-480.png');
      await page.click('[data-action="reconcile"]');
      await page.waitForFunction(() => window.__sent.some((m) => m.type === 'controller-reconcile'));
      await page.waitForFunction(() => !document.querySelector('[data-unknown-receipt-card]'));
      const reconciled = await page.evaluate(() => window.__sent.find((m) => m.type === 'controller-reconcile'));
      check('S03 reconcile uses same commandId', reconciled.commandId === 'cmd-example-01', reconciled);
      const afterText = await page.locator('[data-panel="collaboration"]').innerText();
      check('S03 reconciled receipt becomes effected (not re-sent)', afterText.includes('已生效') && !afterText.includes('响应超时'), afterText.slice(0, 200));
      await context.close();
    }

    // ---------------- S04 stale/disconnected
    {
      const { page, context } = await openPage({ scenario: 'stale', width: 480, height: 650 });
      const text = await page.locator('[data-panel="overview"]').innerText();
      check('S04 stale banner and frozen status',
        text.includes('连接已断开') && text.includes('STALE · 数据已过期') && text.includes('当前任务') && text.includes('UNKNOWN')
        && text.includes('远端 Writer') && text.includes('历史信息 · 非当前证据') && text.includes('重新连接') && text.includes('控制操作不可用'),
        text.slice(0, 240));
      const sub = await page.locator('.ds-brand-sub').innerText();
      check('S04 subtitle shows OPS disconnected', sub.includes('未连接'), sub);
      const countsText = await page.locator('[data-panel="overview"]').innerText();
      check('S04 cached counts not shown as live', !countsText.includes('8') || countsText.includes('—'), countsText.slice(0, 120));
      await shot(page, 's04-stale-480.png');
      await page.click('[data-tab="collaboration"]');
      await page.waitForTimeout(30);
      const collabText = await page.locator('[data-panel="collaboration"]').innerText();
      check('S04 collaboration disables control actions', collabText.includes('STALE') && (await page.locator('[data-action="stop-task"]').count()) === 0, collabText.slice(0, 180));
      await context.close();
    }

    // ---------------- S05 advisor waiting
    {
      const { page, context } = await openPage({ scenario: 'waiting', width: 480, height: 650 });
      await page.click('[data-tab="collaboration"]');
      await page.waitForSelector('[data-advisor-waiting="true"]');
      const text = await page.locator('[data-panel="collaboration"]').innerText();
      check('S05 advisor waiting state',
        text.includes('Advisor · 定期审阅') && text.includes('主模型等待') && text.includes('宿主原生 / 单一 owner')
        && text.includes('2 / 12') && text.includes('00:08') && text.includes('取消本次审阅'), text.slice(0, 240));
      await shot(page, 's05-advisor-waiting-480.png');
      await page.click('[data-action="advisor-cancel"]');
      await page.waitForFunction(() => window.__sent.some((m) => m.type === 'advisor-cancel'));
      await page.waitForFunction(() => !document.querySelector('[data-advisor-waiting="true"]'));
      check('S05 cancel sends advisor-cancel and clears waiting', true, null);
      await context.close();
    }

    // ---------------- S06 evidence mismatch in dark theme
    {
      const { page, context } = await openPage({ scenario: 'mismatch', width: 480, height: 650, colorScheme: 'dark' });
      await page.click('[data-tab="quality"]');
      await page.waitForSelector('[data-evidence-mismatch="true"]');
      const g = await geometry(page);
      check('dark: panel surface/text palette', g.bg === 'rgb(26, 36, 48)' && g.fg === 'rgb(232, 237, 244)', { bg: g.bg, fg: g.fg });
      const text = await page.locator('[data-panel="quality"]').innerText();
      check('S06 evidence mismatch',
        text.includes('证据不匹配') && text.includes('STALE · 数据已过期') && text.includes(TREE_A) && text.includes(TREE_B)
        && text.includes('PASS') && text.includes('UNKNOWN') && text.includes('禁止把历史 PASS 投影成当前 PASS'), text.slice(0, 260));
      check('S06 formal acceptance disabled', await page.locator('[data-formal-unavailable="true"]').isDisabled(), null);
      await shot(page, 's06-evidence-mismatch-dark-480.png');
      await page.click('[data-action="view-evidence-source"]');
      const sourceText = await page.locator('[data-evidence-mismatch="true"]').innerText();
      check('S06 evidence source details open', sourceText.includes('binding') && sourceText.includes('stale-tree'), sourceText.slice(-200));
      await context.close();
    }

    // ---------------- Dark remote overview screenshot
    {
      const { page, context } = await openPage({ scenario: 'full', width: 480, height: 650, colorScheme: 'dark' });
      await page.click('[data-mode-view="remote"]');
      await page.waitForFunction(() => document.querySelector('.ds-wb')?.getAttribute('data-view-mode') === 'remote');
      await page.waitForTimeout(40);
      const g = await geometry(page);
      check('dark remote: palette and no overflow', g.bg === 'rgb(26, 36, 48)' && g.overflow.length === 0, { bg: g.bg, overflow: g.overflow });
      await shot(page, 'remote-overview-dark-480.png');
      await context.close();
    }

    // ---------------- 320px minimum right panel
    {
      const { page, context } = await openPage({ scenario: 'full', width: 320, height: 650, colorScheme: 'light' });
      const g = await geometry(page);
      check('320: no horizontal overflow', g.overflow.length === 0 && g.rootScrollWidth <= g.rootClientWidth + 1, g.overflow);
      check('320: mode switch ~292x34', Math.abs(g.modeWidth - 292) <= 1.5 && Math.abs(g.modeHeight - 34) <= 1, { w: g.modeWidth, h: g.modeHeight });
      check('320: five tabs remain visible', g.tabCount === 5 && g.tabs.every((t) => t.width > 30), g.tabs);
      await shot(page, 'local-overview-320.png');
      for (const tab of ['tasks', 'quality', 'insights']) {
        await page.click(`[data-tab="${tab}"]`);
        await page.waitForTimeout(25);
        const gt = await geometry(page);
        check(`320: ${tab} no overflow`, gt.overflow.length === 0, gt.overflow);
      }
      await shot(page, 'local-insights-320.png');
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  assertions.push({
    name: 'candidate.bound-to-head-tree',
    pass: /^[0-9a-f]{40}$/.test(CANDIDATE_SHA || '') && /^[0-9a-f]{40}$/.test(CANDIDATE_TREE || '') && WORKTREE_CLEAN === true,
    observed: { sha: CANDIDATE_SHA, tree: CANDIDATE_TREE, workingTreeClean: WORKTREE_CLEAN },
  });
  const failed = assertions.filter((a) => !a.pass);
  const report = {
    schema: 1,
    stage: 'R3',
    generatedAt: new Date().toISOString(),
    candidate: { sha: CANDIDATE_SHA, tree: CANDIDATE_TREE, workingTreeClean: WORKTREE_CLEAN },
    runtime: { node: process.version, chrome: CHROME, playwright: PLAYWRIGHT_CANDIDATES[0] || null, module: 'lib/workbench-view.mjs + extensions/deepstack-pi/web/workbench.js' },
    summary: { assertions: assertions.length, passed: assertions.length - failed.length, failed: failed.length, screenshots: screenshots.length, consoleErrors: consoleErrors.length, pageErrors: pageErrors.length },
    ok: failed.length === 0 && consoleErrors.length === 0 && pageErrors.length === 0,
    assertions,
    failed,
    consoleErrors,
    pageErrors,
    interactions,
    screenshots,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'r3-ui-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, summary: report.summary, failed }, null, 2));
  if (!report.ok) process.exit(1);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
