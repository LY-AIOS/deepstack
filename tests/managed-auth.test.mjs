import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import {
  computeBuildManifestAsync,
  verifyBuildManifestAsync,
} from '../lib/build-manifest.mjs';
import {
  authorizeBatchPlanForGrant,
  evaluateExternalAcceptancePolicy,
  signPayloadEd25519,
  verifyManagedAuthorizationAsync,
} from '../lib/managed-auth.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installerPath = path.join(root, 'extensions', 'deepstack-pi', 'install.mjs');

function makeEd25519Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function copyDeepStackTree(dst) {
  fs.mkdirSync(path.join(dst, 'extensions', 'deepstack-pi', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dst, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dst, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(dst, 'package.json'));
  fs.copyFileSync(path.join(root, 'plugin.json'), path.join(dst, 'plugin.json'));
  fs.cpSync(path.join(root, 'extensions', 'deepstack-pi'), path.join(dst, 'extensions', 'deepstack-pi'), { recursive: true });
  fs.cpSync(path.join(root, 'lib'), path.join(dst, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'governance-batch.mjs'), path.join(dst, 'scripts', 'governance-batch.mjs'));
  fs.copyFileSync(path.join(root, 'scripts', 'writer-lease.mjs'), path.join(dst, 'scripts', 'writer-lease.mjs'));
  fs.copyFileSync(path.join(root, 'scripts', 'task-envelope.mjs'), path.join(dst, 'scripts', 'task-envelope.mjs'));
}

function initRepo(dir, files = { 'README.md': 'seed\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  const g = (args) => {
    const res = spawnGit(args, { cwd: dir });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res;
  };
  g(['init']);
  g(['add', '.']);
  g(['-c', 'user.email=t@d.local', '-c', 'user.name=t', 'commit', '-m', 'init']);
}

function createMockHost(cwd, initialSessionId = 'sess-d3-1') {
  let sessionId = initialSessionId;
  const handlers = new Map();
  const commands = new Map();
  const statuses = new Map();
  const widgets = new Map();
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
      setWidget: (k, v) => widgets.set(k, v),
      notify: (m, l = 'info') => notices.push({ m, l }),
    },
  };
  const emit = async (ev, payload = {}) => {
    const out = [];
    for (const fn of handlers.get(ev) || []) out.push(await fn(payload, ctx));
    return out;
  };
  const runCmd = async (name, args = '') => commands.get(name)?.handler(args, ctx);
  return {
    pi,
    ctx,
    statuses,
    widgets,
    notices,
    emit,
    runCmd,
    setSessionId: (nextId) => { sessionId = nextId; },
  };
}

