#!/usr/bin/env node
/**
 * v0.3.15 R2 real-host smoke (Pi CLI / Pi-Web / MCode CLI availability).
 *
 * Evidence levels:
 *   - Pi CLI and Pi-Web are real host processes installed through the unified CLI into isolated
 *     agent dirs; no ~/.pi or ~/.minimax profile is mutated.
 *   - The model turn uses the host's own configured local gateway profile (auth copied read-only
 *     into the isolated profile; no credential is logged).
 *   - MCode CLI is only detected; absent binary is recorded BLOCKED, never simulated.
 *
 * Usage: node docs/evidence/v0.3.15/run-r2-host-smoke.mjs [--out <json>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
const CLI = path.join(ROOT, 'scripts', 'deepstack.mjs');
const PI_BIN = process.env.PI_BIN || path.join(os.homedir(), '.local', 'bin', 'pi');
const PIWEB_BIN = process.env.PIWEB_BIN || ['/opt/homebrew/bin/pi-web', '/usr/local/bin/pi-web'].find((p) => fs.existsSync(p)) || 'pi-web';
const PI_PROVIDER = process.env.PI_PROBE_PROVIDER || 'magpie';
const PI_MODEL = process.env.PI_PROBE_MODEL || 'group/gm';

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', shell: false, timeout: 180_000, ...options });
}
function parseJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}
function cli(args) {
  const res = run(process.execPath, [CLI, ...args, '--compact'], { cwd: ROOT });
  return { exit: res.status, json: parseJson(res.stdout), stderr: String(res.stderr || '').slice(0, 500) };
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
function initWorkRepo(work, { advisorMode = null } = {}) {
  run('git', ['init', '-q'], { cwd: work });
  run('git', ['config', 'user.email', 'smoke@example.invalid'], { cwd: work });
  run('git', ['config', 'user.name', 'smoke'], { cwd: work });
  fs.writeFileSync(path.join(work, 'README.md'), '# r2 host smoke\n', 'utf8');
  if (advisorMode) {
    fs.writeFileSync(path.join(work, 'deepstack.config.json'), JSON.stringify({ advisor: { mode: advisorMode } }) + '\n', 'utf8');
  }
  run('git', ['add', '.'], { cwd: work });
  run('git', ['commit', '-qm', 'init'], { cwd: work });
}
function seedModelProfile(agentDir) {
  const src = path.join(os.homedir(), '.pi', 'agent');
  const auth = path.join(src, 'auth.json');
  const models = path.join(src, 'models.json');
  if (!fs.existsSync(auth) || !fs.existsSync(models)) return false;
  fs.copyFileSync(auth, path.join(agentDir, 'auth.json'));
  fs.copyFileSync(models, path.join(agentDir, 'models.json'));
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [] }) + '\n', 'utf8');
  return true;
}
function pkgVersion(pkgJson) {
  try { return JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version; } catch { return 'unknown'; }
}

async function piCliRpcTurn(agentDir, work, lines) {
  const proc = spawn(PI_BIN, [
    '--mode', 'rpc', '--agent-dir', agentDir, '--offline', '--no-session',
    '--no-tools', '--thinking', 'off', '--provider', PI_PROVIDER, '--model', PI_MODEL,
  ], {
    cwd: work,
    env: { ...process.env, HOME: path.dirname(agentDir), PI_CODING_AGENT_DIR: agentDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });
  let buf = '';
  let stderr = '';
  proc.stderr.on('data', (d) => { if (stderr.length < 2000) stderr += d.toString('utf8'); });
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(line);
    }
  });
  const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
  const waitFor = async (pred, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  const stateFile = path.join(work, '.git', 'deepstack', 'advisor-v2-state.json');
  const registryFile = path.join(work, '.git', 'deepstack', 'bridge-requests.json');
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
  };
  // The external advisor identity is not a separate model process in this smoke: the script acts
  // as the answering registry client (scripted no-concerns answer) so the real host hook path
  // (request -> pause -> answer -> finalGate) is exercised end to end.
  const answerTimer = setInterval(() => {
    try {
      const reg = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      let changed = false;
      for (const item of reg.requests || []) {
        if (!item || item.status !== 'PENDING_ADVISOR') continue;
        if (!String(item.executionKind || '').startsWith('advisor-v2-')) continue;
        item.status = 'ANSWERED';
        item.recommendation = 'no material concerns (scripted host-smoke advisor answer)';
        item.risks = [];
        item.verifications = [];
        item.adopted = null;
        item.answeredAt = new Date().toISOString();
        changed = true;
      }
      if (changed) fs.writeFileSync(registryFile, JSON.stringify(reg, null, 2) + '\n', 'utf8');
    } catch { /* registry not created yet or transient */ }
  }, 100);
  send({ id: 's0', type: 'get_state' });
  await waitFor(() => lines.some((l) => l.includes('"id":"s0"')), 20_000);
  const hostSessionId = parseJson(lines.find((l) => l.includes('"id":"s0"')))?.data?.sessionId || null;
  // Bind the task/attempt/session record the same way a real controller would, so advisor
  // requests pass the locked binding verification in the host extension.
  const dsDir = path.join(work, '.git', 'deepstack');
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'bridge-session.json'), JSON.stringify({
    schema: 1, status: 'CONNECTED', taskId: 'task-r2-smoke', attempt: 1, sessionRef: hostSessionId,
  }, null, 2) + '\n', 'utf8');
  send({ id: 'c1', type: 'get_commands' });
  await waitFor(() => lines.some((l) => l.includes('"id":"c1"')), 20_000);
  const commands = parseJson(lines.find((l) => l.includes('"id":"c1"')))?.data?.commands ?? [];
  send({ id: 'p1', type: 'prompt', message: 'Reply with exactly OK' });
  await waitFor(() => lines.some((l) => l.includes('"id":"p1"')), 20_000);
  const turn1 = await waitFor(() => {
    const s = readState();
    return (s?.totalSteps ?? 0) >= 1 && s?.finalGate?.status === 'CLEARED';
  }, 180_000);
  const state1 = readState();
  send({ id: 'p2', type: 'prompt', message: 'Reply with exactly OK again' });
  await waitFor(() => lines.some((l) => l.includes('"id":"p2"')), 20_000);
  const turn2 = await waitFor(() => {
    const s = readState();
    return (s?.turnId ?? 0) >= 2 && (s?.totalSteps ?? 0) >= 2 && s?.finalGate?.status === 'CLEARED';
  }, 180_000);
  const state2 = readState();
  clearInterval(answerTimer);
  const assistantEvents = lines
    .map((l) => parseJson(l))
    .filter((m) => m && m.type === 'message_end' && m.message?.role === 'assistant').length;
  const agentEndEvents = lines
    .map((l) => parseJson(l))
    .filter((m) => m && m.type === 'agent_end').length;
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 2000); });
  return {
    commands: {
      extension: commands.filter((c) => c.source === 'extension' && String(c.sourceInfo?.path || '').startsWith(path.join(agentDir, 'extensions'))).map((c) => c.name).sort(),
      skills: commands.filter((c) => c.source === 'skill').map((c) => c.name).sort(),
    },
    turn1Observed: turn1,
    turn2Observed: turn2,
    assistantMessageEvents: assistantEvents,
    agentEndEvents,
    state1: state1 ? {
      schema: state1.schema, mode: state1.mode, owner: state1.owner, turnId: state1.turnId,
      stepsThisTurn: state1.stepsThisTurn, totalSteps: state1.totalSteps, callsThisTurn: state1.callsThisTurn,
      finalGate: state1.finalGate?.status || null, finalGateReason: state1.finalGate?.reason || null,
      lastOutcomeStatus: state1.lastOutcome?.status || null, lastFailureReason: state1.lastOutcome?.failureReason || null,
    } : null,
    state2: state2 ? {
      schema: state2.schema, mode: state2.mode, owner: state2.owner, turnId: state2.turnId,
      stepsThisTurn: state2.stepsThisTurn, totalSteps: state2.totalSteps, callsThisTurn: state2.callsThisTurn,
      finalGate: state2.finalGate?.status || null, finalGateReason: state2.finalGate?.reason || null,
      lastOutcomeStatus: state2.lastOutcome?.status || null, lastFailureReason: state2.lastOutcome?.failureReason || null,
    } : null,
    newTurnReset: Boolean(state1 && state2 && state1.turnId !== state2.turnId && state2.stepsThisTurn === 1 && state2.totalSteps === 2),
    finalReviewCleared: Boolean(state1?.finalGate?.status === 'CLEARED' && state2?.finalGate?.status === 'CLEARED'),
    advisorAnswerSource: 'scripted registry answer by smoke script (not a separate advisor model call)',
    stderr: stderr.slice(0, 500),
  };
}

