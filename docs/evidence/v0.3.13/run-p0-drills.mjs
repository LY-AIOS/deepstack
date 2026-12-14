#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../../../lib/git-env.mjs';
import { acquireWriter, inspectWriter, releaseWriter } from '../../../lib/writer-lease.mjs';
import { claimTask, completeTask, createTask, handoffTask, redispatchTask, verifyTask } from '../../../lib/task-envelope.mjs';
import { diagnoseRecoveryState } from '../../../lib/recovery-diagnostics.mjs';
import { reconcileBridgeEvents } from '../../../lib/agent-bridge.mjs';
import { stageMiniMaxPackage } from '../../../adapters/minimax-code/stage-package.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

function makeRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  spawnGit(['init', '-q'], { cwd: dir });
  spawnGit(['config', 'user.email', 'drill@example.invalid'], { cwd: dir });
  spawnGit(['config', 'user.name', 'drill'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# drill\n', 'utf8');
  spawnGit(['add', '.'], { cwd: dir });
  spawnGit(['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

const drills = {};

// Drill 1: Abrupt SIGKILL child process leaves no false PASS
const killChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', shell: false });
await new Promise((r) => setTimeout(r, 40));
killChild.kill('SIGKILL');
const killCode = await new Promise((resolve) => killChild.on('close', (code, sig) => resolve({ code, sig })));
drills.sigkillSubprocess = { ok: killCode.sig === 'SIGKILL', ...killCode };

// Drill 2 & 3: Killed lease-holder residual lock + dangling .tx.lock + corrupted evidence + legal T3 recovery
const repo = makeRepo('ds-drill-');
try {
  const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
  const l1 = acquireWriter(repo, 'dead-holder', { ttlSeconds: 60 });
  createTask(repo, {
    taskId: 't-drill-1',
    authorityKind: 'external',
    authorityRef: 'ref-d',
    authorityRevision: '1',
    expectedRevision: head,
    baselineHeadSha: head,
    authorizationRef: 'auth-d',
    dispatchedBy: 'coord',
  });
  claimTask(repo, 't-drill-1', { attempt: 1, writerToken: l1.token, leaseId: l1.id, owner: 'dead-holder', expectedRevision: head });

  const dsDir = path.join(repo, '.git', 'deepstack');
  const lockDir = path.join(dsDir, 'envelopes', 't-drill-1', '.tx.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'pid'), '999999\n', 'utf8');
  fs.writeFileSync(path.join(dsDir, 'review-evidence.json'), '{"corrupt":', 'utf8');

  const diag = diagnoseRecoveryState(repo, { taskId: 't-drill-1' });
  assert.equal(diag.executionReconciled, 'UNKNOWN');
  assert.equal(diag.storageSettled, false);
  assert.ok(fs.existsSync(lockDir), 'diagnoseRecoveryState must never auto-delete .tx.lock');
  assert.equal(inspectWriter(repo).held, true);
  drills.residualLockDiagnosis = {
    ok: true,
    executionReconciled: diag.executionReconciled,
    storageSettled: diag.storageSettled,
    problemCodes: diag.problemCodes,
    locksPreserved: true,
  };

  fs.rmSync(lockDir, { recursive: true, force: true });
  assert.equal(handoffTask(repo, 't-drill-1', { attempt: 1, writerToken: l1.token, leaseId: l1.id, stopReason: 'killed', workspaceClean: true, leaseReleased: false }).status, 'PASS');
  assert.equal(releaseWriter(repo, l1.token).status, 'PASS');
  assert.equal(redispatchTask(repo, 't-drill-1', { expectedRevision: head, baselineHeadSha: head, dispatchedBy: 'coord', authorizationRef: 'auth-d2' }).status, 'PASS');
  const l2 = acquireWriter(repo, 'fresh-holder', { ttlSeconds: 60 });
  assert.equal(claimTask(repo, 't-drill-1', { attempt: 2, writerToken: l2.token, leaseId: l2.id, owner: 'fresh-holder', expectedRevision: head }).status, 'PASS');
  assert.equal(completeTask(repo, 't-drill-1', { attempt: 2, writerToken: l2.token, leaseId: l2.id, expectedRevision: head, candidateHeadSha: head, candidateTreeSha: tree, evidenceRefs: [`check:drill@${tree}`], resultStatus: 'completed' }).status, 'PASS');
  assert.equal(verifyTask(repo, 't-drill-1', { verifyGitObjects: true }).status, 'PASS');
  assert.equal(releaseWriter(repo, l2.token).status, 'PASS');
  drills.t3LegalRecovery = { ok: true, attemptRecovered: 2 };
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}

// Drill 4: Stale attempt & duplicate/out-of-order bridge events
const recEv = reconcileBridgeEvents([
  { seq: 5, attempt: 1, type: 'stale' },
  { seq: 3, attempt: 2, type: 'dup' },
  { seq: 7, attempt: 2, type: 'ok-b' },
  { seq: 6, attempt: 2, type: 'ok-a' },
], { lastSeq: 4, currentAttempt: 2 });
assert.deepEqual(recEv.accepted.map((e) => e.seq), [6, 7]);
assert.equal(recEv.nextCursor, 7);
drills.staleAndOutOfOrderEvents = { ok: true, acceptedSeqs: [6, 7], ignoredCount: recEv.ignored.length };

// Drill 5: Version downgrade & re-upgrade (0.3.13 -> 0.3.12 -> 0.3.13 -> uninstall) in isolated /tmp
const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-updown-'));
try {
  const s1 = stageMiniMaxPackage(path.join(pkgTmp, 'plug'), { version: '0.3.13' });
  const sDown = stageMiniMaxPackage(path.join(pkgTmp, 'plug'), { version: '0.3.12' });
  const sUp = stageMiniMaxPackage(path.join(pkgTmp, 'plug'), { version: '0.3.13' });
  fs.rmSync(path.join(pkgTmp, 'plug'), { recursive: true, force: true });
  drills.upgradeRollbackUninstall = {
    ok: s1.version === '0.3.13' && sDown.version === '0.3.12' && sUp.version === '0.3.13' && !fs.existsSync(path.join(pkgTmp, 'plug')),
    sequence: ['0.3.13', '0.3.12', '0.3.13', 'uninstalled'],
  };
} finally {
  fs.rmSync(pkgTmp, { recursive: true, force: true });
}

const outPath = path.join(here, 'p0-reliability-drills.json');
fs.writeFileSync(outPath, `${JSON.stringify({ schema: 1, collectedAt: new Date().toISOString(), drills }, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: true, outPath, drillCount: Object.keys(drills).length }, null, 2));