test('T-D3-10 & D3-R10 full-artifact pinned manifest catches non-entry tampering, writable ancestors, loader mismatch & NODE_OPTIONS', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3-manifest-'));
  const parentRoot = path.join(base, 'parent');
  const buildDir = path.join(parentRoot, 'pinned-build');
  const agentDir = path.join(parentRoot, 'agent-pinned');
  try {
    copyDeepStackTree(buildDir);
    const inst = spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--install', '--mode', 'pinned', '--source-root', buildDir, '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    );
    assert.equal(inst.status, 0, inst.stderr);
    const instJson = JSON.parse(inst.stdout);
    assert.ok(instJson.manifestSha256 && instJson.manifestSha256.length === 64);
    assert.ok(instJson.artifactCount >= 10);

    const manifestPath = path.join(agentDir, 'extensions', 'deepstack-pi', 'build-manifest.json');
    const loaderDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    const loaderEntryPath = path.join(loaderDir, 'index.js');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // Passing check with mock non-writable full tree + ancestors + non-root UID + pinned loader
    const okRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      loaderDir,
      loaderEntryPath,
      expectedManifestPath: manifestPath,
      runtimeExecutablePath: process.execPath,
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.immutable, true);

    // D3-R10 counterexample 1: writable ancestor directory above build root MUST fail even when hashes & leaf perms match
    const ancestorRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: (p) => {
        if (path.resolve(p) === path.resolve(parentRoot)) {
          return { immutable: false, reason: 'owned-by-execution-uid' };
        }
        return { immutable: true, reason: null };
      },
    });
    assert.equal(ancestorRes.ok, false);
    assert.match(ancestorRes.reason, /build-not-immutable:ancestor-owned-by-execution-uid/);

    // D3-R10 counterexample 2: loader pointing to different build target MUST fail
    const evilLoader = path.join(base, 'evil-loader-index.js');
    fs.writeFileSync(evilLoader, "export default function() {}\n");
    const badLoaderRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      loaderDir,
      loaderEntryPath: evilLoader,
      expectedManifestPath: manifestPath,
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
    });
    assert.equal(badLoaderRes.ok, false);
    assert.equal(badLoaderRes.reason, 'loader-target-mismatch');

    // D3-R10 counterexample 3: mutable runtime executable MUST fail closed
    const badRuntimeRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      loaderDir,
      loaderEntryPath,
      expectedManifestPath: manifestPath,
      runtimeExecutablePath: '/opt/mutable/node',
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: (p) => (
        path.resolve(p).includes('mutable')
          ? { immutable: false, reason: 'owned-by-execution-uid' }
          : { immutable: true, reason: null }
      ),
    });
    assert.equal(badRuntimeRes.ok, false);
    assert.match(badRuntimeRes.reason, /build-not-immutable:runtime-/);

    // D3-R10 counterexample 4: createDeepStackExtension rejects deepstackRoot != actually loaded module root
    const extMismatched = createDeepStackExtension({
      deepstackRoot: buildDir,
      expectedManifestPath: manifestPath,
      expectedManifestSha256: instJson.manifestSha256,
      managedExperimental: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
      env: {},
    });
    const mismatchVerify = await extMismatched.verifyBuildIdentityAsync(buildDir);
    assert.equal(mismatchVerify.ok, false);
    assert.equal(mismatchVerify.reason, 'loaded-module-root-mismatch');

    // D3-R10 counterexample 5: NODE_OPTIONS set in Managed mode is refused
    const extFromRepo = createDeepStackExtension({
      deepstackRoot: root,
      expectedManifestPath: manifestPath,
      expectedManifestSha256: instJson.manifestSha256,
      managedExperimental: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
      env: { NODE_OPTIONS: '--require=/tmp/hook.js' },
    });
    const nodeOptsVerify = await extFromRepo.verifyBuildIdentityAsync(root);
    assert.equal(nodeOptsVerify.ok, false);
    assert.equal(nodeOptsVerify.reason, 'unsafe-node-options-in-managed-mode');

    // Root execution UID (uid 0) must fail closed
    const rootRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      requireImmutable: true,
      currentUid: 0,
    });
    assert.equal(rootRes.ok, false);
    assert.match(rootRes.reason, /execution-uid-is-root/);

    // Mutate non-entry module (index.js untouched!)
    const nonEntryFile = path.join(buildDir, 'lib', 'managed-auth.mjs');
    const origContent = fs.readFileSync(nonEntryFile, 'utf8');
    fs.appendFileSync(nonEntryFile, '\n// backdoor\n');
    const stMod = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.equal(stMod.healthy, false);
    assert.ok(stMod.driftReasons.includes('manifest-drift:artifact-modified'));
    fs.writeFileSync(nonEntryFile, origContent, 'utf8');

    // Drop unexpected extra script inside closure
    const extraFile = path.join(buildDir, 'extensions', 'deepstack-pi', 'lib', 'evil-helper.js');
    fs.writeFileSync(extraFile, 'export const evil = 1;\n');
    const stExtra = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.equal(stExtra.healthy, false);
    assert.ok(stExtra.driftReasons.includes('manifest-drift:unexpected-extra-artifact'));
    fs.unlinkSync(extraFile);

    // Delete a core lib file
    fs.unlinkSync(path.join(buildDir, 'lib', 'build-manifest.mjs'));
    const stDel = JSON.parse(spawnSync(
      process.execPath,
      [installerPath, '--agent-dir', agentDir, '--status', '--compact'],
      { cwd: root, encoding: 'utf8', shell: false },
    ).stdout);
    assert.equal(stDel.healthy, false);
    assert.ok(stDel.driftReasons.includes('manifest-drift:artifact-missing'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('D3-B / D3-R06 / D3-R10 Ed25519 grant, automatic revocation watermark ratchet, authority floors & ancestor immutability', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3-auth-'));
  const repo = path.join(base, 'ws-1');
  const otherRepo = path.join(base, 'ws-2');
  const trustParent = path.join(base, 'trust-parent');
  const trustDir = path.join(trustParent, 'trust');
  try {
    initRepo(repo);
    initRepo(otherRepo);
    fs.mkdirSync(trustDir, { recursive: true });
    const manifestSha = 'a'.repeat(64);
    const { publicKeyPem, privateKeyPem } = makeEd25519Pair();
    const attackerPair = makeEd25519Pair();

    const nowMs = Date.parse('2026-12-05T12:00:00Z');
    const makeTrust = (extra = {}) => ({
      schema: 1,
      authorityId: 'lab-ctrl-01',
      authorityKind: 'lab-authority',
      hostId: 'exec-lab-01',
      publicKeys: { k1: publicKeyPem },
      expectedBuildManifestSha256: manifestSha,
      maxOfflineGraceSeconds: 30,
      ...extra,
    });

    const makeGrant = (overrides = {}, keyPem = privateKeyPem) => {
      const payload = {
        schema: 1,
        grantId: 'g-101',
        generation: 1,
        authorityId: 'lab-ctrl-01',
        authorityKind: 'lab-authority',
        keyId: 'k1',
        project: 'demo',
        packageId: 'pkg-01',
        taskId: 'DS-D3-TASK',
        attempt: 1,
        role: 'executor',
        workspace: repo,
        gitCommonDir: path.join(repo, '.git'),
        allowedOps: ['read', 'write', 'bash'],
        audience: { hostId: 'exec-lab-01', osUid: 61001 },
        hostSessionId: 'sess-real-1',
        buildManifestSha256: manifestSha,
        issuedAt: '2026-12-05T11:55:00Z',
        expiresAt: '2026-12-05T12:15:00Z',
        ...overrides,
      };
      return { ...payload, signature: signPayloadEd25519(payload, keyPem) };
    };

    const makeRevocation = (overrides = {}, keyPem = privateKeyPem) => {
      const payload = {
        schema: 1,
        authorityId: 'lab-ctrl-01',
        keyId: 'k1',
        epoch: 1,
        issuedAt: '2026-12-05T11:59:50Z',
        expiresAt: '2026-12-05T12:00:25Z',
        minGeneration: 1,
        revokedGrantIds: [],
        revokedPackageIds: [],
        revokedTasks: [],
        ...overrides,
      };
      return { ...payload, signature: signPayloadEd25519(payload, keyPem) };
    };

    const trustPath = path.join(trustDir, 'trust.json');
    const grantPath = path.join(trustDir, 'grant.json');
    const revPath = path.join(trustDir, 'revocation.json');
    fs.writeFileSync(trustPath, JSON.stringify(makeTrust(), null, 2));
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant(), null, 2));
    fs.writeFileSync(revPath, JSON.stringify(makeRevocation(), null, 2));

    const watermarks = { lastRevocationEpoch: 0, lastGrantGeneration: 0 };
    const callVerify = (extra = {}) => verifyManagedAuthorizationAsync({
      trustConfigPath: trustPath,
      grantPath,
      revocationPath: revPath,
      workspace: repo,
      gitCommonDir: path.join(repo, '.git'),
      buildManifestSha256: manifestSha,
      buildImmutable: true,
      sessionId: 'sess-real-1',
      nowMs,
      watermarks,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
      ...extra,
    });

    // D3-R10: writable ancestor above trust.json MUST fail closed
    const writableTrustAncestor = await callVerify({
      checkWritable: (p) => (
        path.resolve(p) === path.resolve(trustParent)
          ? { immutable: false, reason: 'owned-by-execution-uid' }
          : { immutable: true, reason: null }
      ),
    });
    assert.equal(writableTrustAncestor.ok, false);
    assert.match(writableTrustAncestor.reason, /trust-config-not-immutable:ancestor-/);

    // Step 1: epoch 1 valid grant passes
    const valid = await callVerify();
    assert.equal(valid.ok, true);
    assert.equal(valid.identityTrust, 'authority-authorized');
    assert.equal(valid.authorityKind, 'lab-authority');
    assert.equal(watermarks.lastRevocationEpoch, 1);

    // T-D3-11: cross-UID reuse fails closed
    const crossUid = await callVerify({ currentUid: 61002 });
    assert.equal(crossUid.ok, false);
    assert.equal(crossUid.reason, 'grant-os-uid-mismatch');
    assert.equal(crossUid.identityTrust, 'caller-declared');

    // Effective UID 0 and a root real UID are both untrusted execution identities.
    const effectiveRoot = await callVerify({ currentUid: undefined, currentEuid: 0, currentRealUid: 61001 });
    assert.equal(effectiveRoot.ok, false);
    assert.equal(effectiveRoot.reason, 'execution-uid-is-root');
    const realRoot = await callVerify({ currentUid: undefined, currentEuid: 61001, currentRealUid: 0 });
    assert.equal(realRoot.ok, false);
    assert.equal(realRoot.reason, 'execution-real-uid-is-root');
    const nullReal = await callVerify({ currentUid: undefined, currentEuid: 61001, currentRealUid: null });
    assert.equal(nullReal.ok, false);
    assert.equal(nullReal.reason, 'posix-real-uid-unavailable');

    // Cross-workspace reuse fails closed
    const crossWs = await callVerify({ workspace: otherRepo, gitCommonDir: path.join(otherRepo, '.git') });
    assert.equal(crossWs.ok, false);
    assert.equal(crossWs.reason, 'grant-workspace-mismatch');

    // T-D3-14: forged signature fails closed
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant({}, attackerPair.privateKeyPem), null, 2));
    const forged = await callVerify();
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, 'grant-signature-invalid');

    // Restore valid grant, test T-D3-9: control-plane partition
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant(), null, 2));
    const partitioned = await callVerify({ nowMs: nowMs + 45_000 });
    assert.equal(partitioned.ok, false);
    assert.equal(partitioned.reason, 'revocation-stale-or-control-partition');

    // D3-R06 Step 2: Epoch 2 signed revocation denies grant AND ratchets watermark automatically!
    fs.writeFileSync(revPath, JSON.stringify(makeRevocation({ epoch: 2, revokedGrantIds: ['g-101'] }), null, 2));
    const revoked = await callVerify();
    assert.equal(revoked.ok, false);
    assert.equal(revoked.reason, 'grant-revoked');
    assert.equal(watermarks.lastRevocationEpoch, 2);

    // D3-R06 Step 3-5: DO NOT manually mutate watermarks; replaying epoch 1 MUST fail with rollback!
    fs.writeFileSync(revPath, JSON.stringify(makeRevocation({ epoch: 1 }), null, 2));
    const rollback = await callVerify();
    assert.equal(rollback.ok, false);
    assert.equal(rollback.reason, 'revocation-rollback-detected');

    // D3-R06 cross-restart / fresh process anti-replay: external authority minRevocationEpoch floor in trustConfig
    fs.writeFileSync(trustPath, JSON.stringify(makeTrust({ minRevocationEpoch: 2, minGrantGeneration: 2 }), null, 2));
    const freshWatermarkReplay = await callVerify({ watermarks: { lastRevocationEpoch: 0, lastGrantGeneration: 0 } });
    assert.equal(freshWatermarkReplay.ok, false);
    assert.equal(freshWatermarkReplay.reason, 'revocation-rollback-detected');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('D3-R07 evaluateExternalAcceptancePolicy rejects all 10 adversarial counterexamples and accepts full verified evidence', () => {
  const candSha = 'b'.repeat(40);
  const treeSha = 'c'.repeat(40);
  const nowMs = Date.parse('2026-12-06T00:05:00Z');

  const validInputs = () => ({
    candidateSha: candSha,
    candidateTreeSha: treeSha,
    nowMs,
    envelopeVerify: {
      status: 'PASS',
      taskId: 'TASK-01',
      attempt: 1,
      candidateHeadSha: candSha,
      candidateTreeSha: treeSha,
      evidenceBinding: 'git-objects-verified',
      binding: { packageId: 'pkg-01' },
      acceptance: { deliveryEligible: true, evidenceConsumed: true },
    },
    authContext: {
      ok: true,
      identityTrust: 'authority-authorized',
      authorityKind: 'prod-authority',
      revocationEpoch: 1,
      grant: {
        grantId: 'g-exec-1',
        authorityId: 'authority-prod-1',
        authorityKind: 'prod-authority',
        project: 'proj-alpha',
        packageId: 'pkg-01',
        taskId: 'TASK-01',
        attempt: 1,
        role: 'executor',
        hostSessionId: 'exec-sess-1',
        audience: { hostId: 'exec-node-1', osUid: 2001 },
        issuedAt: '2026-12-06T00:00:00Z',
        expiresAt: '2026-12-06T00:30:00Z',
      },
    },
    reviewerAuth: {
      ok: true,
      identityTrust: 'authority-authorized',
      authorityKind: 'prod-authority',
      revocationEpoch: 1,
      grant: {
        grantId: 'g-rev-1',
        authorityId: 'authority-prod-1',
        authorityKind: 'prod-authority',
        project: 'proj-alpha',
        packageId: 'pkg-rev-01',
        taskId: 'TASK-01',
        attempt: 1,
        role: 'reviewer',
        hostSessionId: 'rev-sess-1',
        audience: { hostId: 'verify-node-1', osUid: 2002 },
        issuedAt: '2026-12-06T00:00:00Z',
        expiresAt: '2026-12-06T00:30:00Z',
      },
    },
    reviewEvidence: {
      status: 'PASS',
      project: 'proj-alpha',
      taskId: 'TASK-01',
      attempt: 1,
      candidateSha: candSha,
      candidateTreeSha: treeSha,
      grantId: 'g-rev-1',
      executorSessionId: 'exec-sess-1',
      reviewerSessionId: 'rev-sess-1',
      reviewedAt: '2026-12-06T00:04:00Z',
    },
    ciEvidence: { status: 'PASS', project: 'proj-alpha', taskId: 'TASK-01', candidateSha: candSha, candidateTreeSha: treeSha },
    acceptanceGateDecision: { ok: true, toState: 'ACCEPTED', project: 'proj-alpha', taskId: 'TASK-01', attempt: 1, candidateSha: candSha, candidateTreeSha: treeSha },
  });

  // Positive control: formal acceptance succeeds
  const pass = evaluateExternalAcceptancePolicy(validInputs());
  assert.equal(pass.accepted, true);
  assert.equal(pass.formalAcceptance, true);
  assert.equal(pass.trustAssumption, 'caller-must-supply-verified-inputs');

  // 1. Missing candidateSha
  const c1 = validInputs();
  c1.candidateSha = null;
  assert.ok(evaluateExternalAcceptancePolicy(c1).reasons.includes('candidate-sha-missing'));

  // 2. CI wrong candidate
  const c2 = validInputs();
  c2.ciEvidence.candidateSha = 'd'.repeat(40);
  assert.ok(evaluateExternalAcceptancePolicy(c2).reasons.includes('ci-candidate-sha-mismatch'));

  // 3. Missing reviewerAuth even when reviewEvidence claims identityTrust
  const c3 = validInputs();
  c3.reviewerAuth = null;
  c3.reviewEvidence.identityTrust = 'authority-authorized';
  assert.ok(evaluateExternalAcceptancePolicy(c3).reasons.includes('reviewer-auth-missing'));

  // 4. Missing executorSessionId / reviewerSessionId
  const c4 = validInputs();
  c4.reviewEvidence.reviewerSessionId = '';
  assert.ok(evaluateExternalAcceptancePolicy(c4).reasons.includes('reviewer-session-id-missing'));

  // 5. Same-session / same-grant / same-OS-identity self-review
  const c5 = validInputs();
  c5.reviewEvidence.reviewerSessionId = 'exec-sess-1';
  assert.ok(evaluateExternalAcceptancePolicy(c5).reasons.includes('forged-self-session-review'));

  // 6. Cross-project / task / attempt mixing
  const c6 = validInputs();
  c6.reviewerAuth.grant.project = 'proj-other';
  c6.reviewEvidence.attempt = 2;
  const r6 = evaluateExternalAcceptancePolicy(c6);
  assert.equal(r6.accepted, false);
  assert.ok(r6.reasons.includes('project-mismatch'));
  assert.ok(r6.reasons.includes('review-attempt-mismatch'));

  // 7. Incorrect role (executor pretending to be reviewer)
  const c7 = validInputs();
  c7.reviewerAuth.grant.role = 'executor';
  assert.ok(evaluateExternalAcceptancePolicy(c7).reasons.includes('reviewer-role-invalid'));

  // 8. reviewerAuth.ok=false even with self-claimed authority-authorized
  const c8 = validInputs();
  c8.reviewerAuth.ok = false;
  assert.ok(evaluateExternalAcceptancePolicy(c8).reasons.includes('reviewer-auth-not-ok'));

  // 9. Experimental lab-authority rejected in formal acceptance, and non-formal if lab-experimental
  const c9 = validInputs();
  c9.authContext.authorityKind = 'lab-authority';
  assert.ok(evaluateExternalAcceptancePolicy(c9).reasons.includes('experimental-authority-not-allowed-for-formal-acceptance'));
  const labOk = evaluateExternalAcceptancePolicy({ ...c9, acceptanceMode: 'lab-experimental' });
  assert.equal(labOk.accepted, true);
  assert.equal(labOk.formalAcceptance, false);

  // 10. Stale / expired grant and out-of-window review
  const c10 = validInputs();
  c10.nowMs = Date.parse('2026-12-06T01:00:00Z');
  c10.reviewEvidence.reviewedAt = '2026-12-06T00:59:00Z';
  const r10 = evaluateExternalAcceptancePolicy(c10);
  assert.equal(r10.accepted, false);
  assert.ok(r10.reasons.includes('executor-grant-expired'));
  assert.ok(r10.reasons.includes('reviewer-grant-expired'));
  assert.ok(r10.reasons.includes('review-timestamp-invalid-or-stale'));

  // Structural deliveryEligible=true with evidenceConsumed=false still refused
  const unconsumed = validInputs();
  unconsumed.envelopeVerify.acceptance.evidenceConsumed = false;
  assert.ok(evaluateExternalAcceptancePolicy(unconsumed).reasons.includes('evidence-not-consumed'));

  // Missing audience or missing acceptanceGateDecision.candidateSha in formal mode refused
  const noAudience = validInputs();
  delete noAudience.reviewerAuth.grant.audience;
  assert.ok(evaluateExternalAcceptancePolicy(noAudience).reasons.includes('reviewer-grant-audience-missing'));

  const noGateSha = validInputs();
  delete noGateSha.acceptanceGateDecision.candidateSha;
  assert.ok(evaluateExternalAcceptancePolicy(noGateSha).reasons.includes('acceptance-gate-candidate-sha-missing'));

  // P2-2 formal receipt completeness: every identity/task/attempt/SHA/tree/CI/gate
  // binding is required, not merely checked when present.
  const formalMissing = [
    ['candidateTreeSha', (x) => { delete x.candidateTreeSha; }, 'candidate-tree-sha-missing'],
    ['envelope candidateHeadSha', (x) => { delete x.envelopeVerify.candidateHeadSha; }, 'envelope-candidate-head-missing'],
    ['envelope packageId', (x) => { delete x.envelopeVerify.binding.packageId; }, 'envelope-package-id-missing'],
    ['executor authorityId', (x) => { delete x.authContext.grant.authorityId; }, 'executor-authority-id-missing'],
    ['reviewer authorityId', (x) => { delete x.reviewerAuth.grant.authorityId; }, 'reviewer-authority-id-missing'],
    ['executor authority kind', (x) => { x.authContext.authorityKind = 'other-authority'; }, 'executor-authority-kind-mismatch'],
    ['reviewer authority kind', (x) => { x.reviewerAuth.authorityKind = 'other-authority'; }, 'reviewer-authority-kind-mismatch'],
    ['executor packageId', (x) => { delete x.authContext.grant.packageId; }, 'executor-grant-package-id-missing'],
    ['reviewer packageId', (x) => { delete x.reviewerAuth.grant.packageId; }, 'reviewer-grant-package-id-missing'],
    ['executor session', (x) => { delete x.authContext.grant.hostSessionId; }, 'executor-grant-session-missing'],
    ['reviewer session', (x) => { delete x.reviewerAuth.grant.hostSessionId; }, 'reviewer-grant-session-missing'],
    ['executor revocation epoch', (x) => { delete x.authContext.revocationEpoch; }, 'executor-revocation-epoch-missing'],
    ['reviewer revocation epoch', (x) => { x.reviewerAuth.revocationEpoch = 0; }, 'reviewer-revocation-epoch-missing'],
    ['CI tree', (x) => { delete x.ciEvidence.candidateTreeSha; }, 'ci-candidate-tree-missing'],
    ['CI project', (x) => { delete x.ciEvidence.project; }, 'ci-project-missing'],
    ['gate tree', (x) => { delete x.acceptanceGateDecision.candidateTreeSha; }, 'acceptance-gate-candidate-tree-missing'],
    ['gate task', (x) => { delete x.acceptanceGateDecision.taskId; }, 'acceptance-gate-task-id-missing'],
    ['gate attempt', (x) => { delete x.acceptanceGateDecision.attempt; }, 'acceptance-gate-attempt-missing'],
    ['gate attempt zero', (x) => { x.acceptanceGateDecision.attempt = 0; }, 'acceptance-gate-attempt-invalid'],
    ['gate project', (x) => { delete x.acceptanceGateDecision.project; }, 'acceptance-gate-project-missing'],
  ];
  for (const [label, mutate, reason] of formalMissing) {
    const input = validInputs();
    mutate(input);
    const result = evaluateExternalAcceptancePolicy(input);
    assert.equal(result.accepted, false, `${label} must be refused in formal mode`);
    assert.ok(result.reasons.includes(reason), `${label} must report ${reason}: ${result.reasons.join(',')}`);
  }

  // Lab-experimental mode keeps its documented relaxed input contract: the same
  // missing formal-only fields must not fabricate formal acceptance but may pass lab.
  const relaxed = validInputs();
  delete relaxed.candidateTreeSha;
  delete relaxed.envelopeVerify.candidateHeadSha;
  delete relaxed.envelopeVerify.binding.packageId;
  delete relaxed.authContext.grant.authorityId;
  delete relaxed.authContext.grant.packageId;
  delete relaxed.authContext.grant.hostSessionId;
  delete relaxed.authContext.revocationEpoch;
  delete relaxed.reviewerAuth.grant.authorityId;
  delete relaxed.reviewerAuth.grant.packageId;
  delete relaxed.reviewerAuth.grant.hostSessionId;
  delete relaxed.reviewerAuth.revocationEpoch;
  delete relaxed.ciEvidence.candidateTreeSha;
  delete relaxed.ciEvidence.project;
  delete relaxed.acceptanceGateDecision.candidateTreeSha;
  delete relaxed.acceptanceGateDecision.taskId;
  delete relaxed.acceptanceGateDecision.attempt;
  delete relaxed.acceptanceGateDecision.project;
  const labRelaxed = evaluateExternalAcceptancePolicy({ ...relaxed, acceptanceMode: 'lab-experimental' });
  assert.equal(labRelaxed.accepted, true, labRelaxed.reasons.join(','));
  assert.equal(labRelaxed.formalAcceptance, false);
});

