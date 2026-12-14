import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import { acquireWriter, breakWriter, inspectWriter, releaseWriter } from '../lib/writer-lease.mjs';
import {
  claimTask,
  completeTask,
  createTask,
  escalateTask,
  redispatchTask,
  showEnvelope,
  verifyTask,
} from '../lib/task-envelope.mjs';
import { diagnoseRecoveryState } from '../lib/recovery-diagnostics.mjs';

// R2-05 reliability re-verification (instruction section 6): the six previously-unfinished items,
// each proven with a REAL process death or a REAL cross-version artifact — never a stand-in.
//
//   1. An executor that actually holds the Writer Lease is interrupted -> item1: the real holder is
//      SIGKILLed while it holds the real lease; recovery only through the named break.
//   2. An interruption during the actual task-writing process -> item2: a real executor is SIGKILLed
//      after claim + real workspace write and before completion. The transaction-lock-level
//      interruption window itself is already proven by H04/R04a in
//      envelope-security-concurrency.test.mjs and is NOT repeated here.
//   3. Bridge crash and restart -> item3: the real gateway process is SIGKILLed after its receipt is
//      persisted; the restarted process replays from the snapshot and never re-dispatches.
//   4. External side effects with an unknown outcome -> already covered by R2-01D's "a crash that
//      loses the receipt fails closed as unconfirmed and never re-dispatches"
//      (v0313-r2-01d-gateway-lifecycle.test.mjs); NOT repeated here.
//   5. Legitimate release, handoff, redispatch, re-claim -> item5: the full legal chain runs with the
//      executor's own real credentials and NO lock is ever deleted. This replaces P0 drill 3, whose
//      rmSync(lockDir) simulated the legal path instead of running it (the forbidden pattern).
//   6. Safe cross-version rollback or explicit rejection -> item6: the REAL v0.3.12 library extracted
//      from the git tag reads and completes state written by HEAD, and a foreign-schema event is
//      invisible to the fold and never verifies. The writer-lease schema-2 pollution fail-closed is
//      already covered by writer-lease.test.mjs; NOT repeated here.
//
// Forbidden-pattern compliance: no unrelated setInterval child stands in for a real executor (the
// items 1/2/5 children hold a REAL lease and run REAL claim/handoff calls through the library), and
// no test deletes a lock to simulate recovery — recovery goes through the named breakWriter and
// escalateTask exits only.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function makeTempGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.equal(spawnGit(['init', '-q'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.email', 'test@example.invalid'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['config', 'user.name', 'tester'], { cwd: dir }).status, 0);
  fs.writeFileSync(path.join(dir, 'README.md'), '# r2-05 reliability\n', 'utf8');
  assert.equal(spawnGit(['add', '.'], { cwd: dir }).status, 0);
  assert.equal(spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir }).status, 0);
  return dir;
}

function headTree(dir) {
  const head = spawnGit(['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim();
  const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: dir }).stdout.trim();
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.match(tree, /^[0-9a-f]{40}$/);
  return { head, tree };
}

function cleanupDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(file, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    await sleep(25);
  }
  throw new Error('timeout waiting for ' + file);
}

function writeScript(dir, name, lines) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

// Register BEFORE killing: a child that already exited would never fire 'close' again.
function exitOf(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
}

// Windows emulates SIGKILL with TerminateProcess (exit code, no signal); POSIX reports the signal.
function assertKilled(result) {
  if (process.platform === 'win32') {
    assert.notEqual(result.code, 0, 'the killed child must not report a clean exit');
  } else {
    assert.equal(result.signal, 'SIGKILL');
  }
}

function childEnv(repo, tmp, extra = {}) {
  return { ...process.env, DS_R205_ROOT: ROOT, DS_R205_REPO: repo, DS_R205_TMP: tmp, ...extra };
}

