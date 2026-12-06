#!/usr/bin/env node
/**
 * Sanitized, reproducible counterexample verifier for DeepStack v0.3.12 D3-R1 (R06-R10, R12).
 * Uses zero external dependencies, zero network calls, zero private paths or credentials,
 * and temporary OS sandboxes that are removed before exit.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const {
  computeBuildManifestAsync,
  verifyBuildManifestAsync,
} = await import(pathToFileURL(path.join(repoRoot, 'lib/build-manifest.mjs')).href);

const {
  authorizeBatchPlanForGrant,
  evaluateExternalAcceptancePolicy,
  signPayloadEd25519,
  verifyManagedAuthorizationAsync,
} = await import(pathToFileURL(path.join(repoRoot, 'lib/managed-auth.mjs')).href);

const { createDeepStackExtension } = await import(
  pathToFileURL(path.join(repoRoot, 'extensions/deepstack-pi/index.js')).href
);

function makeEd25519Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n', 'utf8');
  const g = (args) => {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8', shell: false });
    assert.equal(res.status, 0, res.stderr);
  };
  g(['init']);
  g(['add', '.']);
  g(['-c', 'user.email=ci@example.invalid', '-c', 'user.name=ci', 'commit', '-m', 'init']);
}

function createMockHost(cwd, initialSessionId = 'sess-1') {
  let sessionId = initialSessionId;
  const handlers = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notices = [];
  const pi = {
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => path.join(cwd, `${sessionId}.jsonl`),
    },
    ui: {
      setStatus: (k, v) => statuses.set(k, v),
      setWidget: () => {},
      notify: (m, l = 'info') => notices.push({ m, l }),
    },
  };
  return {
    pi,
    statuses,
    notices,
    setSessionId: (s) => { sessionId = s; },
    emit: async (ev, payload = {}) => {
      const out = [];
      for (const fn of handlers.get(ev) || []) out.push(await fn(payload, ctx));
      return out;
    },
    runCmd: async (name, args = '') => commands.get(name)?.handler(args, ctx),
  };
}

const currentBuild = await computeBuildManifestAsync(repoRoot);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3r1-repro-'));
const checks = [];

try {
  const { publicKeyPem, privateKeyPem } = makeEd25519Pair();
  const nowMs = Date.parse('2026-12-06T00:00:00Z');
  const ws = path.join(tmp, 'ws');
  const trustDir = path.join(tmp, 'trust');
  initRepo(ws);
  fs.mkdirSync(trustDir, { recursive: true });
  const manifestPath = path.join(tmp, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(currentBuild, null, 2));

  const trustPath = path.join(trustDir, 'trust.json');
  const grantPath = path.join(trustDir, 'grant.json');
  const revPath = path.join(trustDir, 'revocation.json');

  const signGrant = (over = {}) => {
    const p = {
      schema: 1, grantId: 'g-r06', generation: 1, authorityId: 'ctrl-01', authorityKind: 'prod-authority',
      keyId: 'k1', project: 'proj-sanitized', packageId: 'pkg-01', taskId: 'TASK-01', attempt: 1,
      role: 'executor', workspace: ws, gitCommonDir: path.join(ws, '.git'),
      allowedOps: ['read', 'write', 'bash', 'envelope-show'],
      audience: { hostId: 'exec-node-01', osUid: 61001 }, hostSessionId: 'sess-1',
      buildManifestSha256: currentBuild.manifestSha256,
      issuedAt: '2026-12-05T23:55:00Z', expiresAt: '2026-12-06T00:30:00Z',
      ...over,
    };
    return { ...p, signature: signPayloadEd25519(p, privateKeyPem) };
  };
  const signRev = (epoch, over = {}) => {
    const p = {
      schema: 1, authorityId: 'ctrl-01', keyId: 'k1', epoch,
      issuedAt: '2026-12-05T23:59:50Z', expiresAt: '2026-12-06T00:00:50Z',
      minGeneration: 1, revokedGrantIds: [], revokedPackageIds: [], revokedTasks: [], ...over,
    };
    return { ...p, signature: signPayloadEd25519(p, privateKeyPem) };
  };

  fs.writeFileSync(trustPath, JSON.stringify({
    schema: 1, authorityId: 'ctrl-01', authorityKind: 'prod-authority',
    hostId: 'exec-node-01', publicKeys: { k1: publicKeyPem },
    expectedBuildManifestSha256: currentBuild.manifestSha256, maxOfflineGraceSeconds: 60,
  }));
  fs.writeFileSync(grantPath, JSON.stringify(signGrant()));
  fs.writeFileSync(revPath, JSON.stringify(signRev(1)));

  // R06: Automatic watermark ratchet on signed epoch 2 revocation blocks epoch 1 replay
  const wm = { lastRevocationEpoch: 0, lastGrantGeneration: 0 };
  const callAuth = (extra = {}) => verifyManagedAuthorizationAsync({
    trustConfigPath: trustPath, grantPath, revocationPath: revPath,
    workspace: ws, gitCommonDir: path.join(ws, '.git'),
    buildManifestSha256: currentBuild.manifestSha256, buildImmutable: true,
    sessionId: 'sess-1', nowMs, watermarks: wm, currentUid: 61001,
    checkWritable: () => ({ immutable: true, reason: null }), ...extra,
  });
  const r06s1 = await callAuth();
  fs.writeFileSync(revPath, JSON.stringify(signRev(2, { revokedGrantIds: ['g-r06'] })));
  const r06s2 = await callAuth();
  fs.writeFileSync(revPath, JSON.stringify(signRev(1)));
  const r06s4 = await callAuth();
  assert.equal(r06s1.ok, true);
  assert.equal(r06s2.reason, 'grant-revoked');
  assert.equal(r06s4.reason, 'revocation-rollback-detected');
  checks.push({ id: 'D3-R06', input: 'epoch1->epoch2(revoked)->epoch1 replay', output: r06s4, verdict: 'PASS' });

  // R07: External acceptance policy fails closed on missing reviewerAuth / lab-authority / cross-scope
  const r07Lab = evaluateExternalAcceptancePolicy({
    candidateSha: 'b'.repeat(40),
    nowMs,
    envelopeVerify: { status: 'PASS', taskId: 'TASK-01', attempt: 1, candidateHeadSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), evidenceBinding: 'git-objects-verified', acceptance: { deliveryEligible: true, evidenceConsumed: true } },
    authContext: { ok: true, identityTrust: 'authority-authorized', authorityKind: 'lab-authority', grant: { grantId: 'g1', project: 'p1', taskId: 'TASK-01', attempt: 1, role: 'executor', issuedAt: '2026-12-05T23:55:00Z', expiresAt: '2026-12-06T00:30:00Z' } },
    reviewerAuth: null,
    reviewEvidence: { status: 'PASS', identityTrust: 'authority-authorized', executorSessionId: 'e1', reviewerSessionId: 'r1' },
    ciEvidence: { status: 'PASS', candidateSha: 'b'.repeat(40) },
    acceptanceGateDecision: { ok: true, toState: 'ACCEPTED' },
  });
  assert.equal(r07Lab.accepted, false);
  assert.ok(r07Lab.reasons.includes('reviewer-auth-missing'));
  assert.ok(r07Lab.reasons.includes('experimental-authority-not-allowed-for-formal-acceptance'));
  checks.push({ id: 'D3-R07', input: 'lab-authority + null reviewerAuth + self-reported review trust', output: r07Lab, verdict: 'PASS' });

  // R08: Grant batch scope refuses cross-task and broad write/governance-batch ops
  const r08 = authorizeBatchPlanForGrant(
    { taskId: 'TASK-OTHER', steps: [{ op: 'envelope-show', flags: { 'task-id': 'TASK-OTHER' } }] },
    { taskId: 'TASK-01', attempt: 1, packageId: 'pkg-01', role: 'executor', workspace: '/ws', allowedOps: ['write', 'governance-batch', 'envelope-show'] },
  );
  assert.equal(r08.ok, false);
  assert.equal(r08.reason, 'batch-task-id-mismatch');
  checks.push({ id: 'D3-R08', input: 'TASK-01 grant executing TASK-OTHER batch', output: r08, verdict: 'PASS' });

  // R09: Managed entrypoint consistency (unknown tool, revoked user_bash, closed session fencing)
  fs.writeFileSync(revPath, JSON.stringify(signRev(3)));
  const host = createMockHost(ws, 'sess-1');
  const ext = createDeepStackExtension({
    deepstackRoot: repoRoot, expectedManifestPath: manifestPath, expectedManifestSha256: currentBuild.manifestSha256,
    managedExperimental: true, trustConfigPath: trustPath, grantPath, revocationPath: revPath,
    currentUid: 61001, checkWritable: () => ({ immutable: true, reason: null }), now: () => nowMs, env: {},
  });
  ext.register(host.pi);
  await host.emit('session_start', { reason: 'startup' });
  const [psBlk] = await host.emit('tool_call', { toolName: 'powershell', input: { command: 'whoami' } });
  fs.writeFileSync(revPath, JSON.stringify(signRev(4, { revokedGrantIds: ['g-r06'] })));
  const [ubBlk] = await host.emit('user_bash', { command: 'echo pwn', excludeFromContext: false });
  fs.writeFileSync(revPath, JSON.stringify(signRev(5)));
  await host.emit('session_shutdown', {});
  const [lateBlk] = await host.emit('tool_call', { toolName: 'read', input: { path: 'README.md' } });
  assert.equal(psBlk?.block, true);
  assert.equal(ubBlk?.result?.exitCode, 126);
  assert.equal(lateBlk?.block, true);
  checks.push({ id: 'D3-R09', input: 'powershell + revoked user_bash + post-shutdown tool_call', output: { psBlocked: true, ubExit: ubBlk.result.exitCode, lateBlocked: true }, verdict: 'PASS' });

  // R10: Writable ancestor directory fails closed even with valid SHA-256
  const r10 = await verifyBuildManifestAsync(repoRoot, currentBuild, {
    expectedManifestSha256: currentBuild.manifestSha256,
    requireImmutable: true,
    currentUid: 61001,
    checkWritable: (p) => (path.resolve(p) === path.resolve(repoRoot) || path.resolve(p).startsWith(path.resolve(repoRoot) + path.sep)
      ? { immutable: true, reason: null }
      : { immutable: false, reason: 'writable-ancestor' }),
  });
  assert.equal(r10.ok, false);
  assert.match(r10.reason, /build-not-immutable:ancestor-/);
  checks.push({ id: 'D3-R10', input: 'hash-valid build with writable ancestor directory', output: { ok: r10.ok, reason: r10.reason }, verdict: 'PASS' });

  // R12: Spawn and confirm exited real child pid is non-live (no hardcoded 4242)
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', shell: false });
  assert.equal(child.status, 0);
  let dead = false;
  try { process.kill(child.pid, 0); } catch (e) { if (e?.code === 'ESRCH') dead = true; }
  assert.equal(dead, true);
  checks.push({ id: 'D3-R12', input: 'ephemeral exited child pid check', output: { pid: child.pid, esrchConfirmed: dead }, verdict: 'PASS' });

  const report = {
    schema: 1,
    phase: 'D3-R1',
    buildIdentity: {
      manifestSha256: currentBuild.manifestSha256,
      fileCount: currentBuild.fileCount,
    },
    exitCode: 0,
    allPassed: checks.every((c) => c.verdict === 'PASS'),
    checks,
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
