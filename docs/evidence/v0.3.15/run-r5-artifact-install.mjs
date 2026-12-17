#!/usr/bin/env node
/**
 * v0.3.15 R5 real release-artifact install/upgrade/rollback/uninstall across three host targets.
 * Builds/packs the actual 0.3.15 candidate tarball from the clean repo tree and the 0.3.14 baseline
 * from git baseline 9322223; unpacks both into clean directories; never installs from repo source.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const BASELINE = '9322223b0b0ca0da4fc26002e008428156be72ae';
const PI_BIN = process.env.PI_BIN || path.join(os.homedir(), '.local', 'bin', 'pi');
const PIWEB_BIN = process.env.PIWEB_BIN || ['/opt/homebrew/bin/pi-web', '/usr/local/bin/pi-web'].find((p) => fs.existsSync(p)) || 'pi-web';
const KEEP_DIR = process.env.R5_ARTIFACT_DIR || path.join(os.tmpdir(), 'deepstack-r5-candidate');
const argv = process.argv.slice(2);
let outPath = path.join(HERE, 'r5-host-artifact-install.json');
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--out') outPath = path.resolve(argv[++i] || outPath);
  else throw new Error('unknown argument: ' + argv[i]);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: 180000, ...opts });
}
function mustRun(cmd, args, opts = {}) {
  const res = run(cmd, args, opts);
  if (res.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' failed: ' + String(res.stderr || res.stdout || '').slice(0, 500));
  return res;
}
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}
function parseJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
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
function packTarball(cwd, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const res = run('npm', ['pack', '--json', '--pack-destination', destDir], { cwd, timeout: 120000 });
  if (res.status !== 0) throw new Error('npm pack failed in ' + cwd + ': ' + String(res.stderr || res.stdout || '').slice(0, 500));
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch { /* fall back */ }
  const filename = Array.isArray(parsed) && parsed[0] && parsed[0].filename
    ? parsed[0].filename
    : String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  const tgz = path.join(destDir, filename);
  if (!fs.existsSync(tgz)) throw new Error('npm pack did not produce ' + tgz);
  const buf = fs.readFileSync(tgz);
  return { tgz, filename: path.basename(tgz), bytes: buf.length, sha256: sha256(buf) };
}
function extractTarball(tgz, dest) {
  fs.mkdirSync(dest, { recursive: true });
  mustRun('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1']);
  const pkg = JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'));
  return { root: dest, version: pkg.version, name: pkg.name };
}
function cliJson(cli, args, options = {}) {
  const res = run(process.execPath, [cli, ...args, '--compact'], {
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    timeout: options.timeout || 120000,
  });
  const json = parseJson(res.stdout);
  return { exit: res.status, ok: res.status === 0 && json?.ok === true, json, stdout: String(res.stdout || '').slice(0, 800), stderr: String(res.stderr || '').slice(0, 400) };
}
function initWorkRepo(work) {
  fs.mkdirSync(work, { recursive: true });
  mustRun('git', ['init', '-q'], { cwd: work });
  mustRun('git', ['config', 'user.email', 'r5-smoke@example.invalid'], { cwd: work });
  mustRun('git', ['config', 'user.name', 'r5-smoke'], { cwd: work });
  fs.writeFileSync(path.join(work, 'README.md'), '# r5 host artifact smoke\n', 'utf8');
  mustRun('git', ['add', '.'], { cwd: work });
  mustRun('git', ['commit', '-qm', 'init'], { cwd: work });
}
function seedModelProfile(agentDir) {
  // Copy models.json into the isolated temp profile for get_commands; auth.json is never copied.
  // models.json may contain provider apiKey fields: it stays only in the temp profile (deleted in finally)
  // and is never written into evidence or the repository.
  const src = path.join(os.homedir(), '.pi', 'agent', 'models.json');
  if (!fs.existsSync(src)) return false;
  fs.copyFileSync(src, path.join(agentDir, 'models.json'));
  return true;
}
function packageVersionNear(filePath) {
  try {
    let dir = path.dirname(fs.realpathSync(filePath));
    for (let i = 0; i < 8; i += 1) {
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
        if (typeof version === 'string' && version) return version;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* ignore */ }
  return null;
}
function findMcodeBin() {
  const candidates = [];
  if (process.env.MCODE_BIN) candidates.push(process.env.MCODE_BIN);
  if (fs.existsSync('/tmp/deepstack-r2-mcode/prefix/bin/mcode')) candidates.push('/tmp/deepstack-r2-mcode/prefix/bin/mcode');
  for (const name of ['minimax', 'minimax-code', 'mcode']) {
    const found = run('which', [name], { timeout: 5000 });
    if (found.status === 0 && String(found.stdout || '').trim()) candidates.push(String(found.stdout).trim());
  }
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}
function readInstalledVersion(host, targetDir) {
  try {
    if (host === 'minimax-code') return JSON.parse(fs.readFileSync(path.join(targetDir, '.minimax-plugin', 'plugin.json'), 'utf8')).version || null;
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null;
    return null;
  } catch { return null; }
}
async function piHostProbe(agentDir, work) {
  if (!fs.existsSync(PI_BIN)) return { ok: false, reason: 'pi-binary-missing', bin: PI_BIN };
  const seeded = seedModelProfile(agentDir);
  const proc = spawn(PI_BIN, [
    '--mode', 'rpc', '--agent-dir', agentDir, '--offline', '--no-session',
    '--no-tools', '--thinking', 'off', '--provider', 'magpie', '--model', 'group/gm',
  ], {
    cwd: work,
    env: { ...process.env, HOME: path.dirname(path.dirname(agentDir)), PI_CODING_AGENT_DIR: agentDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  let buf = '';
  let stderr = '';
  const lines = [];
  proc.stderr.on('data', (d) => { if (stderr.length < 1000) stderr += d.toString('utf8'); });
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(line);
    }
  });
  try {
    proc.stdin.write(JSON.stringify({ id: 'c0', type: 'get_commands' }) + '\n');
    const deadline = Date.now() + 20000;
    let msg = null;
    while (Date.now() < deadline) {
      const line = lines.find((l) => l.includes('"id":"c0"'));
      if (line) { msg = parseJson(line); break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    const commands = Array.isArray(msg?.data?.commands) ? msg.data.commands : [];
    const targetPrefix = path.join(agentDir, 'extensions');
    const extensionCommands = commands
      .filter((c) => c.source === 'extension' && String(c.sourceInfo?.path || '').startsWith(targetPrefix))
      .map((c) => c.name).sort();
    const skillCommands = commands.filter((c) => c.source === 'skill').map((c) => c.name).sort();
    return {
      ok: extensionCommands.length > 0 && skillCommands.includes('skill:deepstack'),
      seededModelProfile: seeded,
      extensionCommands,
      skillCommandCount: skillCommands.length,
      deepstackSkillCommand: skillCommands.includes('skill:deepstack'),
      stderr: stderr.slice(0, 300),
    };
  } finally {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 1500); });
  }
}
async function piwebHostProbe(agentDir, work) {
  if (!fs.existsSync(PIWEB_BIN) && !String(PIWEB_BIN).includes('/')) {
    const which = run('which', [PIWEB_BIN], { timeout: 5000 });
    if (which.status !== 0) return { ok: false, reason: 'piweb-binary-missing' };
  }
  const port = await getFreePort();
  const base = 'http://127.0.0.1:' + port;
  let logs = '';
  const proc = spawn(PIWEB_BIN, ['--hostname', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd: work,
    env: { ...process.env, HOME: path.dirname(path.dirname(agentDir)), PI_CODING_AGENT_DIR: agentDir, PI_WEB_ALLOW_NO_AUTH: '1', PI_WEB_SKIP_VERSION_CHECK: '1', PI_WEB_IDLE_TIMEOUT_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  proc.stdout.on('data', (d) => { if (logs.length < 3000) logs += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { if (logs.length < 3000) logs += d.toString('utf8'); });
  try {
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try { const r = await fetch(base + '/api/sessions'); if (r.ok) { ready = true; break; } } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!ready) return { ok: false, reason: 'piweb-not-ready', logs: logs.slice(0, 500) };
    const res = await fetch(base + '/api/agent/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: work, type: 'get_commands' }),
    });
    const payload = await res.json();
    const commands = Array.isArray(payload?.data?.commands) ? payload.data.commands : [];
    const targetPrefix = path.join(agentDir, 'extensions');
    const extensionCommands = commands
      .filter((c) => c.source === 'extension' && String(c.sourceInfo?.path || '').startsWith(targetPrefix))
      .map((c) => c.name).sort();
    const skillCommands = commands.filter((c) => c.source === 'skill').map((c) => c.name).sort();
    const skillsPayload = await (await fetch(base + '/api/skills?cwd=' + encodeURIComponent(work))).json().catch(() => null);
    const skills = Array.isArray(skillsPayload?.skills) ? skillsPayload.skills : [];
    const deepstack = skills.find((s) => s.name === 'deepstack') || null;
    const fromAgentDir = Boolean(deepstack?.filePath && deepstack.filePath.startsWith(path.join(agentDir, 'skills')));
    return {
      ok: extensionCommands.length > 0 && skills.length === 14 && fromAgentDir,
      ready: true,
      extensionCommands,
      skillCommandCount: skillCommands.length,
      deepstackSkillCommand: skillCommands.includes('skill:deepstack'),
      skills: { count: skills.length, fromAgentDir, deepstackFilePath: deepstack?.filePath || null },
    };
  } finally {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 1500); });
  }
}
function mcodeHostProbe(bin, home, work) {
  const res = run(bin, ['plugin', 'list', '--json'], { cwd: work, env: { ...process.env, HOME: home, MAGPIE_API_KEY: 'local', MCODE_PROVIDER_API_KEY: 'local' }, timeout: 30000 });
  const json = parseJson(res.stdout);
  const installed = Array.isArray(json?.installed) ? json.installed : [];
  const plugin = installed.find((item) => item && (item.pluginId === 'deepstack-console@local' || item.name === 'deepstack-console' || item.pluginId === 'deepstack-console')) || null;
  const version = plugin?.version ?? null;
  const skillCount = plugin?.capabilities?.skillCount ?? null;
  const mcpServerCount = plugin?.capabilities?.mcpServerCount ?? null;
  return {
    ok: plugin?.enabled === true && version === '0.3.15' && skillCount === 14 && mcpServerCount === 1,
    exit: res.status,
    plugin: plugin ? { pluginId: plugin.pluginId ?? null, version, enabled: plugin.enabled === true, skillCount, mcpServerCount } : null,
    installedCount: installed.length,
    stderr: String(res.stderr || '').slice(0, 300),
  };
}

