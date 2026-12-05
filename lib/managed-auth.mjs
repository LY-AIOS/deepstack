/**
 * Pure Node.js Ed25519 external authority grant & revocation consumer (D3-B / Option B).
 *
 * Strictly zero external npm dependencies, zero hidden network calls, zero sync I/O,
 * and zero persistent server/scheduler/authority state. Signing private keys must NEVER
 * reside inside agent-readable workspaces, process environments, or trust configs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, checkPathImmutableAsync } from './build-manifest.mjs';

export const MANAGED_AUTH_SCHEMA = 1;
export const VALID_ROLES = new Set(['executor', 'verifier', 'reviewer']);

export function canonicalizePayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return canonicalJson(obj ?? null);
  }
  const clone = {};
  for (const key of Object.keys(obj)) {
    if (key === 'signature') continue;
    clone[key] = obj[key];
  }
  return canonicalJson(clone);
}

export function signPayloadEd25519(payload, privateKeyPem) {
  const data = Buffer.from(canonicalizePayload(payload), 'utf8');
  return crypto.sign(null, data, privateKeyPem).toString('base64');
}

export function verifyEd25519Signature(payload, signatureBase64, publicKeyPem) {
  if (typeof signatureBase64 !== 'string' || !signatureBase64.trim() || typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    return false;
  }
  try {
    const data = Buffer.from(canonicalizePayload(payload), 'utf8');
    const sig = Buffer.from(signatureBase64, 'base64');
    return crypto.verify(null, data, publicKeyPem, sig);
  } catch {
    return false;
  }
}

async function readRegularJsonAsync(filePath) {
  const st = await fs.lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`not-regular-file:${filePath}`);
  }
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

async function resolveRealOrFallbackAsync(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function checkFileAndDirImmutableAsync(filePath, options) {
  const abs = path.resolve(filePath);
  const dirCheck = await checkPathImmutableAsync(path.dirname(abs), options);
  if (!dirCheck.immutable) {
    return { immutable: false, reason: `dir-${dirCheck.reason}` };
  }
  const fileCheck = await checkPathImmutableAsync(abs, options);
  if (!fileCheck.immutable) {
    return { immutable: false, reason: `file-${fileCheck.reason}` };
  }
  return { immutable: true, reason: null };
}

function failAuth(reason, detail = null) {
  return {
    ok: false,
    identityTrust: 'caller-declared',
    authorityKind: null,
    reason,
    detail,
    grant: null,
    revocationEpoch: null,
  };
}

function sanitizeGrantSummary(grant) {
  return {
    grantId: grant.grantId,
    generation: grant.generation,
    authorityId: grant.authorityId,
    authorityKind: grant.authorityKind,
    project: grant.project,
    packageId: grant.packageId,
    taskId: grant.taskId,
    attempt: grant.attempt,
    role: grant.role,
    allowedOps: [...grant.allowedOps],
    workspace: grant.workspace,
    gitCommonDir: grant.gitCommonDir,
    audience: { ...grant.audience },
    expiresAt: grant.expiresAt,
  };
}

function checkGrantAgainstRevocation(grant, revocation) {
  if (Number.isInteger(revocation.minGeneration) && grant.generation < revocation.minGeneration) {
    return 'grant-generation-revoked';
  }
  if (Array.isArray(revocation.revokedGrantIds) && revocation.revokedGrantIds.includes(grant.grantId)) {
    return 'grant-revoked';
  }
  if (Array.isArray(revocation.revokedPackageIds) && revocation.revokedPackageIds.includes(grant.packageId)) {
    return 'package-revoked';
  }
  if (Array.isArray(revocation.revokedTasks)) {
    for (const entry of revocation.revokedTasks) {
      if (!entry || entry.taskId !== grant.taskId) continue;
      if (entry.upToAttempt === undefined || grant.attempt <= entry.upToAttempt) {
        return 'task-attempt-revoked';
      }
    }
  }
  return null;
}

export async function verifyManagedAuthorizationAsync(opts = {}) {
  const {
    trustConfigPath,
    grantPath,
    revocationPath,
    workspace,
    gitCommonDir,
    buildManifestSha256,
    buildImmutable,
    sessionId = null,
    nowMs = Date.now(),
    watermarks = null,
    currentUid,
    checkWritable,
  } = opts;

  if (!trustConfigPath || !grantPath || !revocationPath) {
    return failAuth('managed-auth-paths-missing');
  }

  const uid = Number.isInteger(currentUid)
    ? currentUid
    : (typeof process.getuid === 'function' ? process.getuid() : null);
  if (uid === null) return failAuth('posix-uid-unavailable');
  if (uid === 0) return failAuth('execution-uid-is-root');

  const immOpts = { currentUid: uid, checkWritable };

  // Trust config, grant, and revocation snapshot must all be immutable to the execution UID.
  for (const [label, p] of [['trust-config', trustConfigPath], ['grant', grantPath], ['revocation', revocationPath]]) {
    const imm = await checkFileAndDirImmutableAsync(p, immOpts);
    if (!imm.immutable) {
      return failAuth(`${label}-not-immutable:${imm.reason}`);
    }
  }

  let trustConfig;
  let grant;
  let revocation;
  try {
    trustConfig = await readRegularJsonAsync(trustConfigPath);
  } catch (error) {
    return failAuth('trust-config-unreadable', error.message);
  }
  try {
    grant = await readRegularJsonAsync(grantPath);
  } catch (error) {
    return failAuth('grant-unreadable', error.message);
  }
  try {
    revocation = await readRegularJsonAsync(revocationPath);
  } catch (error) {
    return failAuth('revocation-unreadable', error.message);
  }

  if (
    !trustConfig || trustConfig.schema !== MANAGED_AUTH_SCHEMA
    || typeof trustConfig.authorityId !== 'string' || !trustConfig.authorityId.trim()
    || typeof trustConfig.authorityKind !== 'string' || !trustConfig.authorityKind.trim()
    || typeof trustConfig.hostId !== 'string' || !trustConfig.hostId.trim()
    || !trustConfig.publicKeys || typeof trustConfig.publicKeys !== 'object'
    || typeof trustConfig.expectedBuildManifestSha256 !== 'string'
    || !Number.isFinite(trustConfig.maxOfflineGraceSeconds) || trustConfig.maxOfflineGraceSeconds <= 0
  ) {
    return failAuth('trust-config-invalid');
  }

  if (!buildImmutable) {
    return failAuth('build-not-immutable');
  }
  if (!buildManifestSha256 || buildManifestSha256 !== trustConfig.expectedBuildManifestSha256) {
    return failAuth('build-manifest-trust-mismatch');
  }

  if (
    !grant || grant.schema !== MANAGED_AUTH_SCHEMA
    || typeof grant.grantId !== 'string' || !grant.grantId.trim()
    || !Number.isInteger(grant.generation) || grant.generation < 1
    || typeof grant.authorityId !== 'string' || grant.authorityId !== trustConfig.authorityId
    || typeof grant.authorityKind !== 'string' || grant.authorityKind !== trustConfig.authorityKind
    || typeof grant.keyId !== 'string'
    || typeof grant.project !== 'string' || !grant.project.trim()
    || typeof grant.packageId !== 'string' || !grant.packageId.trim()
    || typeof grant.taskId !== 'string' || !grant.taskId.trim()
    || !Number.isInteger(grant.attempt) || grant.attempt < 1
    || !VALID_ROLES.has(grant.role)
    || !Array.isArray(grant.allowedOps) || grant.allowedOps.length === 0
    || !grant.audience || typeof grant.audience !== 'object'
  ) {
    return failAuth('grant-invalid-schema');
  }

  const grantPub = trustConfig.publicKeys[grant.keyId];
  if (!grantPub || !verifyEd25519Signature(grant, grant.signature, grantPub)) {
    return failAuth('grant-signature-invalid');
  }

  if (grant.buildManifestSha256 !== buildManifestSha256) {
    return failAuth('grant-build-manifest-mismatch');
  }
  if (grant.audience.hostId !== trustConfig.hostId) {
    return failAuth('grant-host-mismatch');
  }
  if (grant.audience.osUid !== uid) {
    return failAuth('grant-os-uid-mismatch');
  }
  if (grant.hostSessionId && grant.hostSessionId !== sessionId) {
    return failAuth('grant-session-mismatch');
  }

  const [reqWs, grantWs, reqGcd, grantGcd] = await Promise.all([
    resolveRealOrFallbackAsync(workspace),
    resolveRealOrFallbackAsync(grant.workspace),
    resolveRealOrFallbackAsync(gitCommonDir),
    resolveRealOrFallbackAsync(grant.gitCommonDir),
  ]);
  if (!reqWs || !grantWs || reqWs !== grantWs) {
    return failAuth('grant-workspace-mismatch');
  }
  if (!reqGcd || !grantGcd || reqGcd !== grantGcd) {
    return failAuth('grant-git-common-dir-mismatch');
  }

  const grantIssuedMs = Date.parse(grant.issuedAt || '');
  const grantExpiresMs = Date.parse(grant.expiresAt || '');
  if (!Number.isFinite(grantIssuedMs) || !Number.isFinite(grantExpiresMs) || grantExpiresMs <= grantIssuedMs) {
    return failAuth('grant-window-invalid');
  }
  if (nowMs < grantIssuedMs) return failAuth('grant-not-yet-valid');
  if (nowMs >= grantExpiresMs) return failAuth('grant-expired');

  if (
    !revocation || revocation.schema !== MANAGED_AUTH_SCHEMA
    || revocation.authorityId !== trustConfig.authorityId
    || typeof revocation.keyId !== 'string'
    || !Number.isInteger(revocation.epoch) || revocation.epoch < 1
  ) {
    return failAuth('revocation-invalid-schema');
  }

  const revPub = trustConfig.publicKeys[revocation.keyId];
  if (!revPub || !verifyEd25519Signature(revocation, revocation.signature, revPub)) {
    return failAuth('revocation-signature-invalid');
  }

  if (Number.isInteger(watermarks?.lastRevocationEpoch) && revocation.epoch < watermarks.lastRevocationEpoch) {
    return failAuth('revocation-rollback-detected');
  }

  const revIssuedMs = Date.parse(revocation.issuedAt || '');
  const revExpiresMs = Date.parse(revocation.expiresAt || '');
  if (!Number.isFinite(revIssuedMs) || !Number.isFinite(revExpiresMs) || revExpiresMs <= revIssuedMs) {
    return failAuth('revocation-window-invalid');
  }
  if (nowMs < revIssuedMs) {
    return failAuth('revocation-not-yet-valid');
  }
  const graceMs = trustConfig.maxOfflineGraceSeconds * 1000;
  if (nowMs >= revExpiresMs || (nowMs - revIssuedMs) > graceMs) {
    return failAuth('revocation-stale-or-control-partition');
  }

  const revReason = checkGrantAgainstRevocation(grant, revocation);
  if (revReason) {
    return failAuth(revReason);
  }

  if (Number.isInteger(watermarks?.lastGrantGeneration) && grant.generation < watermarks.lastGrantGeneration) {
    return failAuth('grant-generation-regressed');
  }

  if (watermarks && typeof watermarks === 'object') {
    watermarks.lastRevocationEpoch = Math.max(watermarks.lastRevocationEpoch || 0, revocation.epoch);
    watermarks.lastGrantGeneration = Math.max(watermarks.lastGrantGeneration || 0, grant.generation);
  }

  return {
    ok: true,
    identityTrust: 'authority-authorized',
    authorityKind: trustConfig.authorityKind,
    reason: null,
    detail: null,
    grant: sanitizeGrantSummary(grant),
    revocationEpoch: revocation.epoch,
  };
}

/**
 * Combined external acceptance gate (D3 Amendment #4).
 * Preserves structural `deliveryEligible` in lib/task-envelope.mjs while refusing delivery unless
 * real git-object evidence, external authority identity, independent review, exact-SHA CI, and
 * external acceptance gate verdict are all satisfied.
 */
