#!/usr/bin/env node
/**
 * R4 isolated lab worker host runner (vm80 / Linux). Starts an isolated Pi-Web 0.22.2 host
 * and the isolated OPS authority on loopback. No production paths or services are touched.
 * Tokens arrive via env; they are never printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : fallback;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}
function git(repo, args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr || '').slice(0, 200)}`);
  return String(r.stdout || '').trim();
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const workdir = arg('workdir');
const sourceRoot = arg('source-root');
const modelId = arg('model', 'deepseek/deepseek-flash');
const modelBaseUrl = arg('model-base-url', 'http://127.0.0.1:34250/v1');
const piwebBin = arg('piweb-bin', '/tmp/r4-lab/piweb/node_modules/@agegr/pi-web/bin/pi-web.js');
const tokens = {
  ctrl1: process.env.R4_CTRL_TOKEN,
  ctrl2: process.env.R4_CTRL2_TOKEN,
  approver: process.env.R4_APPROVER_TOKEN,
};
if (!workdir || !sourceRoot) throw new Error('workdir-and-source-root-required');
if (!tokens.ctrl1 || !tokens.ctrl2 || !tokens.approver) throw new Error('lab-tokens-required');

fs.rmSync(workdir, { recursive: true, force: true });
const repoRoot = path.join(workdir, 'repo');
const home = path.join(workdir, 'home');
const agent = path.join(workdir, 'agent');
for (const d of [repoRoot, home, agent, path.join(repoRoot, 'src'), path.join(repoRoot, 'test')]) fs.mkdirSync(d, { recursive: true });
git(repoRoot, ['init', '-q']);
git(repoRoot, ['config', 'user.email', 'r4-lab@example.invalid']);
git(repoRoot, ['config', 'user.name', 'R4 Lab']);
fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'r4-lab-repo', type: 'module', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(repoRoot, 'src', 'sum.mjs'), 'export function sum(a, b) { return a - b; }\n');
fs.writeFileSync(path.join(repoRoot, 'test', 'sum.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/sum.mjs';\ntest('sum adds', () => { assert.equal(sum(2, 3), 5); });\n");
fs.writeFileSync(path.join(repoRoot, 'README.md'), '# r4 isolated lab repo\n');
git(repoRoot, ['add', '-A']);
git(repoRoot, ['commit', '-q', '-m', 'init']);
const baselineHead = git(repoRoot, ['rev-parse', 'HEAD']);

const models = {
  providers: {
    magpie: {
      api: 'openai-completions',
      apiKey: 'local',
      baseUrl: modelBaseUrl,
      models: [
        { id: 'deepseek/deepseek-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 131072, maxTokens: 8192, input: ['text'], reasoning: true },
        { id: 'auto/minimax-m4', name: 'MiniMax M4', contextWindow: 258624, maxTokens: 8192, input: ['text'], reasoning: true },
        { id: 'group/gm', name: 'GMD local authorized model', contextWindow: 258624, maxTokens: 8192, input: ['text'], reasoning: true },
      ],
    },
  },
};
fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify(models, null, 2));
fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({
  defaultProvider: 'magpie', defaultModel: modelId, enabledModels: ['magpie/**'], packages: [], compaction: { enabled: false },
}, null, 2));

const piwebPort = await freePort();
const logPath = path.join(workdir, 'piweb.log');
const logFd = fs.openSync(logPath, 'a');
const piweb = spawn(process.execPath, [piwebBin, '--hostname', '127.0.0.1', '--port', String(piwebPort), '--no-open'], {
  cwd: repoRoot,
  env: {
    ...process.env, HOME: home, PI_CODING_AGENT_DIR: agent,
    PI_WEB_ALLOW_NO_AUTH: '1', PI_WEB_SKIP_VERSION_CHECK: '1', PI_WEB_IDLE_TIMEOUT_MS: '0',
  },
  stdio: ['ignore', logFd, logFd],
});

async function stopAll(exitCode = 0) {
  try { await authority.stop(); } catch { /* ignore */ }
  try { piweb.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(300);
  try { piweb.kill('SIGKILL'); } catch { /* ignore */ }
  process.exit(exitCode);
}
process.on('SIGTERM', () => { stopAll(0); });
process.on('SIGINT', () => { stopAll(0); });
process.on('SIGHUP', () => { stopAll(0); });

let ready = false;
for (let i = 0; i < 160; i += 1) {
  try {
    const res = await fetch(`http://127.0.0.1:${piwebPort}/api/sessions`);
    if (res.ok) { ready = true; break; }
  } catch { /* wait */ }
  await sleep(250);
}
if (!ready) {
  console.error('R4_ERROR piweb-not-ready');
  try { console.error(fs.readFileSync(logPath, 'utf8').slice(-1500)); } catch {}
  await stopAll(2);
}

const authorityModule = await import(pathToFileURL(path.join(sourceRoot, 'adapters', 'ops-lab', 'isolated-ops-authority.mjs')).href);
const authority = authorityModule.createIsolatedOpsAuthority({
  repoRoot,
  piWebBaseUrl: `http://127.0.0.1:${piwebPort}`,
  port: 0,
  host: '127.0.0.1',
  controllers: [
    { token: tokens.ctrl1, clientId: 'r4-ctrl-1', hostId: 'mac-r4-controller' },
    { token: tokens.ctrl2, clientId: 'r4-ctrl-2', hostId: 'mac-r4-controller-2' },
  ],
  approvers: [{ token: tokens.approver, clientId: 'r4-approver', hostId: 'mac-r4-approver' }],
  observeGraceMs: 1500,
  terminationTimeoutMs: 8000,
  pollIntervalMs: 150,
  piwebTimeoutMs: 15000,
});
const started = await authority.start();
const info = {
  authorityPort: started.port,
  piWebPort: piwebPort,
  repoRoot,
  workdir,
  sourceRoot,
  modelId,
  baselineHead,
  piwebPid: piweb.pid,
  workerPid: process.pid,
};
process.stdout.write(`R4_READY ${JSON.stringify(info)}\n`);
// Keep alive until the controller-side harness closes the ssh session or sends a signal.
setInterval(() => {}, 60_000);
