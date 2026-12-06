import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const ENV_SCRIPT = path.join(ROOT, 'scripts', 'task-envelope.mjs');
const LEASE_SCRIPT = path.join(ROOT, 'scripts', 'writer-lease.mjs');

const BASE = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const TREE_B = 'c'.repeat(40);
const TREE_C = 'd'.repeat(40);
const HEAD_C = 'e'.repeat(40);
const LATER = '2037-01-01T00:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-h01h04-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  assert.equal(git(['init']).status, 0);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  assert.equal(git(['add', 'README.md']).status, 0);
  assert.equal(git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']).status, 0);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim() };
}

const dispatch = (taskId, head, over = {}) => ({
  taskId,
  authorityKind: 'current',
  authorityRef: 'CURRENT.md',
  authorityRevision: 'rev-1',
  expectedRevision: BASE,
  baselineHeadSha: head,
  authorizationRef: 'auth:manual',
  authorizationExpiresAt: LATER,
  dispatchedBy: 'coordinator',
  ...over,
});

function writePreload(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

function writeRunner(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

const HOLD_LINK_PRELOAD = `
import fs from 'node:fs';
const orig = fs.linkSync;
const suffix = process.env.DS_HOLD_SUFFIX || '';
const ready = process.env.DS_HOLD_READY;
const release = process.env.DS_HOLD_RELEASE;
const killSelf = process.env.DS_HOLD_KILL === '1';
let fired = false;
fs.linkSync = function (from, to) {
  if (!fired && suffix && String(to).endsWith(suffix)) {
    fired = true;
    if (ready) fs.writeFileSync(ready, String(process.pid));
    if (killSelf) process.kill(process.pid, 'SIGKILL');
    if (release) {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(release)) {
        if (Date.now() > deadline) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }
  return orig.call(fs, from, to);
};
`;

const HOLD_RMDIR_PRELOAD = `
import fs from 'node:fs';
const orig = fs.rmdirSync;
const ready = process.env.DS_RMDIR_READY;
const release = process.env.DS_RMDIR_RELEASE;
let fired = false;
fs.rmdirSync = function (target) {
  if (!fired && String(target).endsWith('writer.lock')) {
    fired = true;
    if (ready) fs.writeFileSync(ready, String(process.pid));
    if (release) {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(release)) {
        if (Date.now() > deadline) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }
  return orig.call(fs, target);
};
`;

function spawnNode(args, { cwd, env = {}, importFile = null } = {}) {
  const nodeArgs = importFile ? ['--import', pathToFileURL(importFile).href, ...args] : args;
  const child = spawn(process.execPath, nodeArgs, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
  return { child, done };
}

async function waitForFile(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for barrier file: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function parseOut(res) {
  return JSON.parse(res.stdout);
}

// ---------------------------------------------------------------------------
// H01: Public Lib & CLI Credential Boundary Across All 6 Protected Operations
// ---------------------------------------------------------------------------

test('H01: all 6 writer-protected envelope ops fail closed without a matching live writerToken and never leak tokens', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);

  const l1 = leaseLib.acquireWriter(fx.root, 'w1');
  assert.equal(l1.status, 'PASS');
  assert.equal(env.createTask(fx.root, { ...dispatch('h01-matrix', fx.head) }).status, 'PASS');

  const forgedToken = '11111111-1111-4111-8111-111111111111';
  const wrongLeaseId = '22222222-2222-4222-8222-222222222222';
  const liveLeaseIdOnly = leaseLib.inspectWriter(fx.root).id;
  assert.equal(liveLeaseIdOnly, l1.id);

  // 1. claimTask negative matrix (using ONLY public leaseId, forged token, or wrong leaseId)
  assert.equal(env.claimTask(fx.root, 'h01-matrix', { attempt: 1, expectedRevision: BASE, owner: 'attacker', leaseId: liveLeaseIdOnly }).reason, 'writer-token-required');
  assert.equal(env.claimTask(fx.root, 'h01-matrix', { attempt: 1, expectedRevision: BASE, owner: 'attacker', leaseId: liveLeaseIdOnly, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.claimTask(fx.root, 'h01-matrix', { attempt: 1, expectedRevision: BASE, owner: 'attacker', leaseId: wrongLeaseId, writerToken: l1.token }).reason, 'writer-lease-not-current');

  // Valid claim succeeds and replays cleanly with live token
  assert.equal(env.claimTask(fx.root, 'h01-matrix', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l1.id, writerToken: l1.token }).status, 'PASS');
  assert.equal(env.claimTask(fx.root, 'h01-matrix', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l1.id, writerToken: l1.token }).replayed, true);

  // 2. suspendTask negative matrix + valid
  assert.equal(env.suspendTask(fx.root, 'h01-matrix', { attempt: 1, waitOn: 'ci', waitRef: 'r1', leaseId: liveLeaseIdOnly }).reason, 'writer-token-required');
  assert.equal(env.suspendTask(fx.root, 'h01-matrix', { attempt: 1, waitOn: 'ci', waitRef: 'r1', leaseId: liveLeaseIdOnly, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.suspendTask(fx.root, 'h01-matrix', { attempt: 1, waitOn: 'ci', waitRef: 'r1', leaseId: wrongLeaseId, writerToken: l1.token }).reason, 'writer-lease-not-current');
  assert.equal(env.suspendTask(fx.root, 'h01-matrix', { attempt: 1, waitOn: 'ci', waitRef: 'r1', leaseId: l1.id, writerToken: l1.token }).status, 'PASS');

  // 3. resumeTask negative matrix + valid
  assert.equal(env.resumeTask(fx.root, 'h01-matrix', { attempt: 1, leaseId: liveLeaseIdOnly }).reason, 'writer-token-required');
  assert.equal(env.resumeTask(fx.root, 'h01-matrix', { attempt: 1, leaseId: liveLeaseIdOnly, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.resumeTask(fx.root, 'h01-matrix', { attempt: 1, leaseId: wrongLeaseId, writerToken: l1.token }).reason, 'writer-lease-not-current');
  assert.equal(env.resumeTask(fx.root, 'h01-matrix', { attempt: 1, leaseId: l1.id, writerToken: l1.token }).status, 'PASS');

  // 4. completeTask negative matrix (using ONLY public leaseId)
  const doneArgs = { attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B, evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed' };
  assert.equal(env.completeTask(fx.root, 'h01-matrix', { ...doneArgs, leaseId: liveLeaseIdOnly }).reason, 'writer-token-required');
  assert.equal(env.completeTask(fx.root, 'h01-matrix', { ...doneArgs, leaseId: liveLeaseIdOnly, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.completeTask(fx.root, 'h01-matrix', { ...doneArgs, leaseId: wrongLeaseId, writerToken: l1.token }).reason, 'writer-lease-not-current');

  // 5. handoffTask negative matrix + valid
  const handoffArgs = { attempt: 1, stopReason: 'relay', workspaceClean: true, leaseReleased: true };
  assert.equal(env.handoffTask(fx.root, 'h01-matrix', { ...handoffArgs, leaseId: liveLeaseIdOnly }).reason, 'writer-token-required');
  assert.equal(env.handoffTask(fx.root, 'h01-matrix', { ...handoffArgs, leaseId: liveLeaseIdOnly, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.handoffTask(fx.root, 'h01-matrix', { ...handoffArgs, leaseId: wrongLeaseId, writerToken: l1.token }).reason, 'writer-lease-not-current');
  assert.equal(env.handoffTask(fx.root, 'h01-matrix', { ...handoffArgs, leaseId: l1.id, writerToken: l1.token }).status, 'PASS');

  // 6. recordTransfer negative matrix + valid
  assert.equal(env.createTask(fx.root, { ...dispatch('h01-relay', fx.head), package: { packageId: 'pkg-a', roles: ['implementer'], issuer: 'coordinator', workspace: 'ws-a', expiresAt: LATER } }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, l1.token).status, 'PASS');
  const lPkg = leaseLib.acquireWriter(fx.root, 'w-pkg', { packageId: 'pkg-a', role: 'implementer', workspace: 'ws-a' });
  assert.equal(env.claimTask(fx.root, 'h01-relay', { attempt: 1, expectedRevision: BASE, owner: 'w-pkg', leaseId: lPkg.id, writerToken: lPkg.token }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 'h01-relay', { attempt: 1, stopReason: 'relay', workspaceClean: true, leaseReleased: true, leaseId: lPkg.id, writerToken: lPkg.token }).status, 'PASS');
  const xferArgs = { attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'ws-b', candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B, evidenceRefs: [`check:c@${TREE_B}`], transferRef: 'coord:r1', transferredBy: 'w-pkg' };
  assert.equal(env.recordTransfer(fx.root, 'h01-relay', { ...xferArgs, leaseId: lPkg.id }).reason, 'writer-token-required');
  assert.equal(env.recordTransfer(fx.root, 'h01-relay', { ...xferArgs, leaseId: lPkg.id, writerToken: forgedToken }).reason, 'writer-lease-not-held');
  assert.equal(env.recordTransfer(fx.root, 'h01-relay', { ...xferArgs, leaseId: wrongLeaseId, writerToken: lPkg.token }).reason, 'writer-lease-not-current');
  assert.equal(env.recordTransfer(fx.root, 'h01-relay', { ...xferArgs, leaseId: lPkg.id, writerToken: lPkg.token }).status, 'PASS');

  // Broken/released token cannot replay any of the 6 operations
  const broken = leaseLib.breakWriter(fx.root, { force: true, reason: 'revoked for replay test', expectId: lPkg.id });
  assert.equal(broken.status, 'PASS');
  assert.equal(env.claimTask(fx.root, 'h01-relay', { attempt: 1, expectedRevision: BASE, owner: 'w-pkg', leaseId: lPkg.id, writerToken: lPkg.token }).reason, 'writer-lease-not-held');
  assert.equal(env.recordTransfer(fx.root, 'h01-relay', { ...xferArgs, leaseId: lPkg.id, writerToken: lPkg.token }).reason, 'writer-lease-not-held');

  // Coordinator/read operations remain usable WITHOUT holding a writer lease
  assert.equal(env.redispatchTask(fx.root, 'h01-relay', { expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }).status, 'PASS');
  assert.equal(env.verifyTask(fx.root, 'h01-relay').status, 'PASS');
  assert.equal(env.showEnvelope(fx.root, 'h01-relay').status, 'PASS');
  assert.equal(env.escalateTask(fx.root, 'h01-relay', { reason: 'closed cleanly', escalatedBy: 'coordinator' }).status, 'PASS');

  // Writer tokens must never persist in any envelope file
  for (const tid of ['h01-matrix', 'h01-relay']) {
    const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', tid);
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith('.')) continue;
      const raw = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.equal(raw.includes(l1.token), false, `${tid}/${file} leaked l1 token`);
      assert.equal(raw.includes(lPkg.token), false, `${tid}/${file} leaked lPkg token`);
    }
  }
});

// ---------------------------------------------------------------------------
// H04: 11-Scenario Cross-Process Race Matrix + Worktree + Non-Blocking + SIGKILL
// ---------------------------------------------------------------------------

test('H04: escalate vs redispatch barrier race serializes cleanly across processes', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const preload = writePreload(fx.root, 'hold-dispatch.mjs', HOLD_LINK_PRELOAD);
  const ready = path.join(fx.root, 'ready-disp');
  const release = path.join(fx.root, 'release-disp');

  assert.equal(env.createTask(fx.root, dispatch('race-esc-redisp', fx.head)).status, 'PASS');
  const l = leaseLib.acquireWriter(fx.root, 'w1');
  assert.equal(env.claimTask(fx.root, 'race-esc-redisp', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 'race-esc-redisp', { attempt: 1, stopReason: 'handoff', workspaceClean: true, leaseReleased: true, leaseId: l.id, writerToken: l.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');

  const runner = writeRunner(fx.root, 'r-disp.mjs', `
    import { redispatchTask } from ${JSON.stringify(ENV_LIB_URL)};
    console.log(JSON.stringify(redispatchTask(process.cwd(), 'race-esc-redisp', {
      expectedRevision: ${JSON.stringify(BASE)}, baselineHeadSha: ${JSON.stringify(fx.head)}, dispatchedBy: 'coordinator'
    })));
  `);
  const procA = spawnNode([runner], {
    cwd: fx.root,
    importFile: preload,
    env: { DS_HOLD_SUFFIX: '2.dispatched.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: release },
  });
  await waitForFile(ready);

  const procB = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'race-esc-redisp', '--reason', 'stop', '--escalated-by', 'coordinator'], { cwd: fx.root });
  await new Promise((r) => setTimeout(r, 150));
  fs.writeFileSync(release, 'go');

  const [resA, resB] = [parseOut(await procA.done), parseOut(await procB.done)];
  assert.equal(resA.status, 'PASS', JSON.stringify(resA));
  assert.equal(resB.status, 'PASS', JSON.stringify(resB));
  assert.equal(env.showEnvelope(fx.root, 'race-esc-redisp').view.state, 'escalated');
  // Escalation on attempt 2 (because redispatch committed first under .tx.lock) is legal serial order!
  assert.equal(env.verifyTask(fx.root, 'race-esc-redisp').status, 'PASS');
});

test('H04: escalate vs claim, escalate vs complete, escalate vs resume never yield dual-conflicting PASS', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const preload = writePreload(fx.root, 'hold-link.mjs', HOLD_LINK_PRELOAD);

  // Scenario 2: escalate vs claim
  {
    const ready = path.join(fx.root, 'r2');
    const rel = path.join(fx.root, 'g2');
    assert.equal(env.createTask(fx.root, dispatch('race-esc-claim', fx.head)).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w1');
    const pEsc = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'race-esc-claim', '--reason', 'halt', '--escalated-by', 'coord'], {
      cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '1.escalated.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pClaim = spawnNode([ENV_SCRIPT, 'claim', '.', '--task-id', 'race-esc-claim', '--attempt', '1', '--expected-revision', BASE, '--owner', 'w1'], {
      cwd: fx.root, env: { DEEPSTACK_WRITER_TOKEN: l.token },
    });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [eOut, cOut] = [parseOut(await pEsc.done), parseOut(await pClaim.done)];
    assert.equal(eOut.status, 'PASS');
    assert.equal(cOut.status, 'FAIL');
    assert.equal(cOut.reason, 'illegal-transition');
    assert.equal(env.verifyTask(fx.root, 'race-esc-claim').status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
  }

  // Scenario 3: escalate vs complete
  {
    const ready = path.join(fx.root, 'r3');
    const rel = path.join(fx.root, 'g3');
    assert.equal(env.createTask(fx.root, dispatch('race-esc-comp', fx.head)).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w1');
    assert.equal(env.claimTask(fx.root, 'race-esc-comp', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    const pEsc = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'race-esc-comp', '--reason', 'halt', '--escalated-by', 'coord'], {
      cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '1.escalated.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pComp = spawnNode([ENV_SCRIPT, 'complete', '.', '--task-id', 'race-esc-comp', '--attempt', '1', '--expected-revision', BASE,
      '--candidate-head', HEAD_B, '--candidate-tree', TREE_B, '--evidence-ref', `check:c@${TREE_B}`], {
      cwd: fx.root, env: { DEEPSTACK_WRITER_TOKEN: l.token },
    });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [eOut, compOut] = [parseOut(await pEsc.done), parseOut(await pComp.done)];
    assert.equal(eOut.status, 'PASS');
    assert.equal(compOut.status, 'FAIL');
    assert.equal(compOut.reason, 'illegal-transition');
    assert.equal(env.verifyTask(fx.root, 'race-esc-comp').status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
  }

  // Scenario 4: escalate vs resume
  {
    const ready = path.join(fx.root, 'r4');
    const rel = path.join(fx.root, 'g4');
    assert.equal(env.createTask(fx.root, dispatch('race-esc-res', fx.head)).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w1');
    assert.equal(env.claimTask(fx.root, 'race-esc-res', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    assert.equal(env.suspendTask(fx.root, 'race-esc-res', { attempt: 1, waitOn: 'ci', waitRef: 'run-1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    const pEsc = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'race-esc-res', '--reason', 'halt', '--escalated-by', 'coord'], {
      cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '1.escalated.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pRes = spawnNode([ENV_SCRIPT, 'resume', '.', '--task-id', 'race-esc-res', '--attempt', '1'], {
      cwd: fx.root, env: { DEEPSTACK_WRITER_TOKEN: l.token },
    });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [eOut, rOut] = [parseOut(await pEsc.done), parseOut(await pRes.done)];
    assert.equal(eOut.status, 'PASS');
    assert.equal(rOut.status, 'FAIL');
    assert.equal(rOut.reason, 'not-suspended');
    assert.equal(env.verifyTask(fx.root, 'race-esc-res').status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
  }
});

test('H04: transfer vs redispatch, review vs redispatch, suspend vs complete serialize legally', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const preload = writePreload(fx.root, 'hold-link.mjs', HOLD_LINK_PRELOAD);

  // Scenario 5: transfer vs redispatch (if redispatch waits on .tx.lock behind transfer, attempt 2 inherits transfer!)
  {
    const ready = path.join(fx.root, 'r5');
    const rel = path.join(fx.root, 'g5');
    assert.equal(env.createTask(fx.root, {
      ...dispatch('race-xfer-redisp', fx.head),
      package: { packageId: 'pkg-a', roles: ['implementer'], issuer: 'coord', workspace: 'ws-a', expiresAt: LATER },
    }).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'ws-a' });
    assert.equal(env.claimTask(fx.root, 'race-xfer-redisp', { attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    assert.equal(env.handoffTask(fx.root, 'race-xfer-redisp', { attempt: 1, stopReason: 'relay', workspaceClean: true, leaseReleased: false, leaseId: l.id, writerToken: l.token }).status, 'PASS');
    const pXfer = spawnNode([ENV_SCRIPT, 'transfer', '.', '--task-id', 'race-xfer-redisp', '--attempt', '1',
      '--to-package-id', 'pkg-b', '--to-workspace', 'ws-b', '--candidate-head', HEAD_B, '--candidate-tree', TREE_B,
      '--evidence-ref', `check:c@${TREE_B}`, '--transfer-ref', 'coord:r1', '--transferred-by', 'w-a'], {
      cwd: fx.root, importFile: preload, env: { DEEPSTACK_WRITER_TOKEN: l.token, DS_HOLD_SUFFIX: '1.transfer.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pRedisp = spawnNode([ENV_SCRIPT, 'redispatch', '.', '--task-id', 'race-xfer-redisp', '--expected-revision', BASE, '--baseline-head', fx.head, '--dispatched-by', 'coord'], {
      cwd: fx.root,
    });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [xOut, dOut] = [parseOut(await pXfer.done), parseOut(await pRedisp.done)];
    assert.equal(xOut.status, 'PASS');
    assert.equal(dOut.status, 'PASS');
    const view = env.showEnvelope(fx.root, 'race-xfer-redisp').view;
    assert.equal(view.attempt, 2);
    assert.equal(view.binding.packageId, 'pkg-b');
    assert.equal(view.binding.source, 'transfer');
    assert.equal(env.verifyTask(fx.root, 'race-xfer-redisp').status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
  }

  // Scenario 6: review vs redispatch
  {
    const ready = path.join(fx.root, 'r6');
    const rel = path.join(fx.root, 'g6');
    assert.equal(env.createTask(fx.root, dispatch('race-rev-redisp', fx.head)).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w1');
    assert.equal(env.claimTask(fx.root, 'race-rev-redisp', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    assert.equal(env.completeTask(fx.root, 'race-rev-redisp', { attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B, evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
    assert.equal(env.recordVerification(fx.root, 'race-rev-redisp', { attempt: 1, evidenceRefs: [`ci:r@${TREE_B}`], verifiedBy: 'verifier' }).status, 'PASS');
    const pRev = spawnNode([ENV_SCRIPT, 'record-review', '.', '--task-id', 'race-rev-redisp', '--attempt', '1',
      '--review-ref', `review:r@${TREE_B}`, '--independence', 'separate-session', '--adjudication', 'rework-required',
      '--recorded-by', 'coord', '--reviewer-session-id', 's-r', '--executor-session-id', 's-e'], {
      cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '1.reviewed.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pRedisp = spawnNode([ENV_SCRIPT, 'redispatch', '.', '--task-id', 'race-rev-redisp', '--expected-revision', BASE, '--baseline-head', fx.head, '--dispatched-by', 'coord'], { cwd: fx.root });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [rvOut, rdOut] = [parseOut(await pRev.done), parseOut(await pRedisp.done)];
    assert.equal(rvOut.status, 'PASS');
    assert.equal(rdOut.status, 'PASS');
    assert.equal(env.verifyTask(fx.root, 'race-rev-redisp').status, 'PASS');
  }

  // Scenario 7: suspend vs complete (complete waits behind suspend and fails with illegal-transition { state: 'suspended' })
  {
    const ready = path.join(fx.root, 'r7');
    const rel = path.join(fx.root, 'g7');
    assert.equal(env.createTask(fx.root, dispatch('race-susp-comp', fx.head)).status, 'PASS');
    const l = leaseLib.acquireWriter(fx.root, 'w1');
    assert.equal(env.claimTask(fx.root, 'race-susp-comp', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l.id, writerToken: l.token }).status, 'PASS');
    const pSusp = spawnNode([ENV_SCRIPT, 'suspend', '.', '--task-id', 'race-susp-comp', '--attempt', '1', '--wait-on', 'ci', '--wait-ref', 'run-7'], {
      cwd: fx.root, importFile: preload, env: { DEEPSTACK_WRITER_TOKEN: l.token, DS_HOLD_SUFFIX: '1.suspended.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);
    const pComp = spawnNode([ENV_SCRIPT, 'complete', '.', '--task-id', 'race-susp-comp', '--attempt', '1', '--expected-revision', BASE,
      '--candidate-head', HEAD_B, '--candidate-tree', TREE_B, '--evidence-ref', `check:c@${TREE_B}`], {
      cwd: fx.root, env: { DEEPSTACK_WRITER_TOKEN: l.token },
    });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(rel, 'go');
    const [sOut, cOut] = [parseOut(await pSusp.done), parseOut(await pComp.done)];
    assert.equal(sOut.status, 'PASS');
    assert.equal(cOut.status, 'FAIL');
    assert.equal(cOut.reason, 'illegal-transition');
    assert.equal(cOut.state, 'suspended');
    assert.equal(env.verifyTask(fx.root, 'race-susp-comp').status, 'PASS');
    assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');
  }
});

test('H04: Scenario 8 & 9 — cross-layer release/break fence vs in-flight op & late event from replaced writer', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const holdLink = writePreload(fx.root, 'hold-link.mjs', HOLD_LINK_PRELOAD);
  const holdRmdir = writePreload(fx.root, 'hold-rmdir.mjs', HOLD_RMDIR_PRELOAD);

  // 8a: In-flight completeTask inside withWriterOp holds writer.active/*.op until completion; releaseWriter drains before rmdir
  {
    const ready = path.join(fx.root, 'r8a');
    const rel = path.join(fx.root, 'g8a');
    assert.equal(env.createTask(fx.root, dispatch('race-rel-comp', fx.head)).status, 'PASS');
    const l1 = leaseLib.acquireWriter(fx.root, 'w1');
    assert.equal(env.claimTask(fx.root, 'race-rel-comp', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: l1.id, writerToken: l1.token }).status, 'PASS');

    const pComp = spawnNode([ENV_SCRIPT, 'complete', '.', '--task-id', 'race-rel-comp', '--attempt', '1', '--expected-revision', BASE,
      '--candidate-head', HEAD_B, '--candidate-tree', TREE_B, '--evidence-ref', `check:c@${TREE_B}`], {
      cwd: fx.root, importFile: holdLink, env: { DEEPSTACK_WRITER_TOKEN: l1.token, DS_HOLD_SUFFIX: '1.terminal.json', DS_HOLD_READY: ready, DS_HOLD_RELEASE: rel },
    });
    await waitForFile(ready);

    // Start releaseWriter while completeTask is in flight; releaseWriter must block until active op drains
    const pRel = spawnNode([LEASE_SCRIPT, 'release', '.'], { cwd: fx.root, env: { DEEPSTACK_WRITER_TOKEN: l1.token } });
    await new Promise((r) => setTimeout(r, 150));
    // While release is draining active op, member file was unlinked so a new writer STILL sees BLOCKED
    assert.equal(leaseLib.acquireWriter(fx.root, 'w2').status, 'BLOCKED');

    fs.writeFileSync(rel, 'go');
    const [cOut, rOut] = [parseOut(await pComp.done), parseOut(await pRel.done)];
    assert.equal(cOut.status, 'PASS');
    assert.equal(rOut.status, 'PASS');
    assert.equal(env.verifyTask(fx.root, 'race-rel-comp').status, 'PASS');
  }

  // 8b + 9: Release/break unlinks lease FIRST (paused at rmdir); late event from old writer is rejected even before rmdir finishes, and after replacement old token stays fenced
  {
    const ready = path.join(fx.root, 'r8b');
    const rel = path.join(fx.root, 'g8b');
    assert.equal(env.createTask(fx.root, dispatch('race-revoked-late', fx.head)).status, 'PASS');
    const lOld = leaseLib.acquireWriter(fx.root, 'w-old');
    assert.equal(env.claimTask(fx.root, 'race-revoked-late', { attempt: 1, expectedRevision: BASE, owner: 'w-old', leaseId: lOld.id, writerToken: lOld.token }).status, 'PASS');

    const pBreak = spawnNode([LEASE_SCRIPT, 'break', '.', '--force', '--reason', 'revoke holder', '--expect-id', lOld.id], {
      cwd: fx.root, importFile: holdRmdir, env: { DS_RMDIR_READY: ready, DS_RMDIR_RELEASE: rel },
    });
    await waitForFile(ready);
    // Old writer submits late completion mid-break -> denied immediately
    const midLate = env.completeTask(fx.root, 'race-revoked-late', {
      attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
      evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lOld.id, writerToken: lOld.token,
    });
    assert.equal(midLate.status, 'FAIL');
    assert.equal(midLate.reason, 'writer-lease-not-held');
    fs.writeFileSync(rel, 'go');
    assert.equal(parseOut(await pBreak.done).status, 'PASS');

    // Scenario 9: new writer replaces lOld; late op with lOld token fails, late op with lOld.id under lNew.token fails
    const lNew = leaseLib.acquireWriter(fx.root, 'w-new');
    assert.equal(lNew.status, 'PASS');
    assert.equal(env.completeTask(fx.root, 'race-revoked-late', {
      attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
      evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lOld.id, writerToken: lOld.token,
    }).reason, 'writer-lease-not-held');
    assert.equal(env.completeTask(fx.root, 'race-revoked-late', {
      attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
      evidenceRefs: [`check:c@${TREE_B}`], resultStatus: 'completed', leaseId: lOld.id, writerToken: lNew.token,
    }).reason, 'writer-lease-not-current');
    assert.equal(leaseLib.releaseWriter(fx.root, lNew.token).status, 'PASS');
  }
});

test('H04: Scenario 10 & 11 — linked worktrees share task lock & independent tasks stay parallel', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const preload = writePreload(fx.root, 'hold-link.mjs', HOLD_LINK_PRELOAD);

  // Scenario 10: two linked worktrees operating concurrently on the same task share .tx.lock via common git dir
  const wt = path.join(fx.root, 'wt-b');
  assert.equal(fx.git(['worktree', 'add', wt, 'HEAD']).status, 0);
  t.after(() => { fx.git(['worktree', 'remove', '--force', wt]); });

  assert.equal(env.createTask(fx.root, dispatch('race-wt', fx.head)).status, 'PASS');
  const l = leaseLib.acquireWriter(fx.root, 'w-wt');
  assert.equal(env.claimTask(fx.root, 'race-wt', { attempt: 1, expectedRevision: BASE, owner: 'w-wt', leaseId: l.id, writerToken: l.token }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 'race-wt', { attempt: 1, stopReason: 'handoff', workspaceClean: true, leaseReleased: true, leaseId: l.id, writerToken: l.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, l.token).status, 'PASS');

  const readyWt = path.join(fx.root, 'r10');
  const relWt = path.join(fx.root, 'g10');
  const runnerWt = writeRunner(fx.root, 'r-wt.mjs', `
    import { redispatchTask } from ${JSON.stringify(ENV_LIB_URL)};
    console.log(JSON.stringify(redispatchTask(process.cwd(), 'race-wt', {
      expectedRevision: ${JSON.stringify(BASE)}, baselineHeadSha: ${JSON.stringify(fx.head)}, dispatchedBy: 'coordinator'
    })));
  `);
  const pWtA = spawnNode([runnerWt], {
    cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '2.dispatched.json', DS_HOLD_READY: readyWt, DS_HOLD_RELEASE: relWt },
  });
  await waitForFile(readyWt);
  const pWtB = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'race-wt', '--reason', 'wt escalate', '--escalated-by', 'coord'], { cwd: wt });
  await new Promise((r) => setTimeout(r, 150));
  fs.writeFileSync(relWt, 'go');
  const [wtARes, wtBRes] = [parseOut(await pWtA.done), parseOut(await pWtB.done)];
  assert.equal(wtARes.status, 'PASS');
  assert.equal(wtBRes.status, 'PASS');
  assert.equal(env.verifyTask(fx.root, 'race-wt').status, 'PASS');

  // Scenario 11: independent task task-b completes cleanly WHILE task-a holds .tx.lock!
  assert.equal(env.createTask(fx.root, dispatch('task-a', fx.head)).status, 'PASS');
  assert.equal(env.createTask(fx.root, dispatch('task-b', fx.head)).status, 'PASS');
  const readyIndep = path.join(fx.root, 'r11');
  const relIndep = path.join(fx.root, 'g11');
  const pTaskA = spawnNode([ENV_SCRIPT, 'escalate', '.', '--task-id', 'task-a', '--reason', 'pause A', '--escalated-by', 'coord'], {
    cwd: fx.root, importFile: preload, env: { DS_HOLD_SUFFIX: '1.escalated.json', DS_HOLD_READY: readyIndep, DS_HOLD_RELEASE: relIndep },
  });
  await waitForFile(readyIndep);

  // While task-a STILL holds its .tx.lock, task-b must claim & complete immediately!
  const lB = leaseLib.acquireWriter(fx.root, 'w-b');
  assert.equal(lB.status, 'PASS');
  assert.equal(env.claimTask(fx.root, 'task-b', { attempt: 1, expectedRevision: BASE, owner: 'w-b', leaseId: lB.id, writerToken: lB.token }).status, 'PASS');
  assert.equal(env.completeTask(fx.root, 'task-b', { attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_C, candidateTreeSha: TREE_C, evidenceRefs: [`check:c@${TREE_C}`], resultStatus: 'completed', leaseId: lB.id, writerToken: lB.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, lB.token).status, 'PASS');

  fs.writeFileSync(relIndep, 'go');
  assert.equal(parseOut(await pTaskA.done).status, 'PASS');
  assert.equal(env.verifyTask(fx.root, 'task-a').status, 'PASS');
  assert.equal(env.verifyTask(fx.root, 'task-b').status, 'PASS');
});

test('H04: SIGKILL holding .tx.lock or writer.active fails closed without auto-steal and recovers explicitly', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  const preloadKill = writePreload(fx.root, 'kill-link.mjs', HOLD_LINK_PRELOAD);

  // 1. SIGKILL holding .tx.lock
  assert.equal(env.createTask(fx.root, dispatch('sigkill-tx', fx.head)).status, 'PASS');
  const l1 = leaseLib.acquireWriter(fx.root, 'w-kill-tx');
  const readyTx = path.join(fx.root, 'r-kill-tx');
  const pKillTx = spawnNode([ENV_SCRIPT, 'claim', '.', '--task-id', 'sigkill-tx', '--attempt', '1', '--expected-revision', BASE, '--owner', 'w-kill-tx'], {
    cwd: fx.root, importFile: preloadKill, env: { DEEPSTACK_WRITER_TOKEN: l1.token, DS_HOLD_SUFFIX: '1.claimed.json', DS_HOLD_READY: readyTx, DS_HOLD_KILL: '1' },
  });
  const resTx = await pKillTx.done;
  assert.notEqual(resTx.code, 0);
  // .tx.lock still exists -> subsequent op fails closed (never auto-steals)
  const blockedTx = env.claimTask(fx.root, 'sigkill-tx', { attempt: 1, expectedRevision: BASE, owner: 'w-kill-tx', leaseId: l1.id, writerToken: l1.token, lockTimeoutMs: 60 });
  assert.equal(blockedTx.status, 'UNKNOWN');
  assert.equal(blockedTx.reason, 'envelope-tx-busy');
  // Also writer.active marker left behind -> releaseWriter fails closed AND acquireWriter is blocked
  const relBlocked = leaseLib.releaseWriter(fx.root, l1.token, { opDrainTimeoutMs: 60 });
  assert.equal(relBlocked.status, 'UNKNOWN');
  assert.equal(relBlocked.reason, 'writer-op-busy');
  // The release DID happen (the member is unlinked); the verdict says so instead of hinting that
  // nothing changed, and the stranded empty directory is gone instead of blocking every future
  // acquirer until a human breaks it.
  assert.equal(relBlocked.leaseRevoked, true);
  const acqBlocked = leaseLib.acquireWriter(fx.root, 'w-blocked');
  assert.equal(acqBlocked.status, 'BLOCKED');
  assert.equal(acqBlocked.reason, 'writer-op-in-progress');

  // Recover writer-op-lock via CLI
  const recOp = parseOut(await spawnNode([LEASE_SCRIPT, 'recover-op-lock', '.', '--force', '--reason', 'process sigkilled'], { cwd: fx.root }).done);
  assert.equal(recOp.status, 'PASS');
  assert.equal(recOp.cleared, 1);
  // The busy release already unlinked the member AND removed the (now empty) lease directory:
  // no stranded EMPTY state, no human break needed before the next acquirer.
  assert.equal(leaseLib.inspectWriter(fx.root).status, 'UNLOCKED');
  const l2 = leaseLib.acquireWriter(fx.root, 'w-after-kill');
  assert.equal(l2.status, 'PASS', JSON.stringify(l2));

  // R04: blind recovery is refused — the destructive act must name the identity member it clears.
  const recBlind = parseOut(await spawnNode([ENV_SCRIPT, 'recover-lock', '.', '--task-id', 'sigkill-tx', '--force', '--reason', 'holder sigkilled'], { cwd: fx.root }).done);
  assert.equal(recBlind.status, 'FAIL');
  assert.equal(recBlind.reason, 'recover-expect-owner-required');
  const recWrong = parseOut(await spawnNode([ENV_SCRIPT, 'recover-lock', '.', '--task-id', 'sigkill-tx', '--force', '--reason', 'holder sigkilled', '--expect-owner', 'no-such-holder'], { cwd: fx.root }).done);
  assert.equal(recWrong.status, 'FAIL');
  assert.equal(recWrong.reason, 'recover-owner-not-found');
  // The lock still guards the crashed holder: acquisition keeps failing closed.
  assert.equal(env.claimTask(fx.root, 'sigkill-tx', { attempt: 1, expectedRevision: BASE, owner: 'w-after-kill', leaseId: l2.id, writerToken: l2.token, lockTimeoutMs: 60 }).reason, 'envelope-tx-busy');
  // Name the member via inspect-lock, then recover exactly it.
  const looked = parseOut(await spawnNode([ENV_SCRIPT, 'inspect-lock', '.', '--task-id', 'sigkill-tx'], { cwd: fx.root }).done);
  assert.equal(looked.locked, true);
  assert.equal(looked.members.length, 1);
  const recTx = parseOut(await spawnNode([ENV_SCRIPT, 'recover-lock', '.', '--task-id', 'sigkill-tx', '--force', '--reason', 'holder sigkilled', '--expect-owner', looked.members[0].member], { cwd: fx.root }).done);
  assert.equal(recTx.status, 'PASS');
  assert.equal(recTx.cleared, true);
  assert.deepEqual(recTx.remainingMembers, []);
  assert.equal(env.claimTask(fx.root, 'sigkill-tx', { attempt: 1, expectedRevision: BASE, owner: 'w-after-kill', leaseId: l2.id, writerToken: l2.token }).status, 'PASS');
  assert.equal(leaseLib.releaseWriter(fx.root, l2.token).status, 'PASS');
});

test('R04a: recovery cannot blind-wipe a lock; identity members are cleared one named member at a time', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  assert.equal(env.createTask(fx.root, dispatch('r04-lock', fx.head)).status, 'PASS');
  const taskDir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 'r04-lock');
  const lockDir = path.join(taskDir, '.tx.lock');
  // Spawn and reap a real short-lived child so deadPid is guaranteed to have exited on every runner OS
  // (avoiding hardcoded PIDs like 4242 that may collide with live runner OS processes).
  let deadPid = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', shell: false });
    assert.equal(exited.status, 0);
    assert.ok(Number.isInteger(exited.pid) && exited.pid > 0);
    let alive = true;
    try {
      process.kill(exited.pid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') alive = false;
    }
    if (!alive) {
      deadPid = exited.pid;
      break;
    }
  }
  assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'failed to observe an exited child pid');
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const member = 'cafe0000-0000-4000-8000-000000000001';
  fs.writeFileSync(path.join(lockDir, `${member}.owner.json`), JSON.stringify({ pid: deadPid, startedAt: '2026-12-04T00:00:00.000Z' }));
  const lease = leaseLib.acquireWriter(fx.root, 'w-r04');
  assert.equal(env.claimTask(fx.root, 'r04-lock', { attempt: 1, expectedRevision: BASE, owner: 'w-r04', leaseId: lease.id, writerToken: lease.token, lockTimeoutMs: 50 }).reason, 'envelope-tx-busy');

  // Blind recovery is refused and touches nothing.
  const blind = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'blind attempt' });
  assert.equal(blind.reason, 'recover-expect-owner-required');
  assert.ok(fs.existsSync(path.join(lockDir, `${member}.owner.json`)));
  // A wrong target is refused; the named member stays in place.
  const wrong = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'wrong target', expectOwner: 'nope' });
  assert.equal(wrong.reason, 'recover-owner-not-found');
  assert.ok(fs.existsSync(path.join(lockDir, `${member}.owner.json`)));
  // Inspection surfaces the member for the human decision.
  const insp = env.inspectTaskLock(fx.root, 'r04-lock');
  assert.equal(insp.locked, true);
  assert.equal(insp.members[0].member, `${member}.owner.json`);
  assert.equal(insp.members[0].pid, deadPid);

  // Named recovery clears ONLY the named member; a second member keeps the lock held (no wipe).
  fs.writeFileSync(path.join(lockDir, 'deadbeef-0000-4000-8000-000000000002.owner.json'), '{}');
  const rec = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'named cleanup', expectOwner: member });
  assert.equal(rec.status, 'PASS');
  assert.equal(rec.cleared, false);
  assert.deepEqual(rec.remainingMembers, ['deadbeef-0000-4000-8000-000000000002.owner.json']);
  assert.ok(fs.existsSync(lockDir));
  const rec2 = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'named cleanup second', expectOwner: 'deadbeef-0000-4000-8000-000000000002' });
  assert.equal(rec2.status, 'PASS');
  assert.equal(rec2.cleared, true);
  assert.equal(fs.existsSync(lockDir), false);

  // A member whose pid is STILL ALIVE proves a live holder: recovery must refuse (clearing it
  // would admit a second concurrent holder into the same critical section).
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, 'liveholder.owner.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-12-04T00:00:00.000Z' }));
  const live = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'live holder', expectOwner: 'liveholder' });
  assert.equal(live.status, 'FAIL');
  assert.equal(live.reason, 'recover-owner-live');
  assert.equal(live.pid, process.pid);
  fs.unlinkSync(path.join(lockDir, 'liveholder.owner.json'));

  // Legacy pre-identity member 'owner.json' carries no pid, so it stays clearable by the named path.
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ startedAt: '2026-12-04T00:00:00.000Z' }));
  const legacy = env.recoverTaskLock(fx.root, 'r04-lock', { force: true, reason: 'legacy lock', expectOwner: 'owner.json' });
  assert.equal(legacy.status, 'PASS');
  assert.equal(legacy.cleared, true);

  // With the lock genuinely gone, the normal protocol resumes.
  assert.equal(env.claimTask(fx.root, 'r04-lock', { attempt: 1, expectedRevision: BASE, owner: 'w-r04', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  leaseLib.releaseWriter(fx.root, lease.token);
});

test('R04 review P1-1/P1-2: residue is reported, identityless locks get a named recovery path', async (t) => {
  const fx = fixture(t);
  const env = await import(ENV_LIB_URL);
  const leaseLib = await import(LEASE_LIB_URL);
  assert.equal(env.createTask(fx.root, dispatch('r04-p1', fx.head)).status, 'PASS');
  const lockDir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 'r04-p1', '.tx.lock');

  // P1-1: a named member + a foreign residue -> the member clears, but cleared must stay false
  // and the residue must be named; the lock keeps gating.
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, 'aaaa.owner.json'), '{}');
  fs.writeFileSync(path.join(lockDir, 'stray-file'), 'not ours');
  const rec = env.recoverTaskLock(fx.root, 'r04-p1', { force: true, reason: 'residue case', expectOwner: 'aaaa' });
  // Honest verdict: UNKNOWN recover-blocked-by-residue — the member is gone but the LOCK is not,
  // so claiming PASS/cleared would strand the operator (the review's P1-1).
  assert.equal(rec.status, 'UNKNOWN');
  assert.equal(rec.reason, 'recover-blocked-by-residue');
  assert.equal(rec.cleared, false);
  assert.deepEqual(rec.residue, ['stray-file']);
  assert.equal(fs.existsSync(lockDir), true);
  // The lock still gates: acquisition fails busy before anything else happens downstream.
  assert.equal(env.claimTask(fx.root, 'r04-p1', { attempt: 1, expectedRevision: BASE, owner: 'w', writerToken: 'x', lockTimeoutMs: 40 }).reason, 'writer-lease-not-held');

  // P1-2: an identityless lock (crash between mkdir and member write) recovers by name 'none'.
  // First strip the residue from P1-1 so the directory is genuinely empty and member-less.
  fs.rmSync(path.join(lockDir, 'stray-file'), { force: true });
  const lease = leaseLib.acquireWriter(fx.root, 'w-p12');
  const insp = env.inspectTaskLock(fx.root, 'r04-p1');
  assert.equal(insp.locked, true);
  const recNone = env.recoverTaskLock(fx.root, 'r04-p1', { force: true, reason: 'identityless', expectOwner: 'none' });
  assert.equal(recNone.status, 'PASS', JSON.stringify(recNone));
  assert.equal(recNone.cleared, true);
  assert.equal(recNone.identityless, true);
  assert.equal(fs.existsSync(lockDir), false);
  // With the lock gone, the normal protocol resumes.
  assert.equal(env.claimTask(fx.root, 'r04-p1', { attempt: 1, expectedRevision: BASE, owner: 'w-p12', leaseId: lease.id, writerToken: lease.token }).status, 'PASS');
  leaseLib.releaseWriter(fx.root, lease.token);

  // 'none' must NOT match a lock that does have members.
  assert.equal(env.createTask(fx.root, dispatch('r04-p1b', fx.head)).status, 'PASS');
  fs.mkdirSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 'r04-p1b', '.tx.lock'), { mode: 0o700 });
  fs.writeFileSync(path.join(fx.root, '.git', 'deepstack', 'envelopes', 'r04-p1b', '.tx.lock', 'bbbb.owner.json'), '{}');
  const recB = env.recoverTaskLock(fx.root, 'r04-p1b', { force: true, reason: 'none vs members', expectOwner: 'none' });
  assert.equal(recB.reason, 'recover-owner-not-found');
  assert.deepEqual(recB.knownMembers, ['bbbb.owner.json']);
});