export function evaluateExternalAcceptancePolicy({
  envelopeVerify,
  authContext,
  reviewEvidence,
  reviewerAuth = null,
  ciEvidence,
  candidateSha = null,
  acceptanceGateDecision,
} = {}) {
  const reasons = [];

  if (!envelopeVerify || envelopeVerify.status !== 'PASS') {
    reasons.push('envelope-verify-not-pass');
  }
  if (envelopeVerify?.acceptance?.deliveryEligible !== true) {
    reasons.push('structural-delivery-not-eligible');
  }
  if (envelopeVerify?.evidenceBinding !== 'git-objects-verified') {
    reasons.push('evidence-binding-not-git-objects-verified');
  }
  if (envelopeVerify?.acceptance?.evidenceConsumed !== true) {
    reasons.push('evidence-not-consumed');
  }

  if (!authContext || authContext.ok !== true || authContext.identityTrust !== 'authority-authorized') {
    reasons.push('executor-identity-not-authority-authorized');
  }

  if (!reviewEvidence || typeof reviewEvidence !== 'object') {
    reasons.push('independent-review-missing');
  } else {
    if (reviewEvidence.status !== 'PASS') {
      reasons.push('independent-review-not-pass');
    }
    if (
      reviewEvidence.reviewerSessionId
      && reviewEvidence.executorSessionId
      && reviewEvidence.reviewerSessionId === reviewEvidence.executorSessionId
    ) {
      reasons.push('forged-self-session-review');
    }
    const reviewerTrust = reviewerAuth?.identityTrust || reviewEvidence.identityTrust;
    if (reviewerTrust !== 'authority-authorized' && reviewerTrust !== 'host-bound') {
      reasons.push('reviewer-identity-untrusted');
    }
  }

  if (!ciEvidence || ciEvidence.status !== 'PASS') {
    reasons.push('ci-evidence-not-pass');
  } else if (candidateSha && ciEvidence.candidateSha !== candidateSha) {
    reasons.push('ci-candidate-sha-mismatch');
  }

  if (!acceptanceGateDecision || acceptanceGateDecision.ok !== true || acceptanceGateDecision.toState !== 'ACCEPTED') {
    reasons.push('external-acceptance-gate-refused');
  }

  return {
    ok: reasons.length === 0,
    accepted: reasons.length === 0,
    reasons,
  };
}
