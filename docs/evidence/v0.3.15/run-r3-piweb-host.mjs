#!/usr/bin/env node
/**
 * v0.3.15 R3 real Pi-Web host evidence (Workbench V2 inside a real isolated Pi-Web server).
 *
 * Evidence level:
 *   - Real /opt/homebrew/bin/pi-web process with an isolated HOME and PI_CODING_AGENT_DIR.
 *   - Real DeepStack unified CLI install into that isolated agent dir; the workbench.js loaded by
 *     Pi-Web is the installed extension asset (not a harness copy).
 *   - Real Chrome via Playwright drives the actual Pi-Web UI (project picker -> /deepstack -> panel).
 *   - The isolated Pi profile points at the local OpenAI-compatible gateway (127.0.0.1:3425) with
 *     placeholder key "local"; no external credential is used or recorded.
 *   - External controller transport is NOT injected here; only the honest "none" state and the
 *     opt-in local repository provider are exercised in the real host. Timeout/unknown/reconcile/
 *     approval/fencing are covered by deterministic tests and the component harness.
 *
 * Usage: node docs/evidence/v0.3.15/run-r3-piweb-host.mjs [--out <json>] [--keep]
 * Env: PIWEB_BIN, CHROME_PATH, PLAYWRIGHT_MODULE, R3_HOST_PORT, R3_MODEL_BASE_URL
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const CLI = path.join(ROOT, 'scripts', 'deepstack.mjs');
const PIWEB_BIN = process.env.PIWEB_BIN || ['/opt/homebrew/bin/pi-web', '/usr/local/bin/pi-web'].find((p) => fs.existsSync(p)) || 'pi-web';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MODEL_BASE_URL = process.env.R3_MODEL_BASE_URL || 'http://127.0.0.1:3425/v1';
const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const outIdx = args.indexOf('--out');
const OUT = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : path.join(ROOT, 'docs/evidence/v0.3.15/r3-piweb-host.json');
const SHOT_DIR = path.join(ROOT, 'docs/evidence/v0.3.15/r3-ui/real-host');

function findPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    '/Users/pwl/.npm/_npx/9833c18b2d85bc59/node_modules/playwright/index.mjs',
  ].filter(Boolean);
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  try {
    for (const entry of fs.readdirSync(npxRoot)) {
      candidates.push(path.join(npxRoot, entry, 'node_modules', 'playwright', 'index.mjs'));
    }
  } catch { /* absent */ }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function git(cwd, argv, env) {
  const res = spawnSync('git', argv, { cwd, encoding: 'utf8', shell: false, timeout: 30_000, env: env || process.env });
  return { status: res.status, out: String(res.stdout || '').trim(), err: String(res.stderr || '').trim() };
}