function readFirstJsonLine(child, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout waiting for the first stdout line')); }, timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      cleanup();
      try { resolve(JSON.parse(buf.slice(0, nl))); } catch (err) { reject(err); }
    };
    const onEnd = () => { cleanup(); reject(new Error('child exited before printing a line')); };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stdout.off('end', onEnd);
      child.off('error', onEnd);
      child.off('close', onEnd);
    };
    child.stdout.on('data', onData);
    child.stdout.on('end', onEnd);
    child.on('error', onEnd);
    child.on('close', onEnd);
  });
}

// Child 1 (item1): a REAL lease holder. It acquires the real Writer Lease, announces itself, and
// stays alive holding it — the parent SIGKILLs it exactly like a crashed executor.
const LEASE_HOLDER_CHILD = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const root = process.env.DS_R205_ROOT;',
  'const repo = process.env.DS_R205_REPO;',
  'const tmp = process.env.DS_R205_TMP;',
  'const leaseLib = await import(pathToFileURL(path.join(root, "lib", "writer-lease.mjs")).href);',
  'const lease = leaseLib.acquireWriter(repo, "r205-lease-holder");',
  'if (lease.status !== "PASS") {',
  '  console.error(JSON.stringify(lease));',
  '  process.exit(3);',
'}',
  'fs.writeFileSync(path.join(tmp, "lease-ready.json"), JSON.stringify({ pid: process.pid, leaseId: lease.id }));',
  'setTimeout(() => {}, 120000);',
];

test('R2-05 item1: an executor that actually holds the Writer Lease is interrupted — stale detection and named-break recovery only', async () => {
  const repo = makeTempGitRepo('ds-r205-item1-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-item1-tmp-'));
  let child = null;
  try {
    const script = writeScript(tmp, 'lease-holder.mjs', LEASE_HOLDER_CHILD);
    child = spawn(process.execPath, [script], { cwd: repo, env: childEnv(repo, tmp), stdio: ['ignore', 'ignore', 'pipe'], shell: false });
    const ready = JSON.parse(await waitForFile(path.join(tmp, 'lease-ready.json')));

    const live = inspectWriter(repo);
    assert.equal(live.status, 'LOCKED');
    assert.equal(live.held, true);
    assert.equal(live.owner, 'r205-lease-holder');
    assert.equal(live.id, ready.leaseId);
    assert.equal(live.pid, ready.pid);
    assert.equal(live.acquirePidAlive, true);

    const exited = exitOf(child);
    child.kill('SIGKILL');
    assertKilled(await exited);

    // The lease does NOT free itself when the holder dies: it stays held, honestly reported stale.
    const stale = inspectWriter(repo);
    assert.equal(stale.held, true, 'a killed holder must not silently free the lease');
    assert.equal(stale.acquirePidAlive, false);

    const diag = diagnoseRecoveryState(repo);
    assert.equal(diag.stateReadable, true);
    assert.equal(diag.executionReconciled, 'ACTIVE');
    assert.ok(diag.next.some((n) => n.action === 'verify-or-break-after-confirm'));

    // A break bound to the wrong identity is refused and touches nothing.
    const wrong = breakWriter(repo, { force: true, reason: 'wrong identity probe', expectId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(wrong.status, 'FAIL');
    assert.equal(wrong.reason, 'lease-changed-reinspect');
    assert.equal(inspectWriter(repo).held, true, 'a wrong-identity break must not touch the lease');

    // The only legal exit: name the dead lease and break exactly it.
    const named = breakWriter(repo, { force: true, reason: 'holder sigkilled; pid confirmed dead', expectId: ready.leaseId });
    assert.equal(named.status, 'PASS', JSON.stringify(named));
    assert.equal(named.broken, true);
    assert.equal(inspectWriter(repo).held, false);

    const next = acquireWriter(repo, 'r205-item1-next');
    assert.equal(next.status, 'PASS');
    assert.equal(releaseWriter(repo, next.token).status, 'PASS');
  } finally {
    if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    cleanupDir(repo);
    cleanupDir(tmp);
  }
});

// Child 2 (item2): a REAL task executor. It claims the real envelope, writes REAL workspace output,
// then holds — the parent SIGKILLs it mid-work, before completion.
const WORK_KILL_CHILD = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const root = process.env.DS_R205_ROOT;',
  'const repo = process.env.DS_R205_REPO;',
  'const tmp = process.env.DS_R205_TMP;',
  'const head = process.env.DS_R205_HEAD;',
  'const leaseLib = await import(pathToFileURL(path.join(root, "lib", "writer-lease.mjs")).href);',
  'const envLib = await import(pathToFileURL(path.join(root, "lib", "task-envelope.mjs")).href);',
  'const lease = leaseLib.acquireWriter(repo, "r205-work-holder");',
  'if (lease.status !== "PASS") {',
  '  console.error(JSON.stringify(lease));',
  '  process.exit(3);',
'}',
  'const claim = envLib.claimTask(repo, "task-write-kill", { attempt: 1, expectedRevision: head, owner: "r205-work-holder", leaseId: lease.id, writerToken: lease.token });',
  'if (claim.status !== "PASS") {',
  '  console.error(JSON.stringify(claim));',
  '  process.exit(4);',
'}',
  'fs.writeFileSync(path.join(repo, "output-partial.txt"), "partial task output written by the real executor", "utf8");',
  'fs.writeFileSync(path.join(tmp, "work-ready.json"), JSON.stringify({ pid: process.pid, leaseId: lease.id }));',
  'setTimeout(() => {}, 120000);',
];

