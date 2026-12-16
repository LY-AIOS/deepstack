#!/usr/bin/env node
/**
 * v0.3.15 R2 real-host smoke (Pi CLI / Pi-Web / MCode CLI availability).
 *
 * Evidence levels:
 *   - Pi CLI and Pi-Web are real host processes installed through the unified CLI into isolated
 *     agent dirs; no ~/.pi or ~/.minimax profile is mutated.
 *   - The model turn uses the host's own configured local gateway profile (auth copied read-only
 *     into the isolated profile; no credential is logged).
 *   - MCode CLI is exercised when a released CLI binary is supplied (MCODE_BIN or PATH/default
 *     install path) in an isolated HOME profile with a local model provider; a placeholder
 *     MiniMax API key only unlocks the CLI login gate and never makes a MiniMax account call.
 *     Absent binary is recorded BLOCKED, never simulated.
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
const MCODE_PROBE_BASE_URL = process.env.MCODE_PROBE_BASE_URL || 'http://127.0.0.1:3425/v1';
const MCODE_PROBE_MODEL = process.env.MCODE_PROBE_MODEL || 'group/gm';
const MCODE_MODEL_REF = `custom_provider:magpie/${MCODE_PROBE_MODEL}`;

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', shell: false, timeout: 180_000, ...options });
}
function parseJson(text) {
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}
function cli(args, options = {}) {
  const res = run(process.execPath, [CLI, ...args, '--compact'], { cwd: ROOT, ...options });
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


function findMcodeBin() {
  const candidates = [];
  if (process.env.MCODE_BIN) candidates.push(process.env.MCODE_BIN);
  for (const name of ['minimax', 'minimax-code', 'mcode']) {
    const found = run('which', [name], { timeout: 5000 });
    if (found.status === 0 && String(found.stdout || '').trim()) candidates.push(String(found.stdout).trim());
  }
  candidates.push(path.join(os.homedir(), '.minimax-code', 'bin', 'mcode'));
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function cloneSource(lab, version) {
  const dir = path.join(lab, `source-${version}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['skills', 'docs', 'evals', 'lib', 'adapters', 'scripts', 'extensions']) {
    fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  }
  for (const file of ['package.json', 'plugin.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  const bump = (rel) => {
    const p = path.join(dir, rel);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.version = version;
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
  };
  for (const rel of [
    'package.json',
    'plugin.json',
    'extensions/deepstack-pi/package.json',
    'adapters/minimax-code/deepstack-console/.minimax-plugin/plugin.json',
    'adapters/minimax-code/deepstack-console/package.json',
  ]) bump(rel);
  return dir;
}

function mcodeEnv(home, extra = {}) {
  return { ...process.env, HOME: home, MAGPIE_API_KEY: 'local', MCODE_PROVIDER_API_KEY: 'local', ...extra };
}

function mcodeRun(bin, home, args, options = {}) {
  return run(bin, args, { encoding: 'utf8', timeout: 120000, ...options, env: mcodeEnv(home, options.env || {}) });
}

function mcodeExec(bin, home, cwd, prompt, { permission = 'off', maxSteps = 1, extraArgs = [], env = {}, timeout = 150000 } = {}) {
  const args = [
    'exec', '--model', MCODE_MODEL_REF, '--cwd', cwd, '--permission', permission,
    '--timeout', '120s', '--max-steps', String(maxSteps), '--output-format', 'json', ...extraArgs, prompt,
  ];
  const res = mcodeRun(bin, home, args, { cwd, env, timeout });
  const json = parseJson(res.stdout);
  return {
    exit: res.status,
    status: json?.status ?? null,
    output: typeof json?.output === 'string' ? json.output : '',
    sessionId: json?.sessionId ?? null,
    model: json?.model ? { providerId: json.model.providerId ?? null, modelId: json.model.modelId ?? null } : null,
    stderr: String(res.stderr || '').slice(0, 500),
  };
}

function mcodePluginList(bin, home, cwd) {
  const res = mcodeRun(bin, home, ['plugin', 'list', '--json'], { cwd, timeout: 30000 });
  const json = parseJson(res.stdout);
  const installed = Array.isArray(json?.installed) ? json.installed : [];
  const plugin = installed.find((item) => item && (item.pluginId === 'deepstack-console@local' || item.name === 'deepstack-console')) || null;
  return {
    exit: res.status,
    plugin: plugin ? {
      pluginId: plugin.pluginId ?? null,
      version: plugin.version ?? null,
      enabled: plugin.enabled === true,
      skillCount: plugin.capabilities?.skillCount ?? null,
      mcpServerCount: plugin.capabilities?.mcpServerCount ?? null,
    } : null,
    installedCount: installed.length,
  };
}

function stopChild(proc) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try { proc.kill('SIGTERM'); } catch { finish(); }
    setTimeout(finish, 1500);
  });
}

async function fetchJsonWithTimeout(url, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { signal: ac.signal });
    return { ok: res.ok, json: await res.json().catch(() => null) };
  } catch {
    return { ok: false, json: null };
  } finally {
    clearTimeout(timer);
  }
}

async function withAcpSession(bin, home, cwd, fn) {
  const proc = spawn(bin, ['acp'], { cwd, env: mcodeEnv(home), stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = parseJson(line);
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const holder = pending.get(msg.id);
        pending.delete(msg.id);
        holder(msg);
      }
    }
  });
  proc.stderr.on('data', () => { /* ACP logs are not evidence */ });
  const req = (method, params, timeoutMs = 30000) => new Promise((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); resolve({ timeout: true }); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    if (!proc.stdin.writable) { clearTimeout(timer); resolve({ stdinClosed: true }); return; }
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    return await fn(req);
  } finally {
    await stopChild(proc);
  }
}