const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).stdout.trim();
const tree = mustRun('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT }).stdout.trim();
const cleanBefore = mustRun('git', ['status', '--porcelain'], { cwd: ROOT }).stdout.trim() === '';
if (!cleanBefore) throw new Error('R5 artifact smoke requires a clean working tree');
const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r5-artifact-'));
const work = path.join(lab, 'work');
const results = {};
let candidateArtifact = null;
try {
  initWorkRepo(work);
  const baseSrc = path.join(lab, 'baseline-src');
  fs.mkdirSync(baseSrc, { recursive: true });
  const baseTar = path.join(lab, 'baseline.tar');
  mustRun('git', ['archive', '--format=tar', '--output', baseTar, BASELINE], { cwd: ROOT });
  mustRun('tar', ['-xf', baseTar, '-C', baseSrc]);
  const basePack = packTarball(baseSrc, path.join(lab, 'baseline-pack'));
  const candPack = packTarball(ROOT, path.join(lab, 'candidate-pack'));
  fs.mkdirSync(KEEP_DIR, { recursive: true });
  const keptTgz = path.join(KEEP_DIR, candPack.filename);
  fs.copyFileSync(candPack.tgz, keptTgz);
  candidateArtifact = { ...candPack, keptPath: keptTgz };
  const baseRoot = extractTarball(basePack.tgz, path.join(lab, 'baseline-root')).root;
  const candRoot = extractTarball(candPack.tgz, path.join(lab, 'candidate-root')).root;
  if (JSON.parse(fs.readFileSync(path.join(candRoot, 'package.json'), 'utf8')).version !== '0.3.15') throw new Error('candidate artifact is not 0.3.15');
  if (JSON.parse(fs.readFileSync(path.join(baseRoot, 'package.json'), 'utf8')).version !== '0.3.14') throw new Error('baseline artifact is not 0.3.14');
  const checkPluginInCand = run(process.execPath, ['scripts/check-plugin.mjs', '--compact'], { cwd: candRoot });
  const candCli = path.join(candRoot, 'scripts', 'deepstack.mjs');
  const baseCli = path.join(baseRoot, 'scripts', 'deepstack.mjs');
  const envFor = (home) => ({ ...process.env, HOME: home });

  async function lifecycle(host, home, agentDir, opts = {}) {
    const targetDir = opts.targetDir;
    const backupDir = opts.backupDir;
    const sentinel = path.join(agentDir, 'r5-user-sentinel.txt');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(sentinel, 'preserve-across-install-uninstall\n', 'utf8');
    const repoDir = path.join(lab, 'repo-' + host);
    fs.mkdirSync(repoDir, { recursive: true });
    const gitInit = run('git', ['init', '-q'], { cwd: repoDir });
    if (gitInit.status !== 0) throw new Error('git init failed for ' + host + ': ' + String(gitInit.stderr || ''));
    const common = ['--host', host, '--agent-dir', agentDir, '--repo', repoDir];
    const allow = opts.allowUserProfile ? ['--allow-user-profile'] : [];
    const env = envFor(home);
    const plan = cliJson(candCli, ['plan', ...common, '--source-root', candRoot, ...allow], { env });
    let baseInstall;
    if (opts.legacyPiInstall) {
      const legacyRes = run(process.execPath, [
        path.join(baseRoot, 'extensions', 'deepstack-pi', 'install.mjs'),
        '--agent-dir', agentDir, '--install', '--source-root', baseRoot, '--compact',
      ], { env, timeout: 120000 });
      const legacyJson = parseJson(legacyRes.stdout);
      baseInstall = { exit: legacyRes.status, ok: legacyRes.status === 0 && legacyJson?.ok === true, json: legacyJson };
    } else {
      baseInstall = cliJson(candCli, ['install', ...common, '--source-root', baseRoot, ...allow, '--apply'], { env });
    }
    const statusBaseViaCandidateCli = cliJson(candCli, ['status', ...common], { env });
    const upgrade = cliJson(candCli, ['upgrade', ...common, '--source-root', candRoot, ...allow, '--apply'], { env });
    const statusUpgraded = cliJson(candCli, ['status', ...common], { env });
    const manifestUpgraded = readInstalledVersion(host, targetDir);
    const backupUpgraded = { exists: fs.existsSync(backupDir), path: backupDir };
    const rollback = cliJson(candCli, ['rollback', ...common, '--apply'], { env });
    const statusRolledBack = cliJson(candCli, ['status', ...common], { env });
    const manifestRolledBack = readInstalledVersion(host, targetDir);
    const upgradeFinal = cliJson(candCli, ['upgrade', ...common, '--source-root', candRoot, ...allow, '--apply'], { env });
    const statusFinal = cliJson(candCli, ['status', ...common], { env });
    const manifestFinal = readInstalledVersion(host, targetDir);
    const hostLoad = opts.probe ? await opts.probe(agentDir) : { ok: false, reason: 'probe-not-configured' };
    const uninstall = cliJson(candCli, ['uninstall', ...common, '--apply', ...(opts.forceRemove ? ['--force-remove'] : [])], { env });
    const statusAfterUninstall = cliJson(candCli, ['status', ...common], { env });
    const targetRemoved = !fs.existsSync(targetDir);
    const sentinelPreserved = fs.existsSync(sentinel) && fs.readFileSync(sentinel, 'utf8').includes('preserve-across-install-uninstall');
    const steps = {
      planOk: plan.ok,
      baseInstallOk: baseInstall.ok,
      baseStatusVersion: statusBaseViaCandidateCli.json?.version ?? null,
      upgradeOk: upgrade.ok,
      upgradedVersion: statusUpgraded.json?.version ?? null,
      upgradedManifestVersion: manifestUpgraded,
      backupExistsAfterUpgrade: backupUpgraded.exists,
      backupOutsideDiscovery: !backupDir.startsWith(targetDir + path.sep) && !backupDir.startsWith(path.join(agentDir, 'extensions') + path.sep) && !backupDir.startsWith(path.join(agentDir, 'plugins') + path.sep),
      rollbackOk: rollback.ok,
      rollbackRestoredVersion: rollback.json?.restoredVersion ?? null,
      rolledBackVersion: statusRolledBack.json?.version ?? null,
      rolledBackManifestVersion: manifestRolledBack,
      finalUpgradeOk: upgradeFinal.ok,
      finalVersion: statusFinal.json?.version ?? null,
      finalManifestVersion: manifestFinal,
      hostLoad,
      uninstallOk: uninstall.ok,
      statusAfterUninstall: statusAfterUninstall.json?.status ?? null,
      targetRemoved,
      sentinelPreserved,
    };
    const ok = steps.planOk && steps.baseInstallOk && steps.baseStatusVersion === '0.3.14'
      && steps.upgradeOk && steps.upgradedVersion === '0.3.15' && steps.upgradedManifestVersion === '0.3.15'
      && steps.backupExistsAfterUpgrade && steps.backupOutsideDiscovery
      && steps.rollbackOk && steps.rollbackRestoredVersion === '0.3.14'
      && steps.rolledBackVersion === '0.3.14' && steps.rolledBackManifestVersion === '0.3.14'
      && steps.finalUpgradeOk && steps.finalVersion === '0.3.15' && steps.finalManifestVersion === '0.3.15'
      && steps.hostLoad?.ok === true
      && steps.uninstallOk && steps.statusAfterUninstall === 'NOT_INSTALLED' && targetRemoved && sentinelPreserved;
    return {
      ok,
      host,
      agentDirLabel: opts.label,
      steps,
      raw: {
        planBlockers: plan.json?.blockers ?? null,
        baseInstallStatus: baseInstall.json?.status ?? null,
        upgradeFrom: upgrade.json?.fromVersion ?? null,
        backupPath: path.relative(agentDir, backupDir),
      },
    };
  }

  {
    const home = path.join(lab, 'pi-home');
    const agentDir = path.join(home, '.pi', 'agent');
    results.pi = {
      ...(await lifecycle('pi', home, agentDir, {
        label: 'pi-home/.pi/agent',
        targetDir: path.join(agentDir, 'extensions', 'deepstack-pi'),
        backupDir: path.join(agentDir, '.deepstack-pi.previous'),
        forceRemove: true,
        legacyPiInstall: true,
        probe: (dir) => piHostProbe(dir, work),
      })),
      hostVersion: packageVersionNear(PI_BIN) || 'unknown',
    };
  }
  {
    const home = path.join(lab, 'web-home');
    const agentDir = path.join(home, '.pi', 'agent');
    results.piWeb = {
      ...(await lifecycle('pi-web', home, agentDir, {
        label: 'web-home/.pi/agent',
        targetDir: path.join(agentDir, 'extensions', 'deepstack-pi'),
        backupDir: path.join(agentDir, '.deepstack-pi.previous'),
        forceRemove: true,
        legacyPiInstall: true,
        probe: (dir) => piwebHostProbe(dir, work),
      })),
      hostVersion: packageVersionNear(PIWEB_BIN) || 'unknown',
    };
  }
  const mcodeBin = findMcodeBin();
  if (!mcodeBin) {
    results.mcode = { ok: false, result: 'BLOCKED', reason: 'mcode-binary-missing' };
  } else {
    const mcodeVersion = String(run(mcodeBin, ['--version'], { timeout: 15000 }).stdout || '').trim().split(/\r?\n/).pop() || 'unknown';
    const home = path.join(lab, 'mcode-home');
    const agentDir = path.join(home, '.minimax');
    const r = await lifecycle('minimax-code', home, agentDir, {
      label: 'mcode-home/.minimax',
      targetDir: path.join(agentDir, 'plugins', 'deepstack'),
      backupDir: path.join(agentDir, '.deepstack.previous'),
      allowUserProfile: true,
      forceRemove: false,
      probe: () => mcodeHostProbe(mcodeBin, home, work),
    });
    results.mcode = { ...r, hostVersion: mcodeVersion, binaryProvided: Boolean(process.env.MCODE_BIN) || mcodeBin.includes('deepstack-r2-mcode') };
  }

  const cleanAfter = mustRun('git', ['status', '--porcelain'], { cwd: ROOT }).stdout.trim() === '';
  const allTargetsOk = results.pi?.ok === true && results.piWeb?.ok === true && results.mcode?.ok === true;
  const evidence = {
    schema: 1,
    stage: 'R5',
    kind: 'release-artifact-three-host-install',
    observedAt: new Date().toISOString(),
    candidateSha: head,
    candidateTree: tree,
    workingTreeClean: cleanBefore && cleanAfter,
    baselineCommit: BASELINE,
    artifact: candidateArtifact,
    baselineArtifact: { filename: basePack.filename, bytes: basePack.bytes, sha256: basePack.sha256 },
    candidateCheckPlugin: { exit: checkPluginInCand.status, output: String(checkPluginInCand.stdout || '').trim().slice(0, 300) },
    hostPlatform: process.platform + ' ' + process.arch + ', Node ' + process.version,
    hosts: results,
    result: allTargetsOk ? 'PASS' : 'FAIL',
    ok: allTargetsOk,
    residual: [
      'Artifact is a local release candidate tarball built from the exact clean commit; npm publish/GitHub Release remain unauthorized and unpublished.',
      'Host load probes are deterministic command/skill/plugin discovery (Pi CLI RPC get_commands, Pi-Web get_commands+/api/skills, MCode CLI plugin list --json); real model turns were exercised in R2/R4 evidence and not repeated here.',
      'Upgrade/rollback uses actual 0.3.14 baseline tarball built from commit 9322223 and the 0.3.15 candidate artifact in isolated profiles; no host production profile was touched.',
    ],
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: evidence.ok, result: evidence.result, out: outPath, artifact: candidateArtifact, hosts: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { ok: v.ok, result: v.result || null, reason: v.reason || null }])) }, null, 2));
  if (!evidence.ok) process.exitCode = 1;
} finally {
  fs.rmSync(lab, { recursive: true, force: true });
}