async function piwebSmoke(agentDir, work) {
  const port = await getFreePort();
  const base = 'http://127.0.0.1:' + port;
  let logs = '';
  const proc = spawn(PIWEB_BIN, ['--hostname', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd: work,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WEB_ALLOW_NO_AUTH: '1', PI_WEB_SKIP_VERSION_CHECK: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  proc.stdout.on('data', (d) => { if (logs.length < 8000) logs += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { if (logs.length < 8000) logs += d.toString('utf8'); });
  try {
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try { const r = await fetch(base + '/api/sessions'); if (r.ok) { ready = true; break; } } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) return { ready: false, logs: logs.slice(0, 1000) };
    const res = await fetch(base + '/api/agent/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: work, type: 'get_commands' }),
    });
    const payload = await res.json();
    const commands = payload?.data?.commands ?? [];
    const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    const extension = commands
      .filter((c) => c.source === 'extension' && String(c.sourceInfo?.path || '').startsWith(targetDir))
      .map((c) => c.name).sort();
    const skillCommands = commands.filter((c) => c.source === 'skill').map((c) => c.name).sort();
    const skillsPayload = await (await fetch(base + '/api/skills?cwd=' + encodeURIComponent(work))).json().catch(() => null);
    const skills = Array.isArray(skillsPayload?.skills) ? skillsPayload.skills : [];
    const deepstack = skills.find((s) => s.name === 'deepstack') || null;
    let skillContentOk = false;
    if (deepstack?.filePath) {
      const contentPayload = await (await fetch(base + '/api/skills/content?cwd=' + encodeURIComponent(work) + '&filePath=' + encodeURIComponent(deepstack.filePath))).json().catch(() => null);
      skillContentOk = String(contentPayload?.content || '').startsWith('---\nname: deepstack');
    }
    return {
      ready: true,
      commandsOk: Boolean(payload?.success),
      extensionCommands: extension,
      skillCommandCount: skillCommands.length,
      deepstackSkillCommand: skillCommands.includes('skill:deepstack'),
      skills: {
        count: skills.length,
        deepstackFilePath: deepstack?.filePath || null,
        fromAgentDir: Boolean(deepstack?.filePath && deepstack.filePath.startsWith(path.join(agentDir, 'skills'))),
        skillContentOk,
      },
    };
  } finally {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 1500); });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') outPath = path.resolve(argv[++i] ?? '');
    else throw new Error('unknown argument: ' + argv[i]);
  }
  const head = run('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).stdout.trim();
  const tree = run('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT }).stdout.trim();
  const piVersion = pkgVersion(path.join(os.homedir(), '.local/lib/node_modules/@earendil-works/pi-coding-agent/package.json'));
  const piWebVersion = String(run(PIWEB_BIN, ['version']).stdout || '').trim().split(/\r?\n/).pop() || 'unknown';
  const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r2-host-'));
  try {
    // --- Pi CLI: unified CLI install into isolated profile, real host load + two real model turns
    const piAgent = path.join(lab, 'pi-agent');
    const piWork = path.join(lab, 'pi-work');
    fs.mkdirSync(piAgent, { recursive: true });
    fs.mkdirSync(piWork, { recursive: true });
    initWorkRepo(piWork, { advisorMode: 'bounded-auto' });
    const plan = cli(['plan', '--host', 'pi', '--agent-dir', piAgent, '--source-root', ROOT]);
    const install = cli(['install', '--host', 'pi', '--agent-dir', piAgent, '--source-root', ROOT, '--apply']);
    const statusBefore = cli(['status', '--host', 'pi', '--agent-dir', piAgent]);
    const seeded = seedModelProfile(piAgent);
    const lines = [];
    const piHost = seeded
      ? await piCliRpcTurn(piAgent, piWork, lines)
      : { skipped: 'no local Pi model profile to copy read-only' };
    const statusAfter = cli(['status', '--host', 'pi', '--agent-dir', piAgent]);
    const agentSkillsStaged = fs.existsSync(path.join(piAgent, 'skills'))
      ? fs.readdirSync(path.join(piAgent, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).length
      : 0;
    const uninstall = cli(['uninstall', '--host', 'pi', '--agent-dir', piAgent, '--apply', '--force-remove']);
    const statusUninstalled = cli(['status', '--host', 'pi', '--agent-dir', piAgent]);
    const piResult = {
      hostVersion: piVersion,
      modelIdentity: `${PI_PROVIDER}/${PI_MODEL} via the Pi configured local profile`,
      advisorMode: 'bounded-auto',
      isolatedAgentDir: true,
      planOk: plan.json?.ok === true,
      installOk: install.json?.ok === true,
      statusInstalled: statusBefore.json?.status || null,
      agentSkillsStaged,
      host: piHost,
      statusAfterTurns: statusAfter.json?.status || null,
      uninstall: {
        ok: uninstall.json?.ok === true,
        removedSkills: uninstall.json?.agentResourcesCleaned?.removedSkills || [],
        targetRemoved: !fs.existsSync(path.join(piAgent, 'extensions', 'deepstack-pi')),
        agentSkillRemoved: !fs.existsSync(path.join(piAgent, 'skills', 'deepstack')),
        statusAfter: statusUninstalled.json?.status || null,
      },
    };

    // --- Pi-Web: unified CLI install into a second isolated profile, real Pi-Web host discovery
    const webAgent = path.join(lab, 'web-agent');
    const webWork = path.join(lab, 'web-work');
    fs.mkdirSync(webAgent, { recursive: true });
    fs.mkdirSync(webWork, { recursive: true });
    initWorkRepo(webWork);
    const webInstall = cli(['install', '--host', 'pi-web', '--agent-dir', webAgent, '--source-root', ROOT, '--apply']);
    const statusWeb = cli(['status', '--host', 'pi-web', '--agent-dir', webAgent]);
    const statusPiShared = cli(['status', '--host', 'pi', '--agent-dir', webAgent]);
    const webHost = await piwebSmoke(webAgent, webWork);
    if (webHost?.skills?.deepstackFilePath) {
      webHost.skills.deepstackFilePath = webHost.skills.deepstackFilePath.split(lab).join('<lab>');
    }
    const webUninstall = cli(['uninstall', '--host', 'pi-web', '--agent-dir', webAgent, '--apply', '--force-remove']);
    const piWebResult = {
      hostVersion: piWebVersion,
      installOk: webInstall.json?.ok === true,
      status: statusWeb.json?.status || null,
      sharedProfileStatusForPi: statusPiShared.json?.status || null,
      profileDedup: statusPiShared.json?.targetDir === statusWeb.json?.targetDir,
      host: webHost,
      uninstall: {
        ok: webUninstall.json?.ok === true,
        targetRemoved: !fs.existsSync(path.join(webAgent, 'extensions', 'deepstack-pi')),
        agentSkillRemoved: !fs.existsSync(path.join(webAgent, 'skills', 'deepstack')),
      },
    };

    // --- MCode CLI availability (no simulation or Desktop substitution)
    const mcodeBinaries = {};
    for (const name of ['minimax', 'minimax-code', 'mcode']) {
      const found = run('which', [name], { timeout: 5000 });
      mcodeBinaries[name] = found.status === 0 ? String(found.stdout || '').trim() : null;
    }
    const mcodeCli = {
      result: Object.values(mcodeBinaries).some(Boolean) ? 'AVAILABLE_UNVERIFIED' : 'BLOCKED',
      binaries: mcodeBinaries,
      note: Object.values(mcodeBinaries).some(Boolean)
        ? 'MCode CLI binary found; native install/runtime/Goal tests were not executed by this script.'
        : 'No minimax/minimax-code/mcode CLI binary on this macOS host (Desktop app only); MCode CLI install/runtime/Goal/Skills/MCP/Headless evidence cannot be produced here.',
    };

    const piFamilyOk = piResult.planOk && piResult.installOk && piResult.host?.commands?.skills?.length === 14
      && piResult.host?.newTurnReset === true && piResult.host?.finalReviewCleared === true
      && piWebResult.host?.ready === true && piWebResult.host?.skills?.count === 14
      && piWebResult.host?.skills?.fromAgentDir === true;
    const mcodeExecuted = mcodeCli.result === 'PASS';
    const evidence = {
      schema: 1,
      recordedAt: new Date().toISOString(),
      candidate: { sha: head, tree },
      hostPlatform: process.platform + ' ' + os.arch() + ', node ' + process.version,
      piCli: piResult,
      piWeb: piWebResult,
      mcodeCli,
      piFamilyOk,
      r2Gate: mcodeExecuted && piFamilyOk ? 'PASS' : 'BLOCKED',
      blockedReasons: mcodeExecuted ? [] : ['mcode-cli-unavailable'],
      // ok is deliberately false while any required R2 host (MCode CLI) is BLOCKED.
      ok: piFamilyOk && mcodeExecuted,
    };
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.ok) process.exitCode = 1;
  } finally {
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('R2 HOST SMOKE FAILED: ' + error.message);
  process.exitCode = 1;
});