test('D3-R08 authorizeBatchPlanForGrant enforces task, attempt, package, role & per-op allowlists', () => {
  const execGrant = {
    taskId: 'TASK-A',
    attempt: 1,
    packageId: 'pkg-A',
    role: 'executor',
    workspace: '/ws/a',
    hostSessionId: 'exec-1',
    allowedOps: ['read', 'write', 'bash', 'governance-batch', 'envelope-show'],
  };

  // Broad `governance-batch` / `write` does NOT unlock envelope-escalate
  const broadRes = authorizeBatchPlanForGrant(
    { taskId: 'TASK-A', steps: [{ op: 'envelope-escalate', flags: { 'task-id': 'TASK-A', reason: 'stop', 'escalated-by': 'e' } }] },
    execGrant,
  );
  assert.equal(broadRes.ok, false);
  assert.equal(broadRes.reason, 'op-not-in-allowed-ops:envelope-escalate');

  // Cross-task plan rejected
  const crossTask = authorizeBatchPlanForGrant(
    { taskId: 'TASK-B', steps: [{ op: 'envelope-show', flags: { 'task-id': 'TASK-B' } }] },
    execGrant,
  );
  assert.equal(crossTask.ok, false);
  assert.equal(crossTask.reason, 'batch-task-id-mismatch');

  // Control-plane-only ops rejected even if smuggled in allowedOps
  const cpGrant = { ...execGrant, allowedOps: [...execGrant.allowedOps, 'envelope-create', 'lease-acquire', 'envelope-complete'] };
  assert.match(
    authorizeBatchPlanForGrant({ taskId: 'TASK-A', steps: [{ op: 'envelope-complete', flags: { 'task-id': 'TASK-A', attempt: 1 } }] }, cpGrant).reason,
    /^control-plane-only-op/,
  );

  // Scoped allowed op succeeds
  assert.equal(
    authorizeBatchPlanForGrant({ taskId: 'TASK-A', steps: [{ op: 'envelope-show', flags: { 'task-id': 'TASK-A' } }] }, execGrant).ok,
    true,
  );

  // Cross-attempt reviewer record-review rejected vs matching attempt accepted
  const revGrant = {
    taskId: 'TASK-A',
    attempt: 2,
    packageId: 'pkg-rev',
    role: 'reviewer',
    workspace: '/ws/rv',
    hostSessionId: 'rev-1',
    allowedOps: ['read', 'envelope-record-review'],
  };
  assert.equal(
    authorizeBatchPlanForGrant(
      { taskId: 'TASK-A', steps: [{ op: 'envelope-record-review', flags: { 'task-id': 'TASK-A', attempt: 1, 'reviewer-session-id': 'rev-1', 'executor-session-id': 'exec-1' } }] },
      revGrant,
    ).reason,
    'batch-attempt-mismatch',
  );
  assert.equal(
    authorizeBatchPlanForGrant(
      { taskId: 'TASK-A', steps: [{ op: 'envelope-record-review', flags: { 'task-id': 'TASK-A', attempt: 2, 'reviewer-session-id': 'rev-1', 'executor-session-id': 'exec-1' } }] },
      revGrant,
    ).ok,
    true,
  );
});

