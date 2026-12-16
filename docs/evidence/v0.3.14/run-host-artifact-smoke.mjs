#!/usr/bin/env node
/**
 * Pre-release artifact host smoke (v0.3.14).
 *
 * Evidence levels are kept distinct:
 *   1. simulated-registration — release-artifact gate mocks host registration (not a live host).
 *   2. actual-host-load      — this script installs the real tarball into an isolated Pi-Web host
 *                              (real pi-web process + real HTTP API) and runs the staged MiniMax
 *                              MiniApp/MCP runtime from the tarball. No model prompt is sent.
 *   3. real-model-task       — NOT_RUN here; host capabilities stay HISTORICAL_ONLY / NOT_RUN.
 *
 * Usage: node docs/evidence/v0.3.14/run-host-artifact-smoke.mjs --tgz <tarball> [--out <json>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const args = { tgz: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tgz') args.tgz = path.resolve(argv[++i] ?? '');
    else if (argv[i] === '--out') args.out = path.resolve(argv[++i] ?? '');
    else throw new Error('unknown argument: ' + argv[i]);
  }
  if (!args.tgz || !fs.existsSync(args.tgz)) throw new Error('--tgz <existing.tgz> is required');
  return args;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', shell: false, timeout: 120_000, ...options });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url + ': ' + text.slice(0, 300));
  return JSON.parse(text);
}

function findPiWebBin() {
  if (process.env.PIWEB_BIN && fs.existsSync(process.env.PIWEB_BIN)) return process.env.PIWEB_BIN;
  for (const candidate of ['/opt/homebrew/bin/pi-web', '/usr/local/bin/pi-web']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const which = run('which', ['pi-web']);
  const found = String(which.stdout || '').trim().split(/\r?\n/)[0];
  if (found && fs.existsSync(found)) return found;
  throw new Error('pi-web binary not found; set PIWEB_BIN');
}

function runMcpSmoke(entry, version) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [entry], {
      env: { ...process.env, DEEPSTACK_BRIDGE_URL: 'http://127.0.0.1:9', DEEPSTACK_BRIDGE_TOKEN: 'smoke-token' },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    let buffer = '';
    let stderr = '';
    const replies = new Map();
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('MCP smoke timeout: ' + stderr));
    }, 15_000);
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const pending = replies.get(msg.id);
        if (pending) {
          replies.delete(msg.id);
          pending(msg);
        }
      }
    });
    const request = (id, method, params = {}) => new Promise((res) => {
      replies.set(id, res);
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    (async () => {
      const init = await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
      const list = await request(2, 'tools/list', {});
      const serverInfo = init.result?.serverInfo ?? null;
      const tools = list.result?.tools ?? [];
      if (serverInfo?.name !== 'deepstack-agent-bridge' || serverInfo?.version !== version) {
        throw new Error('unexpected MCP serverInfo: ' + JSON.stringify(serverInfo));
      }
      if (tools.length !== 10) throw new Error('expected 10 MCP tools, got ' + tools.length);
      clearTimeout(timer);
      proc.kill('SIGTERM');
      resolve({ serverInfo, toolCount: tools.length, tools: tools.map((tool) => tool.name).sort() });
    })().catch((error) => {
      clearTimeout(timer);
      proc.kill('SIGKILL');
      reject(error);
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0314-smoke-'));
  const piWebProcs = [];
  try {
    const tgzBytes = fs.statSync(args.tgz).size;
    const tgzSha256 = sha256File(args.tgz);
    const unpackRoot = path.join(lab, 'unpack', 'package');
    fs.mkdirSync(path.dirname(unpackRoot), { recursive: true });
    const tar = run('tar', ['-xzf', args.tgz, '-C', path.dirname(unpackRoot)]);
    if (tar.status !== 0) throw new Error('tar failed: ' + tar.stderr);
    const pkg = JSON.parse(fs.readFileSync(path.join(unpackRoot, 'package.json'), 'utf8'));

    // --- Level 2a: real Pi-Web install, extension load and skill read (isolated agent dir + workspace)
    const hostDir = path.join(lab, 'host');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'package.json'), JSON.stringify({ name: 'piweb-smoke-host', private: true }), 'utf8');
    const install = run('npm', ['install', '--offline', '--no-audit', '--no-fund', args.tgz], { cwd: hostDir });
    if (install.status !== 0) throw new Error('npm install failed: ' + (install.stderr || install.stdout));
    const installedPath = path.join(hostDir, 'node_modules', '@ly-aios', 'deepstack');
    const installedPkg = JSON.parse(fs.readFileSync(path.join(installedPath, 'package.json'), 'utf8'));
    if (installedPkg.version !== pkg.version) throw new Error('installed version mismatch');

    const agentDir = path.join(lab, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [installedPath] }, null, 2), 'utf8');
    const workRepo = path.join(lab, 'work');
    fs.mkdirSync(workRepo, { recursive: true });
    run('git', ['init', '-q'], { cwd: workRepo });
    run('git', ['config', 'user.email', 'smoke@example.invalid'], { cwd: workRepo });
    run('git', ['config', 'user.name', 'smoke'], { cwd: workRepo });
    fs.writeFileSync(path.join(workRepo, 'README.md'), '# smoke\n', 'utf8');
    run('git', ['add', '.'], { cwd: workRepo });
    const commit = run('git', ['commit', '-qm', 'init'], { cwd: workRepo });
    if (commit.status !== 0) throw new Error('git commit failed: ' + commit.stderr);

    const piWebBin = findPiWebBin();
    const piWebVersionRun = run(piWebBin, ['version']);
    const piWebVersion = String(piWebVersionRun.stdout || piWebVersionRun.stderr || '').trim().split(/\r?\n/).pop() || 'unknown';
    const port = await getFreePort();
    const base = 'http://127.0.0.1:' + port;
    let logs = '';
    const proc = spawn(piWebBin, ['--hostname', '127.0.0.1', '--port', String(port), '--no-open'], {
      cwd: workRepo,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_WEB_ALLOW_NO_AUTH: '1',
        PI_WEB_SKIP_VERSION_CHECK: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    piWebProcs.push(proc);
    proc.stdout.on('data', (d) => { if (logs.length < 16_384) logs += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { if (logs.length < 16_384) logs += d.toString('utf8'); });
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const r = await fetch(base + '/api/sessions');
        if (r.ok) { ready = true; break; }
      } catch { /* wait for the real host */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!ready) throw new Error('pi-web failed to start: ' + logs);
    const cwdEnc = encodeURIComponent(workRepo);

    // Creating a session in the workspace makes the real host load the package extension + skills,
    // and get_commands proves what the host actually registered (not a mocked register call).
    const commandsPayload = await fetchJson(base + '/api/agent/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: workRepo, type: 'get_commands' }),
    });
    if (!commandsPayload.success) throw new Error('get_commands failed: ' + JSON.stringify(commandsPayload));
    const commands = commandsPayload.data?.commands ?? [];
    const extensionCommands = commands
      .filter((c) => c.source === 'extension' && String(c.sourceInfo?.path || '').startsWith(installedPath))
      .map((c) => c.name)
      .sort();
    const otherHostCommands = commands
      .filter((c) => c.source === 'extension' && !String(c.sourceInfo?.path || '').startsWith(installedPath))
      .map((c) => c.name)
      .sort();
    const skillCommands = commands.filter((c) => c.source === 'skill').map((c) => c.name).sort();
    const deepstackExt = commands.find((c) => c.name === 'deepstack' && c.source === 'extension');
    const extPath = deepstackExt?.sourceInfo?.path || '';
    if (!extPath.startsWith(installedPath)) throw new Error('extension was not loaded from installed artifact: ' + extPath);
    for (const required of ['deepstack', 'deepstack-status', 'deepstack-batch', 'deepstack-rollback-check']) {
      if (!extensionCommands.includes(required)) throw new Error('missing extension command ' + required);
    }
    if (skillCommands.length !== 14 || !skillCommands.includes('skill:deepstack')) {
      throw new Error('unexpected skill command set: ' + JSON.stringify(skillCommands));
    }
    const pluginsPayload = await fetchJson(base + '/api/plugins?cwd=' + cwdEnc);
    const installedPackage = (pluginsPayload.packages ?? []).find((p) => p.source === installedPath);
    if (!installedPackage || installedPackage.version !== pkg.version) throw new Error('plugin not listed by host');
    if (installedPackage.counts?.extensions !== 1 || installedPackage.counts?.skills !== 14) {
      throw new Error('unexpected host plugin counts: ' + JSON.stringify(installedPackage.counts));
    }
    const skillsPayload = await fetchJson(base + '/api/skills?cwd=' + cwdEnc);
    const skills = skillsPayload.skills ?? [];
    const deepstackSkill = skills.find((s) => s.name === 'deepstack');
    if (skills.length !== 14 || !deepstackSkill || !deepstackSkill.filePath.startsWith(installedPath)) {
      throw new Error('host did not discover 14 skills from installed artifact');
    }
    const contentPayload = await fetchJson(base + '/api/skills/content?cwd=' + cwdEnc + '&filePath=' + encodeURIComponent(deepstackSkill.filePath));
    if (!String(contentPayload.content || '').startsWith('---\nname: deepstack')) {
      throw new Error('host did not read deepstack SKILL.md content');
    }
    const skillRelPath = path.posix.join('node_modules', '@ly-aios', 'deepstack', path.relative(installedPath, deepstackSkill.filePath).split(path.sep).join('/'));

    proc.kill('SIGTERM');
    await new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 2000); });

    // --- Level 2b: MiniMax staged artifact smoke from the same tarball
    const stageMod = await import(pathToFileURL(path.join(unpackRoot, 'adapters/minimax-code/stage-package.mjs')).href);
    const refMod = await import(pathToFileURL(path.join(unpackRoot, 'scripts/release-artifact.mjs')).href);
    const stageOut = path.join(lab, 'minimax-stage');
    const staged = stageMod.stageMiniMaxPackage(stageOut);
    const stageRefs = refMod.validateSkillReferences(stageOut);
    if (!stageRefs.ok) throw new Error('staged skill refs broken: ' + stageRefs.broken.join('; '));
    const stagedDocs = fs.readdirSync(path.join(stageOut, 'docs')).sort();
    if (stagedDocs.length !== 7) throw new Error('staged docs count mismatch');
    if (!fs.existsSync(path.join(stageOut, 'evals', 'hosts.json'))) throw new Error('staged evals/hosts.json missing');
    if (!fs.existsSync(path.join(stageOut, 'evals', 'goal-adapters.json'))) throw new Error('staged evals/goal-adapters.json missing');

    const serverMod = await import(pathToFileURL(path.join(stageOut, 'miniapp/node/server.mjs')).href);
    const miniPort = await getFreePort();
    const miniApp = await serverMod.start({
      pluginId: 'deepstack-console',
      pluginRoot: stageOut,
      dataDir: path.join(lab, 'miniapp-data'),
      listen: { host: '127.0.0.1', port: miniPort },
      signal: new AbortController().signal,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
    let miniConfig;
    let miniHtmlOk = false;
    try {
      const miniBase = 'http://127.0.0.1:' + miniPort;
      const html = await fetch(miniBase + '/');
      miniHtmlOk = html.ok && (await html.text()).includes('lang="zh-CN"');
      miniConfig = await fetchJson(miniBase + '/api/config');
      if (miniConfig.pluginId !== 'deepstack-console' || miniConfig.environment !== 'isolated-experimental-lab' || miniConfig.managedStatus !== 'NOT_QUALIFIED' || miniConfig.defaultLocale !== 'zh-CN') {
        throw new Error('unexpected MiniApp config: ' + JSON.stringify(miniConfig));
      }
    } finally {
      await miniApp.dispose();
    }
    const mcpSmoke = await runMcpSmoke(path.join(stageOut, 'miniapp/node/mcp-entry.mjs'), pkg.version);

    const evidence = {
      schema: 1,
      recordedAt: new Date().toISOString(),
      version: pkg.version,
      tarball: { filename: path.basename(args.tgz), bytes: tgzBytes, sha256: tgzSha256 },
      evidenceLevels: {
        simulatedRegistration: 'scripts/release-artifact.mjs checks piweb-extension-and-skills / minimax-code-staging with mocked host APIs; not a live host',
        actualHostLoad: 'real Pi-Web server + isolated npm install of this tarball; staged MiniMax MiniApp HTTP runtime and MCP stdio handshake from this tarball; no model prompt sent',
        realModelTask: 'NOT_RUN — no model configured or prompted; 0.3.13 full model closed loop not repeated',
      },
      piweb: {
        hostVersion: piWebVersion,
        install: 'npm install --offline <tarball> into isolated host dir',
        isolatedAgentDir: true,
        livePiHomeTouched: false,
        packageVersion: installedPkg.version,
        pluginListed: true,
        counts: installedPackage.counts,
        extensionCommands,
        otherHostCommands,
        skillCommandCount: skillCommands.length,
        skillCommands,
        skillRead: { name: 'deepstack', relativePath: skillRelPath, frontmatterName: 'deepstack', contentBytes: Buffer.byteLength(String(contentPayload.content || ''), 'utf8') },
      },
      minimaxStaging: {
        stagedFrom: 'this tarball adapters/minimax-code/stage-package.mjs',
        skills: staged.skillsCount,
        docs: stagedDocs,
        hostsJsonPresent: true,
        goalAdaptersJsonPresent: true,
        skillReferences: { ok: stageRefs.ok, checkedFiles: stageRefs.checkedFiles },
        miniApp: {
          startAndDispose: true,
          htmlZhDefault: miniHtmlOk,
          config: { pluginId: miniConfig.pluginId, environment: miniConfig.environment, managedStatus: miniConfig.managedStatus, defaultLocale: miniConfig.defaultLocale },
        },
        mcpStdio: mcpSmoke,
      },
      hostCapabilities: {
        registry: 'evals/hosts.json',
        status: 'HISTORICAL_ONLY',
        verifiedAtCurrentVersion: false,
        note: 'No real model task was run; no capability is promoted to current verification by this smoke.',
      },
      realModelTask: { status: 'NOT_RUN' },
      ok: true,
    };
    if (args.out) {
      fs.mkdirSync(path.dirname(args.out), { recursive: true });
      fs.writeFileSync(args.out, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    for (const proc of piWebProcs) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('SMOKE FAILED: ' + error.message);
  process.exitCode = 1;
});
