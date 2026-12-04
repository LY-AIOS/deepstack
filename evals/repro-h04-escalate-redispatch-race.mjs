#!/usr/bin/env node
// H04-D1 baseline repro (V0.3.11-DESIGN.md, phase D1): escalate <-> redispatch cross-event race.
//
// What it proves
//   Two REAL node processes act as two coordinators on one envelope:
//     - coordinator A runs escalateTask()  (safety stop, publishes <attempt>.escalated.json)
//     - coordinator B runs redispatchTask() (rework retry, publishes <attempt+1>.dispatched.json)
//   Both ops share the read -> judge -> publish shape: they read the envelope once, judge the
//   stale view, then publish. Nothing serializes the pair across DIFFERENT event names, so a
//   coordinator stalled between its judgement and its publication lets the other one act on the
//   same pre-event view.
//
// How the barrier is injected (product code is NOT modified)
//   There is no in-product hook between readEnvelope() and publishEvent(). The repro therefore
//   patches fs.linkSync IN THE REPRO PROCESS ONLY (coordinator A's role): node:fs's exports are
//   shared with the lib's `import fs from 'node:fs'`, so the wrapper sees A's real publication.
//   When A is about to link <attempt>.escalated.json (its judgement already made, publication
//   not yet visible), it signals the coordinator and SPINS on a barrier file. Only then does
//   coordinator B run its full redispatchTask(). This is a forced interleaving, not a timing
//   lottery — but the injection point is the repro process, so this is honest D1 evidence about
//   the read-judge-publish window, not a mock of lib behaviour: every lib call here runs the
//   real code against a real git repository.
//
// Verdict
//   RED   = both coordinators report PASS and the folded view carries
//           `redispatch-after-escalation:<attempt>` — the exact "both report success, envelope
//           left unrecoverable through the API" shape registered as H04.
//   GREEN = the pair cannot both succeed (the second op fails with an explicit reason, e.g.
//           `task-escalated` or, once the D2 candidate lock exists, UNKNOWN `task-lock-busy`).
//
// Exit codes: 0 = all runs GREEN, 1 = at least one run RED (bug reproduced), 2 = harness error.
// The lock held across the artificial barrier stall lives at most for the spin cap below; the
// op itself never waits on model/CI/network.

import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROLE = process.argv[2] ?? 'coordinate';
const RUN_DIR = process.argv[3];
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const LATER = '2037-01-01T00:00:00.000Z';
const SPIN_CAP_MS = 30_000;

const f = (name, dir = RUN_DIR) => path.join(dir, name);
const writeJson = (name, value, dir = RUN_DIR) => fs.writeFileSync(f(name, dir), JSON.stringify(value, null, 2));
const readJson = (name, dir = RUN_DIR) => JSON.parse(fs.readFileSync(f(name, dir), 'utf8'));
const spinUntil = (file, capMs = SPIN_CAP_MS) => {
  const deadline = Date.now() + capMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) return false;
    Atomics.pause?.(64); // yield hint where available; existsSync's syscall throttles anyway
  }
  return true;
};

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-h04-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false, timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r;
  };
  git(['init']);
  git(['config', 'user.email', 'repro@local']);
  git(['config', 'user.name', 'repro']);
  fs.writeFileSync(path.join(root, 'CURRENT.md'), '# authority\n');
  git(['add', 'CURRENT.md']);
  git(['commit', '-m', 'authority baseline']);
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const tree = git(['rev-parse', 'HEAD^{tree}']).stdout.trim();
  return { root, head, tree };
}

/** Coordinator A: escalateTask() with the publication instant held behind the barrier file. */
async function roleA() {
  const env = await import(LIB_URL);
  const fsOrig = { linkSync: fs.linkSync };
  let signalled = false;
  fs.linkSync = function patchedLinkSync(src, dest) {
    if (!String(dest).endsWith('.escalated.json')) return fsOrig.linkSync.call(fs, src, dest);
    if (!signalled) {
      signalled = true;
      writeJson('a.ready', { at: new Date().toISOString() });
      // Blocked AFTER the judgement (view read, state judged stoppable), BEFORE the publication
      // of 1.escalated.json becomes visible. This is the read-judge-publish window of H04.
      const ok = spinUntil(f('release'));
      writeJson('a.barrier', { released: ok, at: new Date().toISOString() });
    }
    return fsOrig.linkSync.call(fs, src, dest);
  };
  const result = env.escalateTask(process.argv[4], process.argv[5], { reason: 'safety stop from repro', escalatedBy: 'coord-a' });
  fs.linkSync = fsOrig.linkSync;
  writeJson('a.result', result);
}