async function mcodeGoalRecovery(bin, home, cwd) {
  const objective = 'DeepStack R2 MCode ACP goal recovery smoke';
  const first = await withAcpSession(bin, home, cwd, async (req) => {
    const init = await req('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const createdSession = await req('session/new', { cwd, mcpServers: [] });
    const sessionId = createdSession.result?.sessionId || null;
    if (!sessionId) return { initOk: Boolean(init.result), sessionId: null };
    const before = await req('mcode/session/goal/get', { sessionId });
    const create = await req('mcode/session/goal/create', { sessionId, objective });
    const after = await req('mcode/session/goal/get', { sessionId });
    return {
      initOk: Boolean(init.result),
      agentVersion: init.result?.agentInfo?.version || null,
      sessionId,
      goalNullBeforeCreate: before.result?.goal === null,
      createdGoal: create.result?.goal || null,
      readBackGoal: after.result?.goal || null,
      createError: create.error || null,
    };
  });
  if (!first.sessionId || !first.createdGoal) return { ok: false, stage: 'create', first };
  const second = await withAcpSession(bin, home, cwd, async (req) => {
    const init = await req('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const load = await req('session/load', { sessionId: first.sessionId, cwd, mcpServers: [] });
    const goal = await req('mcode/session/goal/get', { sessionId: first.sessionId });
    return {
      initOk: Boolean(init.result),
      loadOk: !load.error && !load.timeout,
      loadError: load.error || null,
      goal: goal.result?.goal || null,
    };
  });
  const recovered = second.goal;
  const persisted = Boolean(
    recovered
      && recovered.goalId === first.createdGoal.goalId
      && recovered.status === first.createdGoal.status
      && recovered.objective === objective,
  );
  return {
    ok: first.initOk === true && first.goalNullBeforeCreate === true && persisted && second.loadOk === true,
    agentVersion: first.agentVersion,
    sessionId: first.sessionId,
    goalId: first.createdGoal.goalId || null,
    status: first.createdGoal.status || null,
    objective: recovered?.objective || objective,
    readBackBeforeRestart: Boolean(first.readBackGoal && first.readBackGoal.goalId === first.createdGoal.goalId),
    loadOkAfterRestart: second.loadOk === true,
    persistedAfterRestart: persisted,
    recoveredGoal: recovered ? { goalId: recovered.goalId, status: recovered.status, objective: recovered.objective } : null,
  };
}

async function mcodeMcpSmoke(lab, bin, home, cwd, token) {
  const gwRepo = path.join(lab, 'mcode-gw');
  fs.mkdirSync(gwRepo, { recursive: true });
  initWorkRepo(gwRepo);
  const port = await getFreePort();
  const configPath = path.join(lab, 'mcode-gw-config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    schema: 1,
    repoRoot: gwRepo,
    port,
    piWebBaseUrl: 'http://127.0.0.1:8787',
    environment: 'isolated-experimental-lab',
    clients: [{ token, clientId: 'mcode-1', hostId: 'mcode-cli', role: 'Worker' }],
    grants: [{ id: 'gWorker', clientId: 'mcode-1', role: 'Worker', repo: gwRepo, allowedTools: ['project_query'] }],
  }, null, 2) + '\n', 'utf8');
  let logs = '';
  const proc = spawn(process.execPath, [path.join(ROOT, 'adapters', 'mcp-bridge', 'serve-gateway.mjs'), '--config', configPath], {
    cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
  });
  proc.stdout.on('data', (d) => { if (logs.length < 4000) logs += d.toString('utf8'); });
  proc.stderr.on('data', (d) => { if (logs.length < 4000) logs += d.toString('utf8'); });
  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      if (logs.includes('已监听')) { ready = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) return { ok: false, gatewayReady: false, error: 'gateway-not-ready' };
    const prompt = 'Call the deepstack-bridge MCP tool project_query exactly once with arguments {"requestId":"r2-mcode-smoke","authorization":{"grantId":"gWorker"}}. Do not use run_code. Reply with the tool\'s raw JSON result verbatim.';
    const res = mcodeRun(bin, home, [
      'exec', '--no-ptc', '--model', MCODE_MODEL_REF, '--cwd', cwd, '--permission', 'smart',
      '--timeout', '120s', '--max-steps', '6', '--output-format', 'stream-json', prompt,
    ], {
      cwd, timeout: 180000,
      env: {
        DEEPSTACK_BRIDGE_URL: 'http://127.0.0.1:' + port,
        DEEPSTACK_BRIDGE_TOKEN: token,
        DEEPSTACK_BRIDGE_GRANT_ID: 'gWorker',
        DEEPSTACK_BRIDGE_CLIENT_ID: 'mcode-1',
        DEEPSTACK_BRIDGE_HOST_ID: 'mcode-cli',
      },
    });
    const events = String(res.stdout || '').split('\n').map((line) => parseJson(line)).filter(Boolean);
    let call = null;
    let execStatus = null;
    for (const ev of events) {
      if (ev.type === 'exec.completed') execStatus = ev.result?.status ?? null;
      if (ev.type !== 'item.completed') continue;
      const item = ev.item || {};
      if (item.type === 'tool_call' && item.toolCall?.name === 'mcp__deepstack-bridge__project_query') {
        const text = item.toolCall?.output?.content?.find?.((c) => c?.type === 'text')?.text || '';
        call = { name: item.toolCall.name, input: item.toolCall.input || null, result: parseJson(text) };
      }
    }
    return {
      ok: call?.result?.ok === true && call?.result?.lease?.status === 'UNLOCKED',
      gatewayReady: true,
      execExit: res.status,
      execStatus,
      toolCall: call ? { name: call.name, input: call.input } : null,
      projectQuery: call?.result ? {
        ok: call.result.ok === true,
        httpStatus: call.result.httpStatus ?? null,
        leaseStatus: call.result.lease?.status ?? null,
        supportedToolsCount: Array.isArray(call.result.supportedTools) ? call.result.supportedTools.length : null,
      } : null,
    };
  } finally {
    await stopChild(proc);
  }
}