test('R2-05 item2: an interruption during real task writing leaves honest residue; the explicit exits are named break and escalation, never silent re-dispatch', async () => {
  const repo = makeTempGitRepo('ds-r205-item2-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-item2-tmp-'));
  let child = null;
  try {
    const { head } = headTree(repo);
    const created = createTask(repo, {
      taskId: 'task-write-kill', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
      expectedRevision: head, baselineHeadSha: head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
    });
    assert.equal(created.status, 'PASS', JSON.stringify(created));

    const script = writeScript(tmp, 'work-holder.mjs', WORK_KILL_CHILD);
    child = spawn(process.execPath, [script], { cwd: repo, env: childEnv(repo, tmp, { DS_R205_HEAD: head }), stdio: ['ignore', 'ignore', 'pipe'], shell: false });
    const ready = JSON.parse(await waitForFile(path.join(tmp, 'work-ready.json')));
    assert.equal(showEnvelope(repo, 'task-write-kill').view.state, 'claimed');

    const exited = exitOf(child);
    child.kill('SIGKILL');
    assertKilled(await exited);

    // The real workspace write survived the kill: residue is evidence, not garbage to sweep.
    assert.equal(fs.readFileSync(path.join(repo, 'output-partial.txt'), 'utf8'), 'partial task output written by the real executor');

    const stale = inspectWriter(repo);
    assert.equal(stale.held, true);
    assert.equal(stale.acquirePidAlive, false);

    const diag = diagnoseRecoveryState(repo, { taskId: 'task-write-kill' });
    assert.equal(diag.stateReadable, true, 'a healthy claimed envelope reads fine even while the holder is dead');
    assert.equal(diag.executionReconciled, 'ACTIVE');

    // A killed mid-work attempt never verifies on the acceptance path: only executed/verified/
    // reviewed states may bind a candidate tree, so a claimed-and-killed attempt fails closed.
    const midWork = verifyTask(repo, 'task-write-kill', { expectedTreeSha: headTree(repo).tree });
    assert.equal(midWork.status, 'FAIL');
    assert.equal(midWork.reason, 'candidate-not-executed');

    // Named recovery is the only lease exit.
    const named = breakWriter(repo, { force: true, reason: 'executor sigkilled mid-work; pid confirmed dead', expectId: ready.leaseId });
    assert.equal(named.status, 'PASS', JSON.stringify(named));
    assert.equal(named.broken, true);

    // Another writer still cannot steal the dead executor's claimed attempt.
    const thief = acquireWriter(repo, 'r205-item2-thief');
    assert.equal(thief.status, 'PASS');
    const steal = claimTask(repo, 'task-write-kill', { attempt: 1, expectedRevision: head, owner: 'r205-item2-thief', leaseId: thief.id, writerToken: thief.token });
    assert.equal(steal.status, 'FAIL');
    assert.equal(steal.reason, 'already-claimed');
    assert.equal(releaseWriter(repo, thief.token).status, 'PASS');

    // The dead executor's claimed task has exactly one honest coordinator exit: escalation.
    const escalated = escalateTask(repo, 'task-write-kill', { reason: 'executor sigkilled mid-work; coordinator safety stop', escalatedBy: 'coordinator' });
    assert.equal(escalated.status, 'PASS', JSON.stringify(escalated));
    assert.equal(showEnvelope(repo, 'task-write-kill').view.state, 'escalated');

    // An escalated task is never silently re-dispatched: a human re-creates it with a new identity.
    const redisp = redispatchTask(repo, 'task-write-kill', { expectedRevision: head, baselineHeadSha: head, dispatchedBy: 'coordinator' });
    assert.equal(redisp.status, 'FAIL');
    assert.equal(redisp.reason, 'task-escalated');

    assert.equal(fs.existsSync(path.join(repo, 'output-partial.txt')), true, 'the residue stays as evidence');
  } finally {
    if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    cleanupDir(repo);
    cleanupDir(tmp);
  }
});