function sha256File(file) {
  return spawnSync('shasum', ['-a', '256', file], { encoding: 'utf8', shell: false }).stdout.split(/\s+/)[0];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function parseJsonOutput(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  if (start >= 0) {
    try { return JSON.parse(s.slice(start)); } catch { /* ignore */ }
  }
  return null;
}

const checks = [];
function check(name, pass, observed) {
  checks.push({ name, pass: Boolean(pass), observed });
  return Boolean(pass);
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const report = {
    schema: 1,
    stage: 'R3',
    kind: 'real-piweb-host',
    observedAt: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.version },
    candidateSha: null,
    candidateTree: null,
    workingTreeClean: null,
    piWebVersion: null,
    hostApp: 'Pi-Web',
    modelIdentity: 'magpie/group/gm',
    modelEndpoint: MODEL_BASE_URL,
    externalProviderInjected: false,
    blockedReasons: [],
    checks,
    screenshots: [],
    result: 'BLOCKED',
    ok: false,
    residual: 'Real host runs only the honest none/local controller provider; external OPS transport is exercised by deterministic tests and the component harness, not injected into the real host.',
  };

  const head = git(ROOT, ['rev-parse', 'HEAD']);
  const tree = git(ROOT, ['rev-parse', 'HEAD^{tree}']);
  const status = git(ROOT, ['status', '--porcelain']);
  report.candidateSha = head.out || null;
  report.candidateTree = tree.out || null;
  report.workingTreeClean = status.status === 0 && status.out === '';

  const pwPath = findPlaywright();
  // orient: collect blockers before spawning anything
  const blockers = [];
  if (!fs.existsSync(PIWEB_BIN) && spawnSync('which', [PIWEB_BIN], { encoding: 'utf8' }).status !== 0) blockers.push('pi-web-binary-not-found');
  if (!fs.existsSync(CHROME)) blockers.push('chrome-binary-not-found');
  if (!pwPath) blockers.push('playwright-module-not-found');
  if (blockers.length) {
    report.blockedReasons = blockers;
    return report;
  }

  const versionRes = spawnSync(PIWEB_BIN, ['--version'], { encoding: 'utf8', shell: false, timeout: 15_000 });
  report.piWebVersion = String(versionRes.stdout || versionRes.stderr || '').trim().split(/\n/).pop() || null;

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r3-piweb-host-'));
  report.isolatedBase = base;
  const home = path.join(base, 'home');
  const agent = path.join(base, 'agent');
  const repo = path.join(base, 'repo');
  for (const d of [home, agent, repo]) fs.mkdirSync(d, { recursive: true });

  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  git(repo, ['init', '-q'], gitEnv);
  git(repo, ['config', 'user.email', 'r3-evidence@example.invalid'], gitEnv);
  git(repo, ['config', 'user.name', 'R3 Evidence'], gitEnv);
  fs.writeFileSync(path.join(repo, 'README.md'), '# r3 real pi-web host evidence\n', 'utf8');
  git(repo, ['add', '.'], gitEnv);
  git(repo, ['commit', '-q', '-m', 'init'], gitEnv);
  const seedHead = git(repo, ['rev-parse', 'HEAD'], gitEnv).out;
  const seedTree = git(repo, ['rev-parse', 'HEAD^{tree}'], gitEnv).out;
  const ds = path.join(repo, '.git', 'deepstack');
  const taskDir = path.join(ds, 'envelopes', 'DS-R1');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ schema: 1, taskId: 'DS-R1', title: 'R3 · Controller SDK 与 Workbench V2', package: { id: 'pkg-r3' } }, null, 2));
  fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ attempt: 1, class: 'dispatched', baselineHeadSha: seedHead }));
  fs.writeFileSync(path.join(taskDir, '1.claimed.json'), JSON.stringify({ attempt: 1, class: 'claimed' }));
  fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ attempt: 1, class: 'terminal', candidateHeadSha: seedHead, candidateTreeSha: seedTree }));
  fs.writeFileSync(path.join(ds, 'bridge-session.json'), JSON.stringify({ schema: 1, status: 'CONNECTED', taskId: 'DS-R1', sessionRef: 'sess-host-r3', attempt: 1, cursor: 2 }));
  fs.writeFileSync(path.join(ds, 'ci-evidence.json'), JSON.stringify({ taskId: 'DS-R1', attempt: 1, candidateSha: seedHead, candidateTree: seedTree, commitSha: seedHead, status: 'PASS', runId: 42, workflow: 'validate' }));
  fs.writeFileSync(path.join(ds, 'review-evidence.json'), JSON.stringify({
    taskId: 'DS-R1', attempt: 1, reviewerClientId: 'reviewer-01', reviewerHostId: 'minimax-code', reviewerSessionId: 'sess-review',
    candidateSha: seedHead, candidateTree: seedTree, status: 'PASS', independence: 'separate-session',
    identityTrust: 'caller-declared', evidenceAuthority: 'experimental-isolated-lab', evidenceRefs: ['local://evidence'],
    recordedAt: '2026-12-16T00:00:00.000Z', formalAcceptanceGranted: false,
  }));
  fs.writeFileSync(path.join(ds, 'workbench-prefs.json'), JSON.stringify({ schema: 1, locale: 'zh', viewMode: 'local', controlProvider: 'none', advisorMode: 'manual', searchRewriteEnabled: false }, null, 2));
  fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
    providers: { magpie: { api: 'openai-completions', apiKey: 'local', baseUrl: MODEL_BASE_URL, models: [{ id: 'group/gm', name: 'GMD', contextWindow: 258624, maxTokens: 8192, input: ['text'], reasoning: true }] } },
  }, null, 2));
  fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'magpie', defaultModel: 'group/gm', enabledModels: ['magpie/**'], packages: [], compaction: { enabled: false } }, null, 2));

  let gatewayReachable = false;
  try {
    const res = await fetch(MODEL_BASE_URL.replace(/\/v1$/, '') + '/v1/models');
    gatewayReachable = res.ok;
  } catch { gatewayReachable = false; }
  report.modelGatewayReachable = gatewayReachable;

  const install = spawnSync(process.execPath, [CLI, 'install', '--host', 'pi-web', '--agent-dir', agent, '--source-root', ROOT, '--apply', '--compact'], {
    cwd: ROOT, encoding: 'utf8', shell: false, timeout: 60_000, env: { ...process.env, HOME: home },
  });
  const installOut = parseJsonOutput(install.stdout);
  const targetDir = path.join(agent, 'extensions', 'deepstack-pi');
  const stagedWeb = path.join(targetDir, 'web', 'workbench.js');
  const sourceWeb = path.join(ROOT, 'extensions', 'deepstack-pi', 'web', 'workbench.js');
  check('install.ok', install.status === 0 && installOut?.ok === true, { exit: install.status, ok: installOut?.ok ?? null, action: installOut?.action ?? null });
  check('install.web_assets_staged', fs.existsSync(stagedWeb) && sha256File(stagedWeb) === sha256File(sourceWeb), { stagedWeb: fs.existsSync(stagedWeb), sha256: fs.existsSync(stagedWeb) ? sha256File(stagedWeb) : null });

  const port = Number(process.env.R3_HOST_PORT) || await freePort();
  const server = spawn(PIWEB_BIN, ['--hostname', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd: repo,
    env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agent, PI_WEB_ALLOW_NO_AUTH: '1', PI_WEB_SKIP_VERSION_CHECK: '1', PI_WEB_IDLE_TIMEOUT_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'], shell: false,
  });
  let serverLogs = '';
  server.stdout.on('data', (d) => { if (serverLogs.length < 20_000) serverLogs += d.toString('utf8'); });
  server.stderr.on('data', (d) => { if (serverLogs.length < 20_000) serverLogs += d.toString('utf8'); });
  let browser = null;
  try {
    let serverReady = false;
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/api/sessions');
        if (res.ok) { serverReady = true; break; }
      } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('piweb.server_ready', serverReady, { port, apiSessionsOk: serverReady });
    if (!serverReady) {
      report.blockedReasons.push('piweb-server-not-ready');
      report.serverLogTail = serverLogs.slice(-1500);
      return report;
    }

    const pw = await import(pathToFileURL(pwPath).href);
    browser = await pw.chromium.launch({ headless: true, executablePath: CHROME });
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    const consoleErrors = [];
    const pageErrors = [];
    const webPluginResponses = [];
    let clientErrors = 0;
    page.on('console', (m) => { if (m.type() === 'error') { clientErrors += 1; consoleErrors.push(m.text().slice(0, 300)); } });
    page.on('pageerror', (e) => { pageErrors.push(String(e.message || e).slice(0, 300)); });
    page.on('response', (res) => {
      if (res.url().includes('/api/web-plugins')) webPluginResponses.push({ status: res.status(), url: res.url().replace('http://127.0.0.1:' + port, '') });
    });

    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'networkidle', timeout: 30_000 });
    await page.getByRole('button', { name: '选择项目…' }).click();
    await page.getByText('自定义路径…').click();
    await page.locator('input[placeholder*="/path/to/project"]').fill(repo);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: '选择此文件夹' }).click();
    await page.waitForTimeout(800);
    const ta = page.locator('textarea').first();
    await ta.click();
    await ta.fill('/deepstack');
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await page.waitForSelector('iframe[data-web-card]', { timeout: 20_000 });
    await page.waitForTimeout(500);
    await waitPanelSettled();

    async function getFrame() {
      for (let i = 0; i < 80; i++) {
        const handle = await page.$('iframe[data-web-card]');
        const frame = handle ? await handle.contentFrame() : null;
        if (frame) {
          try {
            if (await frame.locator('.ds-wb').count()) return frame;
          } catch { /* reloading */ }
        }
        await page.waitForTimeout(200);
      }
      throw new Error('workbench-frame-not-ready');
    }
    async function frameCenter() {
      const box = await page.locator('iframe[data-web-card]').first().boundingBox();
      return box ? { width: Math.round(box.width), height: Math.round(box.height), x: Math.round(box.x), y: Math.round(box.y) } : null;
    }
    async function measureLayout() {
      const frame = await getFrame();
      return frame.evaluate(() => {
        const root = document.querySelector('.ds-wb');
        const r = root.getBoundingClientRect();
        const de = document.documentElement;
        return {
          innerW: window.innerWidth, innerH: window.innerHeight,
          docScrollW: de.scrollWidth, docScrollH: de.scrollHeight,
          rootW: Math.round(r.width), rootH: Math.round(r.height),
          rootTop: Math.round(r.top), rootBottom: Math.round(r.bottom),
          fitsViewport: r.bottom <= window.innerHeight + 1 && de.scrollWidth <= window.innerWidth + 1,
          progressOrCanvas: document.querySelectorAll('progress,[role="progressbar"],canvas').length,
        };
      });
    }
    async function screenshot(name, { iframeOnly = true } = {}) {
      const file = path.join(SHOT_DIR, name);
      await page.evaluate(() => window.scrollTo(0, 0));
      const meta = await page.evaluate(() => {
        const rect = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }; };
        return { panel: rect(document.querySelector('.right-panel-container')), iframe: rect(document.querySelector('iframe[data-web-card]')) };
      });
      if (iframeOnly) await page.locator('iframe[data-web-card]').first().screenshot({ path: file });
      else await page.screenshot({ path: file });
      const rel = path.relative(ROOT, file);
      report.screenshots.push(rel);
      report.screenshotMetrics = report.screenshotMetrics || [];
      report.screenshotMetrics.push({ file: rel, ...meta });
    }
    async function panelWidth() {
      return page.evaluate(() => Math.round(document.querySelector('.right-panel-container').getBoundingClientRect().width));
    }
    async function waitPanelSettled() {
      let last = -1;
      let stable = 0;
      for (let i = 0; i < 80; i += 1) {
        const w = await panelWidth();
        if (w === last) stable += 1;
        else { last = w; stable = 0; }
        if (stable >= 3) return last;
        await page.waitForTimeout(120);
      }
      return panelWidth();
    }
    async function resizePanelBy(key, target) {
      await page.locator('.right-panel-resize-handle').focus();
      for (let i = 0; i < 80; i += 1) {
        const before = await panelWidth();
        if (key === 'ArrowRight' ? before <= target : before >= target) break;
        await page.keyboard.press(key);
        let after = before;
        for (let j = 0; j < 25 && after === before; j += 1) {
          await page.waitForTimeout(80);
          after = await panelWidth();
        }
        if (after === before) break;
      }
      await page.waitForTimeout(250);
      await waitPanelSettled();
      return panelWidth();
    }
    async function ensureSettingsOpen() {
      const f0 = await getFrame();
      const active = await f0.locator('#ds-open-settings.ds-settings-btn-active').count();
      if (!active) {
        await f0.locator('#ds-open-settings').click();
        for (let i = 0; i < 50; i++) {
          const f = await getFrame().catch(() => null);
          if (f && await f.locator('#ds-open-settings.ds-settings-btn-active').count()) return f;
          await page.waitForTimeout(100);
        }
      }
      return getFrame();
    }
    async function waitPrefs(predicate, timeoutMs = 8000) {
      const start = Date.now();
      let last = null;
      while (Date.now() - start < timeoutMs) {
        try {
          last = parseJsonOutput(fs.readFileSync(path.join(ds, 'workbench-prefs.json'), 'utf8'));
          if (predicate(last)) return last;
        } catch { /* retry */ }
        await page.waitForTimeout(150);
      }
      return last;
    }
    async function tabMetrics(label, widths) {
      const frame = await getFrame();
      const rows = {};
      for (const tab of ['overview', 'tasks', 'collaboration', 'quality', 'insights']) {
        await frame.locator(`.ds-tab[data-tab="${tab}"]`).click();
        await page.waitForTimeout(120);
        rows[tab] = await measureLayout();
      }
      await frame.locator('#ds-open-settings').click();
      await page.waitForTimeout(120);
      rows.settings = await measureLayout();
      await frame.locator('.ds-tab[data-tab="overview"]').click();
      await page.waitForTimeout(120);
      const allFit = Object.values(rows).every((m) => m.fitsViewport && m.progressOrCanvas === 0);
      check(`layout.${label}.all_tabs_fit`, allFit, { widths, rows });
      return rows;
    }
    async function waitFrameText(selector, expected, timeoutMs = 8000) {
      const start = Date.now();
      let last = '';
      while (Date.now() - start < timeoutMs) {
        const frame = await getFrame().catch(() => null);
        if (frame) {
          try {
            last = await frame.locator(selector).allInnerTexts().then((a) => a.join(' | ')).catch(() => '');
            if (last.includes(expected)) return true;
          } catch { /* retry */ }
        }
        await page.waitForTimeout(200);
      }
      return false;
    }

    let frame = await getFrame();
    const tabsZh = await frame.locator('.ds-tab').allInnerTexts();
    const subtitle = await frame.locator('.ds-brand-sub').innerText();
    const overviewText = await frame.locator('.ds-wb').innerText();
    check('ui.web_plugins_200', webPluginResponses.some((r) => r.status === 200), webPluginResponses);
    check('ui.tabs_zh_five', JSON.stringify(tabsZh.map((s) => s.trim())) === JSON.stringify(['总览', '任务', '协作', '质量', '洞察']), tabsZh);
    check('ui.settings_entry', (await frame.locator('#ds-open-settings').count()) === 1, { count: await frame.locator('#ds-open-settings').count() });
    check('ui.subtitle_host_view_role', subtitle.includes('Pi-Web') && subtitle.includes('本地') && subtitle.includes('Local developer'), subtitle);
    check('ui.seed_task_and_model', overviewText.includes('DS-R1') && overviewText.includes('Attempt 1') && overviewText.includes('magpie/group/gm'), { taskId: overviewText.includes('DS-R1'), attempt: overviewText.includes('Attempt 1'), model: overviewText.includes('magpie/group/gm') });
    check('ui.caller_declared_attention_explicit', overviewText.includes('caller-declared'), { mentionsCallerDeclared: overviewText.includes('caller-declared'), attention: overviewText.slice(Math.max(0, overviewText.indexOf('需要关注')), overviewText.indexOf('需要关注') + 120) });

    const lightBg = await frame.evaluate(() => getComputedStyle(document.querySelector('.ds-wb')).backgroundColor);
    await screenshot('real-host-overview-wide-full.png', { iframeOnly: false });
    await screenshot('real-host-overview-wide.png');
    const defaultWidth = await panelWidth();
    const defaultFrameBox = await frameCenter();
    report.hostPanel = { defaultWidth, defaultFrameBox, resized: {} };
    await tabMetrics('default', { panel: defaultWidth, iframe: defaultFrameBox });
    for (const tab of ['tasks', 'collaboration', 'quality', 'insights']) {
      await frame.locator(`.ds-tab[data-tab="${tab}"]`).click();
      await page.waitForTimeout(150);
      await screenshot(`real-host-${tab}-wide.png`);
    }
    await frame.locator('.ds-tab[data-tab="overview"]').click();
    await page.waitForTimeout(150);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(250);
    const darkBg = await frame.evaluate(() => getComputedStyle(document.querySelector('.ds-wb')).backgroundColor);
    const darkLayout = await measureLayout();
    check('theme.dark_emulated_palette_and_fit', darkBg !== lightBg && darkLayout.fitsViewport, { lightBg, darkBg, fitsViewport: darkLayout.fitsViewport });
    await screenshot('real-host-overview-dark-wide.png');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForTimeout(150);

    const w480 = await resizePanelBy('ArrowRight', 480);
    report.hostPanel.resized.near480 = { panelWidth: w480, iframe: await frameCenter() };
    await tabMetrics('near480', report.hostPanel.resized.near480);
    await screenshot('real-host-overview-narrow.png');

    const w320 = await resizePanelBy('ArrowRight', 320);
    report.hostPanel.resized.near320 = { panelWidth: w320, iframe: await frameCenter() };
    await tabMetrics('near320', report.hostPanel.resized.near320);
    await screenshot('real-host-overview-min.png');

    // Grow the panel back toward the 480 reference for interaction screenshots.
    const wBack = await resizePanelBy('ArrowLeft', 460);
    report.hostPanel.resized.interaction = { panelWidth: wBack, iframe: await frameCenter() };

    // zh -> en -> zh via the real settings UI (extension props round-trip through Pi-Web).
    frame = await ensureSettingsOpen();
    if (!(await frame.locator('[data-focus-key="settings-language"]').count())) {
      await frame.locator('[data-settings-section="general"] [data-action="toggle-settings-section"]').click();
      await page.waitForTimeout(120);
    }
    await frame.locator('[data-focus-key="settings-language"]').selectOption('en');
    const enApplied = await waitFrameText('.ds-tab', 'Overview');
    frame = await getFrame();
    const tabsEn = await frame.locator('.ds-tab').allInnerTexts();
    const prefsEn = parseJsonOutput(fs.readFileSync(path.join(ds, 'workbench-prefs.json'), 'utf8'));
    check('i18n.en_applied_in_iframe', enApplied && JSON.stringify(tabsEn.map((s) => s.trim())) === JSON.stringify(['Overview', 'Tasks', 'Collaboration', 'Quality', 'Insights']), tabsEn);
    check('i18n.en_persisted_prefs', prefsEn?.locale === 'en', prefsEn?.locale ?? null);
    check('i18n.en_root_locale', (await frame.locator('.ds-wb').getAttribute('data-locale')) === 'en', await frame.locator('.ds-wb').getAttribute('data-locale'));
    await screenshot('real-host-settings-en-interaction.png');
    await frame.locator('[data-focus-key="settings-language"]').selectOption('zh');
    const zhApplied = await waitFrameText('.ds-tab', '总览');
    frame = await getFrame();
    const prefsZh = parseJsonOutput(fs.readFileSync(path.join(ds, 'workbench-prefs.json'), 'utf8'));
    check('i18n.zh_restored_in_iframe', zhApplied, await frame.locator('.ds-tab').allInnerTexts());
    check('i18n.zh_persisted_prefs', prefsZh?.locale === 'zh', prefsZh?.locale ?? null);

    // View mode local -> remote -> local, persisted in prefs.
    frame = await getFrame();
    await frame.locator('.ds-mode-btn[data-mode-view="remote"]').click();
    {
      const start = Date.now();
      let ok = false;
      while (Date.now() - start < 8000) {
        const f = await getFrame().catch(() => null);
        if (f && (await f.locator('.ds-wb').getAttribute('data-view-mode').catch(() => null)) === 'remote') { ok = true; break; }
        await page.waitForTimeout(150);
      }
      check('view_mode.remote_applied', ok, { prefs: parseJsonOutput(fs.readFileSync(path.join(ds, 'workbench-prefs.json'), 'utf8'))?.viewMode ?? null });
    }
    const prefsRemote = await waitPrefs((p) => p?.viewMode === 'remote');
    check('view_mode.remote_persisted', prefsRemote?.viewMode === 'remote', prefsRemote?.viewMode ?? null);
    frame = await getFrame();
    const remoteDisconnectedText = await frame.locator('.ds-wb').innerText();
    const remoteNoneSub = await frame.locator('.ds-brand-sub').innerText();
    check('remote.none_provider_honest_disconnected', remoteDisconnectedText.includes('未连接') && remoteDisconnectedText.includes('未配置') && remoteNoneSub.includes('未配置') && !remoteNoneSub.includes('OPS'), { hasDisconnected: remoteDisconnectedText.includes('未连接'), hasNone: remoteDisconnectedText.includes('未配置'), subtitle: remoteNoneSub });
    await screenshot('real-host-remote-disconnected-interaction.png');

    // Opt-in local provider inside the real host and submit a real proposal via the modal.
    frame = await ensureSettingsOpen();
    check('local.settings_connection_visible', (await frame.locator('[data-remote-connection="true"]').count()) === 1, { count: await frame.locator('[data-remote-connection="true"]').count() });
    await frame.locator('[data-focus-key="control-provider"]').selectOption('local');
    const localConnected = await waitFrameText('.ds-wb', '已连接');
    frame = await getFrame();
    const localSettingsText = await frame.locator('.ds-wb').innerText();
    const prefsLocal = await waitPrefs((p) => p?.controlProvider === 'local');
    const localSub = await frame.locator('.ds-brand-sub').innerText();
    check('local.provider_connected_in_real_host', localConnected && localSettingsText.includes('已连接') && localSettingsText.includes('local') && localSub.includes('本机控制') && !localSub.includes('OPS'), { connected: localSettingsText.includes('已连接'), provider: localSettingsText.includes('local'), subtitle: localSub });
    check('local.provider_persisted_prefs', prefsLocal?.controlProvider === 'local', prefsLocal?.controlProvider ?? null);
    await screenshot('real-host-remote-local-provider-interaction.png');

    await frame.locator('.ds-tab[data-tab="tasks"]').click();
    await page.waitForTimeout(150);
    const openProposal = frame.locator('[data-action="open-proposal"]');
    check('local.proposal_button_enabled', (await openProposal.count()) === 1 && !(await openProposal.isDisabled()), { count: await openProposal.count() });
    await openProposal.click();
    await frame.locator('[data-modal="proposal"]').waitFor({ timeout: 5000 });
    await frame.locator('[data-focus-key="proposal-goal"]').fill('R3 真实宿主端到端提案');
    await frame.locator('[data-focus-key="proposal-scope"]').fill('仅本地记录，不派发，不授予 Writer；验证真实消息链路。');
    await frame.locator('[data-action="proposal-submit"]').click();
    let receiptState = null;
    {
      const start = Date.now();
      while (Date.now() - start < 8000) {
        const f = await getFrame().catch(() => null);
        if (f) {
          const el = f.locator('[data-modal="proposal"] [data-receipt-state]').first();
          if (await el.count()) { receiptState = await el.getAttribute('data-receipt-state'); break; }
        }
        await page.waitForTimeout(200);
      }
    }
    frame = await getFrame();
    const modalText = await frame.locator('[data-modal="proposal"]').innerText().catch(() => '');
    const propDir = path.join(ds, 'controller', 'proposals');
    const cmdDir = path.join(ds, 'controller', 'commands');
    const propFiles = fs.existsSync(propDir) ? fs.readdirSync(propDir).filter((f) => f.endsWith('.json')) : [];
    const cmdFiles = fs.existsSync(cmdDir) ? fs.readdirSync(cmdDir).filter((f) => f.endsWith('.json')) : [];
    const proposalRecord = propFiles.length ? parseJsonOutput(fs.readFileSync(path.join(propDir, propFiles[0]), 'utf8')) : null;
    const commandRecords = cmdFiles.map((f) => parseJsonOutput(fs.readFileSync(path.join(cmdDir, f), 'utf8')));
    const acceptedCommand = commandRecords.find((r) => r?.receipt?.state === 'accepted' && r?.command?.kind === 'propose') || null;
    check('local.proposal_modal_receipt_accepted', receiptState === 'accepted' && modalText.includes('proposal-recorded-not-dispatched'), { receiptState, reasonText: modalText.includes('proposal-recorded-not-dispatched') });
    check('local.proposal_recorded_not_dispatched', proposalRecord?.status === 'PROPOSED_NOT_DISPATCHED', { proposalFile: propFiles[0] || null, status: proposalRecord?.status || null });
    check('local.command_receipt_persisted', Boolean(acceptedCommand) && acceptedCommand?.receipt?.reason === 'proposal-recorded-not-dispatched', { commands: cmdFiles.length, state: acceptedCommand?.receipt?.state || null, reason: acceptedCommand?.receipt?.reason || null });
    await screenshot('real-host-proposal-accepted-interaction.png');
    await frame.locator('[data-modal="proposal"] [data-action="modal-cancel"]').click();

    // Return to local view; remote/view preferences remain persisted.
    frame = await getFrame();
    await frame.locator('.ds-mode-btn[data-mode-view="local"]').click();
    {
      const start = Date.now();
      let ok = false;
      while (Date.now() - start < 8000) {
        const f = await getFrame().catch(() => null);
        if (f && (await f.locator('.ds-wb').getAttribute('data-view-mode').catch(() => null)) === 'local') { ok = true; break; }
        await page.waitForTimeout(150);
      }
      frame = await getFrame();
      const tabsBack = await frame.locator('.ds-tab').allInnerTexts();
      const prefsBack = await waitPrefs((p) => p?.viewMode === 'local');
      check('view_mode.local_restored', ok && tabsBack.join(',') === '总览,任务,协作,质量,洞察' && prefsBack?.viewMode === 'local', { tabs: tabsBack, viewMode: prefsBack?.viewMode ?? null });
    }

    report.consoleErrors = consoleErrors.slice(0, 10);
    report.pageErrors = pageErrors.slice(0, 10);
    report.clientErrorCount = clientErrors;
    check('browser.no_page_errors', pageErrors.length === 0, pageErrors.slice(0, 5));
    check('browser.no_console_errors', clientErrors === 0, consoleErrors.slice(0, 5));
    check('candidate.clean_worktree', report.workingTreeClean === true, { workingTreeClean: report.workingTreeClean });

    const failed = checks.filter((c) => !c.pass);
    report.ok = failed.length === 0;
    report.result = report.ok ? 'PASS' : 'FAIL';
    report.failedChecks = failed.map((c) => c.name);
    return report;
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { server.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 1500); });
    if (!report.ok) report.serverLogTail = serverLogs.slice(-1200);
    if (KEEP) {
      fs.writeFileSync(path.join(base, 'keep.txt'), JSON.stringify({ home, agent, repo, port }));
    } else {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
}

let report;
try {
  report = await main();
} catch (error) {
  report = {
    schema: 1, stage: 'R3', kind: 'real-piweb-host', result: 'FAIL', ok: false,
    error: String(error && error.stack || error).slice(0, 1500),
    checks, failedChecks: checks.filter((c) => !c.pass).map((c) => c.name),
  };
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  ok: report.ok, result: report.result,
  passed: (report.checks || []).filter((c) => c.pass).length,
  failed: (report.checks || []).filter((c) => !c.pass).map((c) => c.name),
  screenshots: (report.screenshots || []).length,
  out: path.relative(ROOT, OUT),
}, null, 2));
process.exit(report.result === 'PASS' ? 0 : (report.result === 'BLOCKED' ? 2 : 1));
