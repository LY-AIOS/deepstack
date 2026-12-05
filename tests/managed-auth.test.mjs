import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../lib/git-env.mjs';
import {
  computeBuildManifestAsync,
  verifyBuildManifestAsync,
} from '../lib/build-manifest.mjs';
import {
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

function createMockHost(cwd, sessionId = 'sess-d3-1') {
  const handlers = new Map();
  const statuses = new Map();
  const widgets = new Map();
  const notices = [];
  const pi = {
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    registerCommand() {},
  };
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => path.join(cwd, `${sessionId}.jsonl`) },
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
  return { pi, statuses, widgets, notices, emit };
}

test('T-D3-10 full-artifact pinned manifest catches non-entry tampering, extra files, missing scripts, and writable builds', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3-manifest-'));
  const buildDir = path.join(base, 'pinned-build');
  const agentDir = path.join(base, 'agent-pinned');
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
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // Passing check with mock non-writable filesystem + non-root UID
    const okRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: true, reason: null }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.immutable, true);

    // Hash-correct build MUST still fail when writable by execution UID
    const writableRes = await verifyBuildManifestAsync(buildDir, manifest, {
      expectedManifestSha256: instJson.manifestSha256,
      requireImmutable: true,
      currentUid: 61001,
      checkWritable: () => ({ immutable: false, reason: 'writable-by-execution-uid' }),
    });
    assert.equal(writableRes.ok, false);
    assert.match(writableRes.reason, /build-not-immutable/);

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

test('D3-B / T-D3-3 / T-D3-9 / T-D3-11 / T-D3-14 Ed25519 grant, revocation, partition, rollback & UID binding fail closed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d3-auth-'));
  const repo = path.join(base, 'ws-1');
  const otherRepo = path.join(base, 'ws-2');
  const trustDir = path.join(base, 'trust');
  try {
    initRepo(repo);
    initRepo(otherRepo);
    fs.mkdirSync(trustDir, { recursive: true });
    const manifestSha = 'a'.repeat(64);
    const { publicKeyPem, privateKeyPem } = makeEd25519Pair();
    const attackerPair = makeEd25519Pair();

    const nowMs = Date.parse('2026-12-05T12:00:00Z');
    const trustConfig = {
      schema: 1,
      authorityId: 'lab-ctrl-01',
      authorityKind: 'lab-authority',
      hostId: 'exec-lab-01',
      publicKeys: { k1: publicKeyPem },
      expectedBuildManifestSha256: manifestSha,
      maxOfflineGraceSeconds: 30,
    };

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
        allowedOps: ['read', 'write', 'bash', 'governance-batch'],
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
    fs.writeFileSync(trustPath, JSON.stringify(trustConfig, null, 2));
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

    // Valid authorization succeeds and updates watermarks
    const valid = await callVerify();
    assert.equal(valid.ok, true);
    assert.equal(valid.identityTrust, 'authority-authorized');
    assert.equal(valid.authorityKind, 'lab-authority');
    assert.equal(watermarks.lastRevocationEpoch, 1);

    // T-D3-11: cross-UID reuse fails closed even with valid signature + sessionId
    const crossUid = await callVerify({ currentUid: 61002 });
    assert.equal(crossUid.ok, false);
    assert.equal(crossUid.reason, 'grant-os-uid-mismatch');
    assert.equal(crossUid.identityTrust, 'caller-declared');

    // Cross-workspace reuse fails closed
    const crossWs = await callVerify({ workspace: otherRepo, gitCommonDir: path.join(otherRepo, '.git') });
    assert.equal(crossWs.ok, false);
    assert.equal(crossWs.reason, 'grant-workspace-mismatch');

    // T-D3-14: forged signature fails closed
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant({}, attackerPair.privateKeyPem), null, 2));
    const forged = await callVerify();
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, 'grant-signature-invalid');

    // Restore valid grant, test T-D3-9: control-plane partition (revocation stale past maxOfflineGraceSeconds)
    fs.writeFileSync(grantPath, JSON.stringify(makeGrant(), null, 2));
    const partitioned = await callVerify({ nowMs: nowMs + 45_000 });
    assert.equal(partitioned.ok, false);
    assert.equal(partitioned.reason, 'revocation-stale-or-control-partition');

    // Advance revocation to epoch 2 revoking grant g-101, then attempt rollback to epoch 1
    fs.writeFileSync(revPath, JSON.stringify(makeRevocation({ epoch: 2, revokedGrantIds: ['g-101'] }), null, 2));
    const revoked = await callVerify();
    assert.equal(revoked.ok, false);
    assert.equal(revoked.reason, 'grant-revoked');

    // Advance watermarks manually as if epoch 2 was seen, then replay epoch 1 revocation
    watermarks.lastRevocationEpoch = 2;
    fs.writeFileSync(revPath, JSON.stringify(makeRevocation({ epoch: 1 }), null, 2));
    const rollback = await callVerify();
    assert.equal(rollback.ok, false);
    assert.equal(rollback.reason, 'revocation-rollback-detected');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('T-D3-13 external acceptance gate refuses structural deliveryEligible=true when identity or evidence is untrusted', () => {
  const baseEnvelope = {
    status: 'PASS',
    evidenceBinding: 'git-objects-verified',
    acceptance: { deliveryEligible: true, evidenceConsumed: true },
  };
  const baseReview = { status: 'PASS', reviewerSessionId: 'rev-1', executorSessionId: 'exec-1', identityTrust: 'authority-authorized' };
  const baseCi = { status: 'PASS', candidateSha: 'b'.repeat(40) };
  const baseGate = { ok: true, toState: 'ACCEPTED' };
  const trustedAuth = { ok: true, identityTrust: 'authority-authorized' };

  const ok = evaluateExternalAcceptancePolicy({
    envelopeVerify: baseEnvelope,
    authContext: trustedAuth,
    reviewEvidence: baseReview,
    ciEvidence: baseCi,
    candidateSha: 'b'.repeat(40),
    acceptanceGateDecision: baseGate,
  });
  assert.equal(ok.accepted, true);

  // caller-declared executor refused despite structural deliveryEligible=true
  const untrustedExec = evaluateExternalAcceptancePolicy({
    envelopeVerify: baseEnvelope,
    authContext: { ok: false, identityTrust: 'caller-declared' },
    reviewEvidence: baseReview,
    ciEvidence: baseCi,
    candidateSha: 'b'.repeat(40),
    acceptanceGateDecision: baseGate,
  });
  assert.equal(untrustedExec.accepted, false);
  assert.ok(untrustedExec.reasons.includes('executor-identity-not-authority-authorized'));

  // evidenceConsumed=false refused despite structural deliveryEligible=true
  const unconsumed = evaluateExternalAcceptancePolicy({
    envelopeVerify: { ...baseEnvelope, acceptance: { deliveryEligible: true, evidenceConsumed: false } },
    authContext: trustedAuth,
    reviewEvidence: baseReview,
    ciEvidence: baseCi,
    candidateSha: 'b'.repeat(40),
    acceptanceGateDecision: baseGate,
  });
  assert.equal(unconsumed.accepted, false);
  assert.ok(unconsumed.reasons.includes('evidence-not-consumed'));
});