// The Pi-Web stub for item3 mirrors the R2-01D stub routes exactly (session create, prompt, state,
// lease, SSE-end) so the crash drill runs against the same host contract.
async function makePiWebStub() {
  const state = { sent: [], newCount: 0, running: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/api/agent/new' && req.method === 'POST') {
        state.newCount += 1;
        return json(200, { success: true, sessionId: 'pw-s1', model: { provider: 'mock', modelId: 'm1' } });
      }
      if (req.url === '/api/agent/pw-s1' && req.method === 'POST') {
        state.sent.push(body);
        if (body?.type === 'prompt') {
          state.running = true;
          return json(200, { success: true, data: { queued: false } });
        }
        if (body?.type === 'abort') {
          state.running = false;
          return json(200, { success: true, data: null });
        }
        return json(200, { success: true, data: {} });
      }
      if (req.url?.startsWith('/api/agent/pw-s1?') && req.method === 'GET') {
        return json(200, { running: state.running, state: { isStreaming: state.running, isPromptRunning: state.running } });
      }
      if (req.url?.startsWith('/api/agent/pw-s1/lease')) return json(200, { success: true, running: state.running });
      if (req.url?.startsWith('/api/agent/pw-s1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end();
        return;
      }
      return json(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, port: server.address().port };
}

// The crash target (item3): a wrapper process that runs the REAL gateway in-process. The gateway is
// stateful (dispatch receipts, lifecycle snapshot on disk); the wrapper only wires env to the factory
// and prints the bound address, then the real HTTP server keeps the process alive.
const GATEWAY_WRAPPER = [
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const root = process.env.DS_R205_ROOT;',
  'const repo = process.env.DS_R205_REPO;',
  'const mod = await import(pathToFileURL(path.join(root, "adapters", "mcp-bridge", "ops-piweb-gateway.mjs")).href);',
  'const gateway = mod.createOpsPiWebGateway({',
  '  repoRoot: repo,',
  '  piWebBaseUrl: process.env.DS_R205_PIWEB,',
  '  clients: { tokWorker: { hostId: "zcode", clientId: "worker-1", role: "Worker" } },',
  '  grants: { gWorker: { repo, clientId: "worker-1", allowedTools: ["task_submit", "task_message", "task_control"] } },',
  '  });',
  'const addr = await gateway.start();',
  'console.log(JSON.stringify(addr));',
];

async function bridgeCall(baseUrl, body) {
  const res = await fetch(baseUrl + '/bridge/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tokWorker' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('R2-05 item3: a real Bridge process crash loses nothing; the restarted process replays from the persisted receipt', async () => {
  const repo = makeTempGitRepo('ds-r205-item3-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-item3-tmp-'));
  const stub = await makePiWebStub();
  let gw1 = null;
  let gw2 = null;
  try {
    const script = writeScript(tmp, 'gateway-wrapper.mjs', GATEWAY_WRAPPER);
    const env = { ...process.env, DS_R205_ROOT: ROOT, DS_R205_REPO: repo, DS_R205_PIWEB: 'http://127.0.0.1:' + stub.port };
    gw1 = spawn(process.execPath, [script], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const addr1 = await readFirstJsonLine(gw1);
    const submitBody = { tool: 'task_submit', requestId: 'req-crash-1', taskId: 'task-bridge-crash', prompt: 'do the thing', authorization: { grantId: 'gWorker' } };
    const first = await bridgeCall(addr1.baseUrl, submitBody);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.deduplicated, false);
    assert.equal(first.body.lifecyclePhase, 'running');
    assert.equal(stub.state.sent.length, 1, 'the first submit dispatches the prompt exactly once');

    const exited1 = exitOf(gw1);
    gw1.kill('SIGKILL');
    assertKilled(await exited1);

    gw2 = spawn(process.execPath, [script], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const addr2 = await readFirstJsonLine(gw2);
    assert.notEqual(addr2.port, addr1.port, 'the restart binds a fresh port');

    const status = await bridgeCall(addr2.baseUrl, { tool: 'task_status', requestId: 'q-crash-1', taskId: 'task-bridge-crash' });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.lifecyclePhase, 'running', 'the lifecycle survives a real process crash from the snapshot');
    assert.equal(status.body.sse, 'idle', 'no SSE watch survives a restart');

    const replay = await bridgeCall(addr2.baseUrl, submitBody);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.deduplicated, true, 'the persisted receipt makes the crash-replay idempotent');
    assert.equal(stub.state.sent.length, 1, 'a post-crash replay must not re-dispatch the prompt');
  } finally {
    for (const gw of [gw1, gw2]) {
      if (gw && gw.exitCode === null) { try { gw.kill('SIGKILL'); } catch { /* already gone */ } }
    }
    stub.server.closeAllConnections?.();
    await new Promise((resolve) => stub.server.close(resolve));
    cleanupDir(repo);
    cleanupDir(tmp);
  }
});

// Child 3 (item5): the REAL voluntary executor. It runs the legal chain with its own real
// credentials — claim, real workspace write, handoff (dirty workspace with an explicit external-effect
// reference), release — then exits cleanly. No lock is ever deleted anywhere in this test.
const VOLUNTARY_CHILD = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const root = process.env.DS_R205_ROOT;',
  'const repo = process.env.DS_R205_REPO;',
  'const tmp = process.env.DS_R205_TMP;',
  'const head = process.env.DS_R205_HEAD;',
  'const leaseLib = await import(pathToFileURL(path.join(root, "lib", "writer-lease.mjs")).href);',
  'const envLib = await import(pathToFileURL(path.join(root, "lib", "task-envelope.mjs")).href);',
  'const lease = leaseLib.acquireWriter(repo, "r205-voluntary-exec");',
  'if (lease.status !== "PASS") {',
  '  console.error(JSON.stringify(lease));',
  '  process.exit(3);',
'}',
  'const claim = envLib.claimTask(repo, "task-voluntary-handoff", { attempt: 1, expectedRevision: head, owner: "r205-voluntary-exec", leaseId: lease.id, writerToken: lease.token });',
  'if (claim.status !== "PASS") {',
  '  console.error(JSON.stringify(claim));',
  '  process.exit(4);',
'}',
  'fs.writeFileSync(path.join(repo, "output-partial.txt"), "voluntary executor partial output", "utf8");',
  'const handoff = envLib.handoffTask(repo, "task-voluntary-handoff", { attempt: 1, stopReason: "voluntary shift handoff", workspaceClean: false, externalEffectsRef: "workspace:output-partial.txt", leaseReleased: false, leaseId: lease.id, writerToken: lease.token });',
  'const release = leaseLib.releaseWriter(repo, lease.token);',
  'fs.writeFileSync(path.join(tmp, "voluntary-done.json"), JSON.stringify({ pid: process.pid, handoff, release }));',
  'if (handoff.status !== "PASS" || release.status !== "PASS") process.exit(5);',
];