/** Coordinator B: an ordinary redispatchTask() with no knowledge of A. */
async function roleB() {
  const env = await import(LIB_URL);
  const view = env.showEnvelope(process.argv[4], process.argv[5])?.view ?? {};
  const result = env.redispatchTask(process.argv[4], process.argv[5], {
    expectedRevision: process.argv[6],
    baselineHeadSha: process.argv[6],
    dispatchedBy: 'coord-b',
    failureRootCause: 'repro retry',
  });
  writeJson('b.result', { result, seenState: view.state ?? null });
}

async function coordinate(runs) {
  const stats = { runs: 0, red: 0, green: 0, error: 0, runs_detail: [] };
  for (let i = 0; i < runs; i += 1) {
    const outcome = await oneRun();
    stats.runs += 1;
    stats[outcome.verdict === 'RED' ? 'red' : outcome.verdict === 'GREEN' ? 'green' : 'error'] += 1;
    stats.runs_detail.push(outcome);
    console.log(JSON.stringify(outcome));
  }
  const summary = { baseline: 'H04-D1', runs: stats.runs, red: stats.red, green: stats.green, error: stats.error };
  console.log('SUMMARY ' + JSON.stringify(summary));
  return stats.error === stats.runs ? 2 : stats.red > 0 ? 1 : 0;
}

async function oneRun() {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-h04-run-'));
  try {
    const fx = makeFixture();
    const env = await import(LIB_URL);
    const leaseMod = await import(LEASE_URL);
    const script = fileURLToPath(import.meta.url);
    const common = { cwd: ROOT, timeout: 90_000 };
    const created = env.createTask(fx.root, {
      taskId: 't-h04', authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-1',
      expectedRevision: fx.head, baselineHeadSha: fx.head, authorizationRef: 'auth:repro-h04',
      authorizationExpiresAt: LATER, dispatchedBy: 'coord', reworkCap: 3,
    });
    if (created.status !== 'PASS') return { run: runDir, verdict: 'ERROR', step: 'createTask', detail: created };
    const lease = leaseMod.acquireWriter(fx.root, 'coord');
    if (lease.status !== 'PASS') return { run: runDir, verdict: 'ERROR', step: 'acquireWriter', detail: lease };
    const claimed = env.claimTask(fx.root, 't-h04', { attempt: 1, expectedRevision: fx.head, owner: 'coord', leaseId: lease.id });
    const completed = claimed.status === 'PASS'
      ? env.completeTask(fx.root, 't-h04', {
          attempt: 1, expectedRevision: fx.head, candidateHeadSha: fx.head, candidateTreeSha: fx.tree,
          evidenceRefs: [`check:local@${fx.tree}`], resultStatus: 'completed', leaseId: lease.id,
        })
      : { status: 'SKIPPED' };
    leaseMod.releaseWriter(fx.root, lease.token);
    if (completed.status !== 'PASS') return { run: runDir, verdict: 'ERROR', step: 'completeTask', detail: completed };

    const a = spawn(process.execPath, [script, 'a', runDir, fx.root, 't-h04'], { ...common, stdio: 'ignore' });
    if (!spinUntil(f('a.ready', runDir), 60_000)) {
      a.kill('SIGKILL');
      return { run: runDir, verdict: 'ERROR', step: 'a-ready-timeout' };
    }
    const b = spawn(process.execPath, [script, 'b', runDir, fx.root, 't-h04', fx.head], { ...common, stdio: 'ignore' });
    // Wait for B to finish (it must observe A's unpublished state), then let A publish.
    await new Promise((resolve) => b.on('exit', resolve));
    fs.writeFileSync(f('release', runDir), new Date().toISOString());
    await new Promise((resolve) => a.on('exit', resolve));
    const aResult = readJson('a.result', runDir);
    const bResult = readJson('b.result', runDir);
    const view = env.showEnvelope(fx.root, 't-h04')?.view ?? {};
    const problem = view.problems?.find((p) => p.startsWith('redispatch-after-escalation')) ?? null;
    const doublePass = aResult.status === 'PASS' && bResult.result.status === 'PASS';
    return {
      run: path.basename(runDir), verdict: doublePass && problem ? 'RED' : 'GREEN',
      aStatus: aResult.status, bStatus: bResult.result.status, bReason: bResult.result.reason ?? null,
      state: view.state ?? null, problem,
      barrier: fs.existsSync(f('a.barrier', runDir)) ? readJson('a.barrier', runDir) : null,
    };
  } catch (error) {
    return { run: path.basename(runDir), verdict: 'ERROR', step: 'harness', detail: String(error?.stack ?? error) };
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

if (ROLE === 'a') { await roleA(); process.exit(0); }
if (ROLE === 'b') { await roleB(); process.exit(0); }
const runs = Number(process.env.RUNS ?? 10);
process.exit(await coordinate(Number.isFinite(runs) && runs > 0 ? runs : 10));