async function mcodeCliSmoke(bin, lab, managedSource) {
  const home = path.join(lab, 'mcode-home');
  const agentDir = path.join(home, '.minimax');
  const work = path.join(lab, 'mcode-work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  initWorkRepo(work);
  const versionRes = mcodeRun(bin, home, ['--version'], { cwd: work, timeout: 15000 });
  const hostVersion = String(versionRes.stdout || '').trim().split(/\r?\n/).pop() || 'unknown';
  const gateway = await fetchJsonWithTimeout(MCODE_PROBE_BASE_URL.replace(/\/$/, '') + '/models', 5000);
  if (!gateway.ok) {
    return {
      result: 'BLOCKED', hostVersion, reason: 'local-model-gateway-unavailable',
      modelIdentity: MCODE_MODEL_REF, isolatedProfile: true,
    };
  }
  const providerAdd = mcodeRun(bin, home, [
    'provider', 'add', '--name', 'magpie', '--base-url', MCODE_PROBE_BASE_URL,
    '--api-format', 'openai-completions', '--model', MCODE_PROBE_MODEL, '--api-key-env', 'MAGPIE_API_KEY',
  ], { cwd: work, timeout: 30000 });
  const keySelect = mcodeRun(bin, home, ['provider', 'set-minimax-key', '--api-key-env', 'MCODE_PROVIDER_API_KEY'], { cwd: work, timeout: 30000 });
  const installEnv = { ...process.env, HOME: home };
  const plan = cli(['plan', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', ROOT, '--allow-user-profile'], { env: installEnv });
  const install = cli(['install', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', ROOT, '--allow-user-profile', '--apply'], { env: installEnv });
  const targetDir = path.join(agentDir, 'plugins', 'deepstack');
  const listAfterInstall = mcodePluginList(bin, home, work);
  const skillsDir = path.join(targetDir, 'skills');
  const stagedSkillsOnDisk = fs.existsSync(skillsDir)
    ? fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))).length
    : 0;

  const headless = mcodeExec(bin, home, work, 'Reply with exactly OK', { permission: 'off', maxSteps: 1 });
  const skillProbe = mcodeExec(bin, home, work, '/deepstack 只做路由探针：只返回路由字段，不要执行或修改任何内容。', { permission: 'smart', maxSteps: 10 });
  const routerFields = ['路由器状态', '路由', '模型策略', '降级', '可用模型'];
  const skillProbeOk = skillProbe.status === 'succeeded' && routerFields.every((field) => skillProbe.output.includes(field));

  const sessionWork = path.join(lab, 'mcode-session-work');
  fs.mkdirSync(sessionWork, { recursive: true });
  initWorkRepo(sessionWork);
  const token = 'ALPHA-7419';
  const turn1 = mcodeExec(bin, home, sessionWork, `Remember this token for later: ${token}. Reply with exactly STORED.`, { permission: 'off', maxSteps: 1 });
  let turn2 = { status: null, output: '', sessionId: null };
  if (turn1.sessionId) {
    const res = mcodeRun(bin, home, [
      'exec', '--session', turn1.sessionId, '--model', MCODE_MODEL_REF, '--cwd', sessionWork,
      '--permission', 'off', '--timeout', '120s', '--max-steps', '1', '--output-format', 'json',
      'Reply with only the token I asked you to remember.',
    ], { cwd: sessionWork, timeout: 150000 });
    const json = parseJson(res.stdout);
    turn2 = { status: json?.status ?? null, output: typeof json?.output === 'string' ? json.output : '', sessionId: json?.sessionId ?? null };
  }
  const sessionRecovery = {
    ok: turn1.status === 'succeeded' && turn2.status === 'succeeded' && turn2.output.includes(token),
    sessionId: turn1.sessionId,
    firstOutput: turn1.output.trim().slice(0, 80),
    recalledToken: turn2.output.trim().slice(0, 80),
    statusAfterResume: turn2.status,
  };

  const mcp = await mcodeMcpSmoke(lab, bin, home, work, crypto.randomBytes(24).toString('hex'));

  const goalWork = path.join(lab, 'mcode-goal-work');
  fs.mkdirSync(goalWork, { recursive: true });
  initWorkRepo(goalWork);
  let goalRecovery;
  try {
    goalRecovery = await mcodeGoalRecovery(bin, home, fs.realpathSync(goalWork));
  } catch (error) {
    goalRecovery = { ok: false, error: String(error?.message || error) };
  }

  const upgraded = cli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', managedSource, '--allow-user-profile', '--apply'], { env: installEnv });
  const listAfterUpgrade = mcodePluginList(bin, home, work);
  const rolledBack = cli(['rollback', '--host', 'minimax-code', '--agent-dir', agentDir, '--apply'], { env: installEnv });
  const listAfterRollback = mcodePluginList(bin, home, work);
  const uninstalled = cli(['uninstall', '--host', 'minimax-code', '--agent-dir', agentDir, '--apply'], { env: installEnv });
  const listAfterUninstall = mcodePluginList(bin, home, work);
  const statusAfterUninstall = cli(['status', '--host', 'minimax-code', '--agent-dir', agentDir], { env: installEnv });

  const installOk = plan.json?.ok === true && install.json?.ok === true;
  const nativeLoad = {
    installPlanOk: plan.json?.ok === true,
    installAppliedOk: install.json?.ok === true,
    stagedSkillsCount: install.json?.staged?.skillsCount ?? null,
    stagedDocsCount: install.json?.staged?.docsCount ?? null,
    skillsOnDisk: stagedSkillsOnDisk,
    pluginListAfterInstall: listAfterInstall,
  };
  const nativeLoadOk = installOk
    && stagedSkillsOnDisk === 14
    && install.json?.staged?.docsCount === 7
    && listAfterInstall.plugin?.enabled === true
    && listAfterInstall.plugin?.version === '0.3.14'
    && listAfterInstall.plugin?.skillCount === 14
    && listAfterInstall.plugin?.mcpServerCount === 1;
  const headlessOk = headless.status === 'succeeded' && /^OK\b/i.test(headless.output.trim());
  const lifecycle = {
    upgrade: { ok: upgraded.json?.ok === true, version: upgraded.json?.version ?? null, pluginVersionAfter: listAfterUpgrade.plugin?.version ?? null, pluginListAfter: listAfterUpgrade },
    rollback: { ok: rolledBack.json?.ok === true, restoredVersion: rolledBack.json?.restoredVersion ?? null, pluginVersionAfter: listAfterRollback.plugin?.version ?? null, pluginListAfter: listAfterRollback },
    uninstall: {
      ok: uninstalled.json?.ok === true,
      targetRemoved: !fs.existsSync(targetDir),
      pluginAfter: listAfterUninstall.plugin,
      statusAfter: statusAfterUninstall.json?.status ?? null,
    },
  };
  const lifecycleOk = lifecycle.upgrade.ok && lifecycle.upgrade.pluginVersionAfter === '0.3.15'
    && lifecycle.rollback.ok && lifecycle.rollback.pluginVersionAfter === '0.3.14'
    && lifecycle.uninstall.ok && lifecycle.uninstall.targetRemoved === true
    && lifecycle.uninstall.pluginAfter === null && lifecycle.uninstall.statusAfter === 'NOT_INSTALLED';
  const allOk = nativeLoadOk && headlessOk && skillProbeOk && sessionRecovery.ok && mcp.ok === true && goalRecovery.ok === true && lifecycleOk;
  return {
    result: allOk ? 'PASS' : 'FAIL',
    hostVersion,
    isolatedProfile: true,
    modelIdentity: `${MCODE_MODEL_REF} via local gateway ${MCODE_PROBE_BASE_URL} (placeholder MiniMax key only unlocks the CLI login gate; no MiniMax account call)`,
    providerConfigured: providerAdd.status === 0 && keySelect.status === 0,
    nativeLoad,
    headless: {
      ok: headlessOk,
      status: headless.status,
      output: headless.output.trim().slice(0, 80),
      sessionId: headless.sessionId,
      model: headless.model,
    },
    skills: {
      ok: skillProbeOk,
      pluginSkillCount: listAfterInstall.plugin?.skillCount ?? null,
      probeStatus: skillProbe.status,
      probeExit: skillProbe.exit,
      probeStderr: skillProbe.stderr || null,
      routerProbeOutput: skillProbe.output.trim().slice(0, 300),
      routerFieldsPresent: routerFields.filter((field) => skillProbe.output.includes(field)),
    },
    sessionRecovery,
    goalRecovery,
    mcp,
    lifecycle,
    lifecycleOk,
    profileDedup: 'single minimax-code plugin target (<agentDir>/plugins/deepstack); no shared Pi profile',
  };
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
    const source015 = cloneSource(lab, '0.3.15');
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
    const piUpgrade = cli(['upgrade', '--host', 'pi', '--agent-dir', piAgent, '--source-root', source015, '--apply']);
    const piStatusUpgraded = cli(['status', '--host', 'pi', '--agent-dir', piAgent]);
    const piBackupOutsideExtensions = fs.existsSync(path.join(piAgent, '.deepstack-pi.previous'))
      && !fs.existsSync(path.join(piAgent, 'extensions', '.deepstack-pi.previous'));
    const piRollback = cli(['rollback', '--host', 'pi', '--agent-dir', piAgent, '--apply']);
    const piStatusRolledBack = cli(['status', '--host', 'pi', '--agent-dir', piAgent]);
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
      upgradeRollback: {
        upgradeOk: piUpgrade.json?.ok === true,
        upgradedVersion: piStatusUpgraded.json?.version || null,
        upgradedStatus: piStatusUpgraded.json?.status || null,
        backupOutsideExtensions: piBackupOutsideExtensions,
        rollbackOk: piRollback.json?.ok === true,
        rolledBackVersion: piStatusRolledBack.json?.version || null,
        rolledBackStatus: piStatusRolledBack.json?.status || null,
      },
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

    // --- MCode CLI: released artifact, native plugin load, Skills/MCP, Headless, recovery, lifecycle
    // (no simulation or Desktop substitution; isolated HOME/profile only)
    const mcodeBinaries = {};
    for (const name of ['minimax', 'minimax-code', 'mcode']) {
      const found = run('which', [name], { timeout: 5000 });
      mcodeBinaries[name] = found.status === 0 ? String(found.stdout || '').trim() : null;
    }
    const mcodeBin = findMcodeBin();
    let mcodeCli;
    if (!mcodeBin) {
      mcodeCli = {
        result: 'BLOCKED',
        binaries: mcodeBinaries,
        note: 'No minimax/minimax-code/mcode CLI binary found (MCODE_BIN/PATH/default install path); MCode CLI install/runtime/Goal/Skills/MCP/Headless evidence cannot be produced here.',
      };
    } else {
      try {
        mcodeCli = { ...(await mcodeCliSmoke(mcodeBin, lab, source015)), binaries: mcodeBinaries, binaryProvidedViaEnv: Boolean(process.env.MCODE_BIN) };
      } catch (error) {
        mcodeCli = { result: 'FAIL', binaries: mcodeBinaries, error: String(error?.message || error).slice(0, 500) };
      }
    }

    const piFamilyOk = piResult.planOk && piResult.installOk && piResult.host?.commands?.skills?.length === 14
      && piResult.host?.newTurnReset === true && piResult.host?.finalReviewCleared === true
      && piResult.upgradeRollback?.upgradeOk === true && piResult.upgradeRollback?.upgradedVersion === '0.3.15'
      && piResult.upgradeRollback?.backupOutsideExtensions === true
      && piResult.upgradeRollback?.rollbackOk === true && piResult.upgradeRollback?.rolledBackVersion === '0.3.14'
      && piWebResult.host?.ready === true && piWebResult.host?.skills?.count === 14
      && piWebResult.host?.skills?.fromAgentDir === true;
    const mcodeExecuted = mcodeCli.result === 'PASS';
    const blockedReasons = [];
    if (mcodeExecuted !== true) {
      blockedReasons.push(mcodeCli.result === 'BLOCKED' ? (mcodeCli.reason || 'mcode-cli-unavailable') : 'mcode-cli-verification-failed');
    }
    const evidence = {
      schema: 1,
      recordedAt: new Date().toISOString(),
      candidate: { sha: head, tree },
      hostPlatform: process.platform + ' ' + os.arch() + ', node ' + process.version,
      piCli: piResult,
      piWeb: piWebResult,
      mcodeCli,
      piFamilyOk,
      r2Gate: mcodeExecuted && piFamilyOk ? 'PASS' : (mcodeCli.result === 'FAIL' ? 'FAIL' : 'BLOCKED'),
      blockedReasons,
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