test('R2-05 item5: the legal release/handoff/redispatch/re-claim chain runs end to end with real credentials and zero lock deletion', async () => {
  const repo = makeTempGitRepo('ds-r205-item5-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-item5-tmp-'));
  let child = null;
  try {
    const { head, tree } = headTree(repo);
    assert.equal(createTask(repo, {
      taskId: 'task-voluntary-handoff', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
      expectedRevision: head, baselineHeadSha: head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
    }).status, 'PASS');

    const script = writeScript(tmp, 'voluntary-exec.mjs', VOLUNTARY_CHILD);
    child = spawn(process.execPath, [script], { cwd: repo, env: childEnv(repo, tmp, { DS_R205_HEAD: head }), stdio: ['ignore', 'ignore', 'pipe'], shell: false });
    // The child is short-lived by design: it exits right after the done file, so await the exit
    // first (exitOf tolerates an already-exited child), then read the result.
    const code = await exitOf(child);
    assert.equal(code.code, 0, 'the voluntary executor must finish cleanly, got ' + JSON.stringify(code));
    const done = JSON.parse(await waitForFile(path.join(tmp, 'voluntary-done.json'), 5000));
    assert.equal(done.handoff.status, 'PASS', JSON.stringify(done.handoff));
    assert.equal(done.release.status, 'PASS', JSON.stringify(done.release));

    const view = showEnvelope(repo, 'task-voluntary-handoff').view;
    assert.equal(view.state, 'handed-off');
    assert.equal(view.attempt, 1);
    assert.equal(inspectWriter(repo).held, false, 'the voluntary executor released its own lease');

    // The coordinator redispatches through the legal path only (no lock was deleted anywhere).
    const redispatched = redispatchTask(repo, 'task-voluntary-handoff', { expectedRevision: head, baselineHeadSha: head, dispatchedBy: 'coordinator' });
    assert.equal(redispatched.status, 'PASS', JSON.stringify(redispatched));
    assert.equal(showEnvelope(repo, 'task-voluntary-handoff').view.state, 'dispatched');

    // The second executor re-claims through a fresh real lease and completes with bound evidence.
    const second = acquireWriter(repo, 'r205-second-exec');
    assert.equal(second.status, 'PASS');
    assert.equal(claimTask(repo, 'task-voluntary-handoff', { attempt: 2, expectedRevision: head, owner: 'r205-second-exec', leaseId: second.id, writerToken: second.token }).status, 'PASS');
    const completed = completeTask(repo, 'task-voluntary-handoff', {
      attempt: 2, expectedRevision: head, candidateHeadSha: head, candidateTreeSha: tree,
      evidenceRefs: ['check:r205-voluntary@' + tree], resultStatus: 'completed', leaseId: second.id, writerToken: second.token,
    });
    assert.equal(completed.status, 'PASS', JSON.stringify(completed));
    assert.equal(completed.state, 'executed');
    assert.equal(verifyTask(repo, 'task-voluntary-handoff', { verifyGitObjects: true }).status, 'PASS');
    assert.equal(releaseWriter(repo, second.token).status, 'PASS');
    assert.equal(fs.existsSync(path.join(repo, 'output-partial.txt')), true, 'the handed-off residue stays as evidence');
  } finally {
    if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    cleanupDir(repo);
    cleanupDir(tmp);
  }
});