test('Extension managed-experimental mode enforces startup full-build check + hot tool_call revocation & role guard', async () => {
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

    const grantPayload = {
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
      allowedOps: ['read', 'write', 'bash', 'governance-batch'],
      audience: { hostId: 'exec-lab-01', osUid: 61001 },
      buildManifestSha256: manifest.manifestSha256,
      issuedAt: '2026-12-05T11:55:00Z',
      expiresAt: '2026-12-05T12:10:00Z',
    };
    fs.writeFileSync(grantPath, JSON.stringify({ ...grantPayload, signature: signPayloadEd25519(grantPayload, privateKeyPem) }));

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
    const ext = createDeepStackExtension({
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
    assert.match(host.statuses.get('deepstack'), /Managed:YES\(lab-authority\)/);

    const [allowRes] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/app.js', content: 'ok' } });
    assert.equal(allowRes, undefined);

    // Mid-session revocation immediately blocks next write tool call!
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 2, revokedGrantIds: ['g-ext-1'] })));
    const [blkRevoked] = await host.emit('tool_call', { toolName: 'write', input: { path: 'src/app.js', content: 'bad' } });
    assert.equal(blkRevoked?.block, true);
    assert.match(blkRevoked.reason, /grant-revoked/);
    assert.match(host.statuses.get('deepstack'), /Managed:NO/);

    // Partition (clock past grace window) also blocks bash!
    fs.writeFileSync(revPath, JSON.stringify(makeRev({ epoch: 3 })));
    nowMs += 40_000;
    const [blkBash] = await host.emit('tool_call', { toolName: 'bash', input: { command: 'echo hi' } });
    assert.equal(blkBash?.block, true);
    assert.match(blkBash.reason, /revocation-stale-or-control-partition/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