test('D3-R06 / D3-R08 / D3-R09 extension integration: cross-session watermark, batch scope, user_bash, unknown tools & closed session fencing', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3-ext-'));
  const buildDir = path.join(base, 'build');
  const repo = path.join(base, 'repo');
  const trustDir = path.join(base, 'trust');
  try {
    copyDeepStackTree(buildDir);
    initRepo(repo);
    fs.mkdirSync(trustDir, { recursive: true });
    const manifest = await computeBuildManifestAsync(buildDir);
    const manifestPath = path.join(base, 'build-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Import createDeepStackExtension FROM the verified pinned buildDir (D3-R10 loaded-module-root binding)
    const { createDeepStackExtension: createPinnedExt } = await import(
      pathToFileURL(path.join(buildDir, 'extensions', 'deepstack-pi', 'index.js')).href
    );

    const { publicKeyPem, privateKeyPem } = makeEd25519Pair();
    const trustPath = path.join(trustDir, 'trust.json');
    const grantPath = path.join(trustDir, 'grant.json');
    const revPath = path.join(trustDir, 'revocation.json');
    let nowMs = Date.parse('2026-12-05T12:00:00Z');

    fs.writeFileSync(trustPath, JSON.stringify({
      schema: 1,
      authorityId: 'lab-ctrl-01',
      authorityKind: 'lab-authority',
      hostId: 'exec-lab-01',
      publicKeys: { k1: publicKeyPem },
      expectedBuildManifestSha256: manifest.manifestSha256,
      maxOfflineGraceSeconds: 30,
    }));

    const makeGrant = (overrides = {}) => {
      const p = {
        schema: 1,
        grantId: 'g-ext-1',
        generation: 1,
        authorityId: 'lab-ctrl-01',
        authorityKind: 'lab-authority',
        keyId: 'k1',
        project: 'demo',
        packageId: 'pkg-ext',
        taskId: 'T-EXT',
        attempt: 1,
        role: 'executor',
        workspace: repo,
        gitCommonDir: path.join(repo, '.git'),
        allowedOps: ['read', 'write', 'bash', 'envelope-show'],
        audience: { hostId: 'exec-lab-01', osUid: 61001 },
        buildManifestSha256: manifest.manifestSha256,
        issuedAt: '2026-12-05T11:55:00Z',
        expiresAt: '2026-12-05T12:10:00Z',
        ...overrides,
      };
      return { ...p, signature: signPayloadEd25519(p, privateKeyPem) };
    };
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant()));

    const makeRev = (rev) => {
      const baseRev = {
        schema: 1,
        authorityId: 'lab-ctrl-01',
        keyId: 'k1',
        epoch: 1,
        issuedAt: '2026-12-05T11:59:55Z',
        expiresAt: '2026-12-05T12:00:25Z',
        minGeneration: 1,
        revokedGrantIds: [],
        revokedPackageIds: [],
        revokedTasks: [],
        ...rev,
      };
      return { ...baseRev, signature: signPayloadEd25519(baseRev, privateKeyPem) };
    };
    fs.writeFileSync(revPath, JSON.stringify(makeRev({})));

    const host = createMockHost(repo, 'sess-ext-1');
    const ext = createPinnedExt({
      deepstackRoot: buildDir,
      expectedManifestPath: manifestPath,
      expectedManifestSha256: manifest.manifestSha256,
      managedExperimental: true,
      trustConfigPath: trustPath,
      grantPath,
      revocationPath: revPath,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
      now: () => nowMs,
      env: {},
    });
    ext.register(host.pi);
    await host.emit('session_start', { reason: 'startup' });
    assert.match(host.statuses.get('deepstack'), /MANAGED/);

    // Allowed write & allowed bash succeed
    const [allowWrite] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/app.js', content: 'ok' } });
    assert.equal(allowWrite, undefined);
    const [allowUserBash] = await host.emit('user_bash', { command: 'echo ok', excludeFromContext: false });
    assert.equal(allowUserBash, undefined);

    // D3-R09: unknown/custom/MCP/powershell/nested/unnamed tools MUST fail closed when not in allowedOps
    for (const ev of [
      { toolName: '', input: {} },
      { toolName: 'powershell', input: { command: 'whoami' } },
      { toolName: 'mcp__fs__write', parentToolCallId: 'tc-1', input: { path: 'x' } },
      { toolName: 'custom_exec', input: {} },
    ]) {
      const [res] = await host.emit('tool_call', ev);
      assert.equal(res?.block, true, `expected block for ${ev.toolName}`);
      assert.match(res.reason, /explicit op allowlist required|lacks explicit shell op|unnamed\/empty tool/);
    }

    // D3-R08: /deepstack-batch targeting wrong task or disallowed op is BLOCKED
    const crossTaskPlan = path.join(repo, 'cross-task-plan.json');
    fs.writeFileSync(crossTaskPlan, JSON.stringify({
      taskId: 'T-OTHER',
      steps: [{ op: 'envelope-show', flags: { 'task-id': 'T-OTHER' } }],
    }));
    await host.runCmd('deepstack-batch', crossTaskPlan);
    assert.match(host.notices.at(-1)?.m || '', /BLOCKED batch plan \(batch-task-id-mismatch\)/);

    // D3-R09: mid-session revocation immediately blocks user_bash EVEN under observe policy
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 2, revokedGrantIds: ['g-ext-1'] })));
    const [blkUserBash] = await host.emit('user_bash', { command: 'echo hi', excludeFromContext: false });
    assert.equal(blkUserBash?.result?.exitCode, 126);
    assert.match(blkUserBash?.result?.output || '', /grant-revoked/);

    // Even `read` tool_call is blocked after revocation in Managed mode
    const [blkRead] = await host.emit('tool_call', { toolName: 'read', input: { path: 'README.md' } });
    assert.equal(blkRead?.block, true);
    assert.match(blkRead.reason, /grant-revoked/);

    // D3-R06: reload/fork/sibling session trying to replay epoch 1 revocation is REJECTED by shared watermarks
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 1 })));
    host.setSessionId('sess-ext-fork');
    await host.emit('session_start', { reason: 'fork' });
    assert.match(host.statuses.get('deepstack'), /Managed:NO/);
    const [blkFork] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/x.js', content: 'bad' } });
    assert.equal(blkFork?.block, true);
    assert.match(blkFork.reason, /revocation-rollback-detected/);

    // Restore epoch 3 unrevoked so we can test D3-R09 closed-session fencing cleanly
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 3 })));
    await host.emit('session_start', { reason: 'reload' });
    assert.match(host.statuses.get('deepstack'), /MANAGED/);

    // D3-R09: session_shutdown permanently fences late tool_call, user_bash & batch without resurrecting,
    // even if post-shutdown lifecycle hooks (model_select/before_agent_start/agent_end/agent_settled) or status fire!
    await host.emit('session_shutdown', {});
    await host.emit('model_select', { model: { provider: 'test', id: 'm1' } });
    await host.emit('before_agent_start', { messageType: 'user', prompt: 'late' });
    await host.emit('agent_end', {});
    await host.emit('agent_settled', { aborted: false });
    await host.runCmd('deepstack-status', '');
    const [lateTool] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/late.js', content: 'no' } });
    assert.equal(lateTool?.block, true);
    assert.match(lateTool.reason, /closed or invalidated/);

    const [lateUserBash] = await host.emit('user_bash', { command: 'echo late', excludeFromContext: false });
    assert.equal(lateUserBash?.result?.exitCode, 126);
    assert.match(lateUserBash?.result?.output || '', /closed or invalidated/);

    await host.runCmd('deepstack-batch', crossTaskPlan);
    assert.match(host.notices.at(-1)?.m || '', /closed or invalidated/);

    // D3-R09: session_before_switch also fences late tool_call without resurrecting
    host.setSessionId('sess-ext-switch');
    await host.emit('session_start', { reason: 'startup' });
    assert.match(host.statuses.get('deepstack'), /MANAGED/);
    await host.emit('session_before_switch', {});
    const [afterSwitch] = await host.emit('tool_call', { toolName: 'bash', input: { command: 'echo switched' } });
    assert.equal(afterSwitch?.block, true);
    assert.match(afterSwitch.reason, /closed or invalidated/);

    // Partition test after fresh session_start
    host.setSessionId('sess-ext-2');
    await host.emit('session_start', { reason: 'startup' });
    nowMs += 40_000;
    const [blkBash] = await host.emit('tool_call', { toolName: 'bash', input: { command: 'echo hi' } });
    assert.equal(blkBash?.block, true);
    assert.match(blkBash.reason, /revocation-stale-or-control-partition/);

    // D3-R09: reviewer role cannot write or execute bash or user_bash even if allowedOps is overly broad
    nowMs -= 40_000;
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 4 })));
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant({
      grantId: 'g-rev-only',
      role: 'reviewer',
      allowedOps: ['read', 'write', 'bash', 'user_bash', 'envelope-record-review'],
    })));
    host.setSessionId('sess-ext-rev');
    await host.emit('session_start', { reason: 'startup' });
    const [revWrite] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/x.js', content: 'no' } });
    assert.equal(revWrite?.block, true);
    assert.match(revWrite.reason, /reviewer role is strictly read-only/);
    const [revBash] = await host.emit('tool_call', { toolName: 'bash', input: { command: 'echo no' } });
    assert.equal(revBash?.block, true);
    assert.match(revBash.reason, /reviewer role cannot execute shell tools/);
    const [revUserBash] = await host.emit('user_bash', { command: 'echo no', excludeFromContext: false });
    assert.equal(revUserBash?.result?.exitCode, 126);
    assert.match(revUserBash?.result?.output || '', /reviewer/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P1 regression: managed-style identity reaches the kernel W_OK probe; realUid=null fails closed', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX uid semantics');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-uid-probe-'));
  try {
    const preload = path.join(dir, 'preload.mjs');
    const probe = path.join(dir, 'probe.mjs');
    const buildManifestUrl = pathToFileURL(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'lib', 'build-manifest.mjs')).href;
    fs.writeFileSync(preload, [
      "import fs from 'node:fs/promises';",
      'globalThis.__dsAccessCalls = 0;',
      'fs.lstat = async () => ({ uid: 999999, gid: 999999, mode: 0o640, isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false });',
      'fs.access = async () => {',
      '  globalThis.__dsAccessCalls += 1;',
      "  if (process.env.DS_FAKE_ACCESS === 'allow') return;",
      "  const err = new Error('EACCES'); err.code = 'EACCES'; throw err;",
      '};',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(probe, [
      `import { checkPathImmutableAsync, resolveExecutionIdentity } from ${JSON.stringify(buildManifestUrl)};`,
      'const identity = resolveExecutionIdentity({ currentRealUid: null, currentEuid: 1000 });',
      "const nullReal = await checkPathImmutableAsync('/fake/path', { currentUid: process.getuid(), currentEuid: process.geteuid(), currentRealUid: null });",
      "const probeResult = await checkPathImmutableAsync('/fake/path', { currentUid: process.getuid(), currentEuid: process.geteuid(), currentRealUid: process.getuid() });",
      'console.log(JSON.stringify({ identity, nullReal, probeResult, calls: globalThis.__dsAccessCalls }));',
      '',
    ].join('\n'), 'utf8');

    const run = (mode) => spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, probe],
      {
        cwd: dir,
        encoding: 'utf8',
        shell: false,
        env: { ...process.env, DS_FAKE_ACCESS: mode },
      },
    );

    const allowed = run('allow');
    assert.equal(allowed.status, 0, allowed.stderr);
    const allowedOut = JSON.parse(allowed.stdout);
    assert.equal(allowedOut.identity.realUid, null);
    assert.equal(allowedOut.nullReal.reason, 'posix-real-uid-unavailable');
    assert.equal(allowedOut.probeResult.reason, 'writable-by-execution-uid');
    assert.equal(allowedOut.calls, 1);

    const denied = run('deny');
    assert.equal(denied.status, 0, denied.stderr);
    const deniedOut = JSON.parse(denied.stdout);
    assert.equal(deniedOut.probeResult.immutable, true);
    assert.equal(deniedOut.calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