test('R2-05 item6: the REAL v0.3.12 artifact safely reads and completes HEAD-written state; a foreign-schema event is explicitly rejected', async () => {
  const repo = makeTempGitRepo('ds-r205-item6-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-item6-tmp-'));
  let repo2 = null;
  try {
    const { head, tree } = headTree(repo);
    assert.equal(createTask(repo, {
      taskId: 'task-xver', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
      expectedRevision: head, baselineHeadSha: head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
    }).status, 'PASS');
    const holder = acquireWriter(repo, 'r205-xver-holder');
    assert.equal(holder.status, 'PASS');
    assert.equal(claimTask(repo, 'task-xver', { attempt: 1, expectedRevision: head, owner: 'r205-xver-holder', leaseId: holder.id, writerToken: holder.token }).status, 'PASS');

    // Extract the REAL v0.3.12 library from the git tag — binary-safe, shell:false, no worktree touch.
    const tarPath = path.join(tmp, 'v0312-lib.tar');
    const archived = spawnSync('git', ['archive', '-o', tarPath, 'v0.3.12', 'lib'], { cwd: ROOT, shell: false, encoding: 'utf8', timeout: 30000 });
    assert.equal(archived.status, 0, 'git archive v0.3.12 lib must succeed: ' + archived.stderr);
    const v312Dir = path.join(tmp, 'v0312');
    fs.mkdirSync(v312Dir, { recursive: true });
    const extracted = spawnSync('tar', ['-xf', tarPath, '-C', v312Dir], { shell: false, encoding: 'utf8', timeout: 30000 });
    assert.equal(extracted.status, 0, 'tar must extract the archive: ' + extracted.stderr);
    assert.ok(fs.existsSync(path.join(v312Dir, 'lib', 'task-envelope.mjs')), 'the v0.3.12 envelope library must exist after extraction');

    const v312Env = await import(pathToFileURL(path.join(v312Dir, 'lib', 'task-envelope.mjs')).href);
    const v312Lease = await import(pathToFileURL(path.join(v312Dir, 'lib', 'writer-lease.mjs')).href);

    // Safe rollback direction 1: the OLD artifact reads the NEW state honestly.
    assert.equal(v312Env.showEnvelope(repo, 'task-xver').view.state, 'claimed');
    assert.equal(v312Lease.inspectWriter(repo).held, true);

    // Safe rollback direction 2: the OLD artifact completes the task with the live credentials,
    // and the NEW artifact then verifies what the OLD one wrote.
    const done = v312Env.completeTask(repo, 'task-xver', {
      attempt: 1, expectedRevision: head, candidateHeadSha: head, candidateTreeSha: tree,
      evidenceRefs: ['check:r205-xver@' + tree], resultStatus: 'completed', leaseId: holder.id, writerToken: holder.token,
    });
    assert.equal(done.status, 'PASS', JSON.stringify(done));
    assert.equal(verifyTask(repo, 'task-xver', { verifyGitObjects: true }).status, 'PASS', 'HEAD must verify what v0.3.12 wrote');
    assert.equal(releaseWriter(repo, holder.token).status, 'PASS');

    // Explicit rejection direction: a foreign-schema event is invisible to the schema-1 fold —
    // it is never trusted, never verified, and the state honestly regresses.
    repo2 = makeTempGitRepo('ds-r205-item6b-');
    const b = headTree(repo2);
    assert.equal(createTask(repo2, {
      taskId: 'task-schema', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
      expectedRevision: b.head, baselineHeadSha: b.head, authorizationRef: 'auth:manual', dispatchedBy: 'coordinator',
    }).status, 'PASS');
    const bl = acquireWriter(repo2, 'r205-schema-holder');
    assert.equal(claimTask(repo2, 'task-schema', { attempt: 1, expectedRevision: b.head, owner: 'r205-schema-holder', leaseId: bl.id, writerToken: bl.token }).status, 'PASS');
    const dir = path.join(repo2, '.git', 'deepstack', 'envelopes', 'task-schema');
    const claimedFile = fs.readdirSync(dir).find((name) => name.endsWith('.claimed.json'));
    assert.ok(claimedFile, 'the claimed event file must exist');
    const event = JSON.parse(fs.readFileSync(path.join(dir, claimedFile), 'utf8'));
    assert.equal(event.schema, 1);
    event.schema = 2;
    fs.writeFileSync(path.join(dir, claimedFile), JSON.stringify(event));

    const view = showEnvelope(repo2, 'task-schema').view;
    assert.notEqual(view.state, 'claimed', 'a schema-2 event must be invisible to the schema-1 fold');
    assert.equal(view.state, 'dispatched');
    assert.notEqual(verifyTask(repo2, 'task-schema').status, 'PASS', 'a tampered envelope must never verify');
    releaseWriter(repo2, bl.token);
  } finally {
    cleanupDir(repo);
    cleanupDir(tmp);
    cleanupDir(repo2);
  }
});
