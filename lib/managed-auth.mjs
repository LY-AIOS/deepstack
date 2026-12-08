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
import {
  canonicalJson,
  checkAncestorChainImmutableAsync,
  checkPathImmutableAsync,
  resolveExecutionIdentity,
} from './build-manifest.mjs';
import { ENVELOPE_OPS, LEASE_OPS } from './flag-schema.mjs';

export const MANAGED_AUTH_SCHEMA = 1;
export const VALID_ROLES = new Set(['executor', 'verifier', 'reviewer']);
export const EXPERIMENTAL_AUTHORITY_KINDS = new Set([
  'lab-authority',
  'experimental-authority',
  'dev-authority',
  'test-authority',
]);
const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

// Strictly scoped agent-callable batch operations. Broad `write` or `governance-batch` tokens
// NEVER grant batch steps, and control-plane-only or writer-token ops are always forbidden here.
const ROLE_ALLOWED_BATCH_OPS = Object.freeze({
  executor: new Set(['envelope-show', 'envelope-verify', 'envelope-escalate']),
  verifier: new Set(['envelope-show', 'envelope-verify', 'envelope-record-verified', 'envelope-escalate']),
  reviewer: new Set(['envelope-show', 'envelope-verify', 'envelope-record-review', 'envelope-escalate']),
});

const CONTROL_PLANE_ONLY_OPS = new Set([
  'lease-acquire',
  'lease-release',
  'envelope-create',
  'envelope-claim',
  'envelope-complete',
  'envelope-handoff',
  'envelope-suspend',
  'envelope-resume',
  'envelope-transfer',
  'envelope-redispatch',
]);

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
  const ancestorCheck = await checkAncestorChainImmutableAsync(abs, { ...options, checkLeaf: true });
  if (!ancestorCheck.immutable) {
    return { immutable: false, reason: ancestorCheck.reason };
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
    hostSessionId: grant.hostSessionId || null,
    audience: { ...grant.audience },
    issuedAt: grant.issuedAt,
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
    minRevocationEpoch = 0,
    minGrantGeneration = 0,
    currentUid,
    currentEuid,
    currentRealUid,
    currentGid,
    currentEgid,
    checkWritable,
  } = opts;

  if (!trustConfigPath || !grantPath || !revocationPath) {
    return failAuth('managed-auth-paths-missing');
  }

  const { realUid, effectiveUid } = resolveExecutionIdentity({
    currentUid,
    currentEuid,
    currentRealUid,
    currentGid,
    currentEgid,
  });
  const uid = effectiveUid;
  if (uid === null) return failAuth('posix-uid-unavailable');
  if (realUid === null) return failAuth('posix-real-uid-unavailable');
  if (uid === 0) return failAuth('execution-uid-is-root');
  if (realUid === 0) return failAuth('execution-real-uid-is-root');

  const immOpts = {
    currentUid: uid,
    currentEuid: uid,
    currentRealUid: realUid,
    currentGid,
    currentEgid,
    checkWritable,
  };

  // Trust config, grant, revocation snapshot, and their full ancestor chains must be immutable to the execution UID.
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
    || (trustConfig.minRevocationEpoch !== undefined && (!Number.isInteger(trustConfig.minRevocationEpoch) || trustConfig.minRevocationEpoch < 0))
    || (trustConfig.minGrantGeneration !== undefined && (!Number.isInteger(trustConfig.minGrantGeneration) || trustConfig.minGrantGeneration < 0))
  ) {
    return failAuth('trust-config-invalid');
  }

  if (!buildImmutable) {
    return failAuth('build-not-immutable');
  }
  if (!buildManifestSha256 || buildManifestSha256 !== trustConfig.expectedBuildManifestSha256) {
    return failAuth('build-manifest-trust-mismatch');
  }

  // R06: Verify signed revocation snapshot FIRST so monotonic watermarks advance immediately
  // whenever an authentic newer revocation is observed — even if it revokes the current grant
  // or subsequently fails freshness / grant checks.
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

  const effectiveEpochFloor = Math.max(
    Number.isInteger(watermarks?.lastRevocationEpoch) ? watermarks.lastRevocationEpoch : 0,
    Number.isInteger(trustConfig.minRevocationEpoch) ? trustConfig.minRevocationEpoch : 0,
    Number.isInteger(minRevocationEpoch) ? minRevocationEpoch : 0,
  );
  if (revocation.epoch < effectiveEpochFloor) {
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

  if (watermarks && typeof watermarks === 'object') {
    watermarks.lastRevocationEpoch = Math.max(watermarks.lastRevocationEpoch || 0, revocation.epoch);
    if (Number.isInteger(revocation.minGeneration) && revocation.minGeneration >= 1) {
      watermarks.lastGrantGeneration = Math.max(watermarks.lastGrantGeneration || 0, revocation.minGeneration);
    }
  }

  const graceMs = trustConfig.maxOfflineGraceSeconds * 1000;
  if (nowMs >= revExpiresMs || (nowMs - revIssuedMs) > graceMs) {
    return failAuth('revocation-stale-or-control-partition');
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

  const revReason = checkGrantAgainstRevocation(grant, revocation);
  if (revReason) {
    return failAuth(revReason);
  }

  const effectiveGenFloor = Math.max(
    Number.isInteger(watermarks?.lastGrantGeneration) ? watermarks.lastGrantGeneration : 0,
    Number.isInteger(trustConfig.minGrantGeneration) ? trustConfig.minGrantGeneration : 0,
    Number.isInteger(minGrantGeneration) ? minGrantGeneration : 0,
  );
  if (grant.generation < effectiveGenFloor) {
    return failAuth('grant-generation-regressed');
  }

  if (watermarks && typeof watermarks === 'object') {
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
 * Authorize a `/deepstack-batch` plan strictly against a verified Managed grant (D3-R08).
 * - Broad `write` or `governance-batch` scopes NEVER unlock batch ops automatically.
 * - Control-plane / writer-token ops are always forbidden for agent-side grants.
 * - Every step must match grant taskId, attempt (when applicable), packageId, role, workspace, and op.
 */
export function authorizeBatchPlanForGrant(plan, grant) {
  const fail = (reason, stepIndex = null, op = null) => ({ ok: false, reason, stepIndex, op });

  if (!grant || typeof grant !== 'object' || !VALID_ROLES.has(grant.role)) {
    return fail('invalid-managed-grant');
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps) || plan.steps.length === 0) {
    return fail('invalid-batch-plan');
  }
  if (plan.taskId !== undefined && plan.taskId !== grant.taskId) {
    return fail('batch-task-id-mismatch', null, null);
  }

  const roleAllowedOps = ROLE_ALLOWED_BATCH_OPS[grant.role];
  const grantAllowedOps = Array.isArray(grant.allowedOps) ? new Set(grant.allowedOps) : new Set();

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    const op = step?.op;
    if (typeof op !== 'string' || !op) return fail('invalid-batch-step-op', i, op ?? null);

    if (CONTROL_PLANE_ONLY_OPS.has(op) || Object.hasOwn(LEASE_OPS, op) || ENVELOPE_OPS[op]?.writer === true) {
      return fail(`control-plane-only-op:${op}`, i, op);
    }
    if (!roleAllowedOps.has(op)) {
      return fail(`op-forbidden-for-role:${grant.role}:${op}`, i, op);
    }
    if (!grantAllowedOps.has(op)) {
      return fail(`op-not-in-allowed-ops:${op}`, i, op);
    }

    const flags = step.flags || {};
    const stepTaskId = flags['task-id'] !== undefined ? flags['task-id'] : plan.taskId;
    if (typeof stepTaskId !== 'string' || stepTaskId !== grant.taskId) {
      return fail('batch-task-id-mismatch', i, op);
    }

    const opSchema = ENVELOPE_OPS[op]?.flags || {};
    if (Object.hasOwn(opSchema, 'attempt') || flags.attempt !== undefined) {
      const att = typeof flags.attempt === 'number' ? flags.attempt : Number(flags.attempt);
      if (!Number.isInteger(att) || att !== grant.attempt) {
        return fail('batch-attempt-mismatch', i, op);
      }
    }

    if (flags['package-id'] !== undefined && flags['package-id'] !== grant.packageId) {
      return fail('batch-package-id-mismatch', i, op);
    }
    if (flags.role !== undefined && flags.role !== grant.role) {
      return fail('batch-role-mismatch', i, op);
    }
    if (flags.workspace !== undefined && flags.workspace !== grant.workspace) {
      return fail('batch-workspace-mismatch', i, op);
    }

    if (op === 'envelope-record-review') {
      const revSid = typeof flags['reviewer-session-id'] === 'string' ? flags['reviewer-session-id'].trim() : '';
      const execSid = typeof flags['executor-session-id'] === 'string' ? flags['executor-session-id'].trim() : '';
      if (!revSid) return fail('batch-reviewer-session-missing', i, op);
      if (grant.hostSessionId && revSid !== grant.hostSessionId) {
        return fail('batch-reviewer-session-mismatch', i, op);
      }
      if (execSid && revSid === execSid) {
        return fail('batch-self-session-review', i, op);
      }
    }
  }

  return { ok: true, reason: null, stepIndex: null, op: null };
}

function nonEmptyStr(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateAuthObjectForRole(authObj, expectedRole, prefix, nowMs, reasons) {
  if (!authObj || typeof authObj !== 'object') {
    reasons.push(`${prefix}-auth-missing`);
    return null;
  }
  if (authObj.ok !== true) {
    reasons.push(`${prefix}-auth-not-ok`);
  }
  if (authObj.identityTrust !== 'authority-authorized') {
    reasons.push(
      expectedRole === 'reviewer'
        ? 'reviewer-identity-untrusted'
        : 'executor-identity-not-authority-authorized',
    );
  }
  const grant = authObj.grant;
  if (!grant || typeof grant !== 'object') {
    reasons.push(`${prefix}-grant-missing`);
    return null;
  }
  if (grant.role !== expectedRole) {
    reasons.push(`${prefix}-role-invalid`);
  }
  if (!nonEmptyStr(grant.grantId) || !nonEmptyStr(grant.project) || !nonEmptyStr(grant.taskId) || !Number.isInteger(grant.attempt) || grant.attempt < 1) {
    reasons.push(`${prefix}-grant-scope-missing`);
  }
  if (!nonEmptyStr(grant.audience?.hostId) || !Number.isInteger(grant.audience?.osUid)) {
    reasons.push(`${prefix}-grant-audience-missing`);
  }
  const issuedMs = Date.parse(grant.issuedAt || '');
  const expiresMs = Date.parse(grant.expiresAt || '');
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    reasons.push(`${prefix}-grant-window-invalid`);
  } else if (nowMs >= expiresMs || nowMs < issuedMs) {
    reasons.push(`${prefix}-grant-expired`);
  }
  return grant;
}

/**
 * Combined external acceptance gate (D3 Amendment #4 / D3-R07).
 *
 * Pure policy evaluator (`trustAssumption: 'caller-must-supply-verified-inputs'`):
 * an external trusted consumer must fetch and cryptographically verify `envelopeVerify`,
 * `authContext`, `reviewerAuth`, `ciEvidence`, and `acceptanceGateDecision` from
 * authoritative channels before passing them here. Never invents a second acceptance authority
 * and preserves structural `deliveryEligible` semantics in `lib/task-envelope.mjs`.
 */
export function evaluateExternalAcceptancePolicy({
  envelopeVerify,
  authContext,
  reviewEvidence,
  reviewerAuth,
  ciEvidence,
  candidateSha,
  candidateTreeSha = null,
  acceptanceGateDecision,
  acceptanceMode = 'formal',
  allowedAuthorityKinds = null,
  nowMs = Date.now(),
} = {}) {
  const reasons = [];

  if (acceptanceMode !== 'formal' && acceptanceMode !== 'lab-experimental') {
    reasons.push('invalid-acceptance-mode');
  }
  const isFormal = acceptanceMode === 'formal';

  if (!nonEmptyStr(candidateSha) || !HEX_SHA_RE.test(candidateSha)) {
    reasons.push('candidate-sha-missing');
  }
  if (candidateTreeSha !== null && candidateTreeSha !== undefined && !HEX_SHA_RE.test(String(candidateTreeSha))) {
    reasons.push('candidate-tree-sha-invalid');
  }
  // Formal acceptance must receive an explicit candidate tree; never infer the sole
  // binding from an envelope that the candidate could have produced.
  if (isFormal && !nonEmptyStr(candidateTreeSha)) {
    reasons.push('candidate-tree-sha-missing');
  }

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
  if (!nonEmptyStr(envelopeVerify?.taskId) || !Number.isInteger(envelopeVerify?.attempt) || envelopeVerify.attempt < 1) {
    reasons.push('envelope-task-scope-missing');
  }
  const envTreeSha = envelopeVerify?.candidateTreeSha;
  if (!nonEmptyStr(envTreeSha) || !HEX_SHA_RE.test(envTreeSha)) {
    reasons.push('envelope-candidate-tree-missing');
  }
  const expectedTreeSha = candidateTreeSha || envTreeSha || null;
  if (candidateTreeSha && envTreeSha && candidateTreeSha !== envTreeSha) {
    reasons.push('candidate-tree-sha-mismatch');
  }
  if (isFormal && !nonEmptyStr(envelopeVerify?.candidateHeadSha)) {
    reasons.push('envelope-candidate-head-missing');
  }
  if (isFormal && !nonEmptyStr(envelopeVerify?.binding?.packageId)) {
    reasons.push('envelope-package-id-missing');
  }
  if (envelopeVerify?.candidateHeadSha && nonEmptyStr(candidateSha) && envelopeVerify.candidateHeadSha !== candidateSha) {
    reasons.push('envelope-candidate-head-mismatch');
  }

  const execGrant = validateAuthObjectForRole(authContext, 'executor', 'executor', nowMs, reasons);
  const revGrant = validateAuthObjectForRole(reviewerAuth, 'reviewer', 'reviewer', nowMs, reasons);

  const execAuthorityKind = authContext?.authorityKind || execGrant?.authorityKind || null;
  const revAuthorityKind = reviewerAuth?.authorityKind || revGrant?.authorityKind || null;
  if (acceptanceMode === 'formal') {
    if (!nonEmptyStr(execAuthorityKind) || !nonEmptyStr(revAuthorityKind)) {
      reasons.push('authority-kind-missing');
    }
    if (
      EXPERIMENTAL_AUTHORITY_KINDS.has(execAuthorityKind)
      || EXPERIMENTAL_AUTHORITY_KINDS.has(revAuthorityKind)
    ) {
      reasons.push('experimental-authority-not-allowed-for-formal-acceptance');
    }
    if (Array.isArray(allowedAuthorityKinds) && allowedAuthorityKinds.length > 0) {
      if (!allowedAuthorityKinds.includes(execAuthorityKind) || !allowedAuthorityKinds.includes(revAuthorityKind)) {
        reasons.push('authority-kind-not-allowlisted');
      }
    }
    // Formal receipts must carry a complete, session-scoped authority identity and
    // a signed revocation epoch on BOTH sides. "Present, otherwise skip" is intentionally
    // not accepted here: a missing binding means the receipt cannot be trusted.
    for (const [prefix, authObj, grant] of [
      ['executor', authContext, execGrant],
      ['reviewer', reviewerAuth, revGrant],
    ]) {
      if (grant && !nonEmptyStr(grant.authorityId)) reasons.push(`${prefix}-authority-id-missing`);
      if (grant && !nonEmptyStr(grant.packageId)) reasons.push(`${prefix}-grant-package-id-missing`);
      if (grant && !nonEmptyStr(grant.hostSessionId)) reasons.push(`${prefix}-grant-session-missing`);
      if (
        authObj?.authorityKind && grant?.authorityKind
        && authObj.authorityKind !== grant.authorityKind
      ) {
        reasons.push(`${prefix}-authority-kind-mismatch`);
      }
      if (!Number.isInteger(authObj?.revocationEpoch) || authObj.revocationEpoch < 1) {
        reasons.push(`${prefix}-revocation-epoch-missing`);
      }
    }
    if (
      execGrant && revGrant
      && nonEmptyStr(execGrant.authorityId) && nonEmptyStr(revGrant.authorityId)
      && execGrant.authorityId !== revGrant.authorityId
    ) {
      reasons.push('authority-id-mismatch');
    }
  }

  if (execGrant && envelopeVerify?.taskId && execGrant.taskId !== envelopeVerify.taskId) {
    reasons.push('executor-task-id-mismatch');
  }
  if (revGrant && envelopeVerify?.taskId && revGrant.taskId !== envelopeVerify.taskId) {
    reasons.push('reviewer-task-id-mismatch');
  }
  if (execGrant && Number.isInteger(envelopeVerify?.attempt) && execGrant.attempt !== envelopeVerify.attempt) {
    reasons.push('executor-attempt-mismatch');
  }
  if (revGrant && Number.isInteger(envelopeVerify?.attempt) && revGrant.attempt !== envelopeVerify.attempt) {
    reasons.push('reviewer-attempt-mismatch');
  }
  if (execGrant && revGrant && execGrant.project !== revGrant.project) {
    reasons.push('project-mismatch');
  }
  if (envelopeVerify?.binding?.packageId && execGrant && execGrant.packageId !== envelopeVerify.binding.packageId) {
    reasons.push('package-id-mismatch');
  }
  if (execGrant && revGrant && execGrant.grantId && revGrant.grantId && execGrant.grantId === revGrant.grantId) {
    reasons.push('same-grant-self-review');
  }
  if (
    execGrant?.audience?.hostId && revGrant?.audience?.hostId
    && Number.isInteger(execGrant?.audience?.osUid) && Number.isInteger(revGrant?.audience?.osUid)
    && execGrant.audience.hostId === revGrant.audience.hostId
    && execGrant.audience.osUid === revGrant.audience.osUid
  ) {
    reasons.push('same-os-identity-self-review');
  }

  if (!reviewEvidence || typeof reviewEvidence !== 'object') {
    reasons.push('independent-review-missing');
  } else {
    if (reviewEvidence.status !== 'PASS') {
      reasons.push('independent-review-not-pass');
    }
    if (!nonEmptyStr(reviewEvidence.executorSessionId)) {
      reasons.push('executor-session-id-missing');
    }
    if (!nonEmptyStr(reviewEvidence.reviewerSessionId)) {
      reasons.push('reviewer-session-id-missing');
    }
    if (
      nonEmptyStr(reviewEvidence.reviewerSessionId)
      && nonEmptyStr(reviewEvidence.executorSessionId)
      && reviewEvidence.reviewerSessionId === reviewEvidence.executorSessionId
    ) {
      reasons.push('forged-self-session-review');
    }
    if (execGrant?.hostSessionId && reviewEvidence.executorSessionId !== execGrant.hostSessionId) {
      reasons.push('executor-session-mismatch');
    }
    if (revGrant?.hostSessionId && reviewEvidence.reviewerSessionId !== revGrant.hostSessionId) {
      reasons.push('reviewer-session-mismatch');
    }
    if (execGrant?.project && reviewEvidence.project !== execGrant.project) {
      reasons.push('review-project-mismatch');
    }
    if (envelopeVerify?.taskId && reviewEvidence.taskId !== envelopeVerify.taskId) {
      reasons.push('review-task-id-mismatch');
    }
    if (Number.isInteger(envelopeVerify?.attempt) && reviewEvidence.attempt !== envelopeVerify.attempt) {
      reasons.push('review-attempt-mismatch');
    }
    if (nonEmptyStr(candidateSha) && reviewEvidence.candidateSha !== candidateSha) {
      reasons.push('review-candidate-sha-mismatch');
    }
    if (expectedTreeSha && reviewEvidence.candidateTreeSha !== expectedTreeSha) {
      reasons.push('review-candidate-tree-mismatch');
    }
    if (revGrant?.grantId && reviewEvidence.grantId !== revGrant.grantId) {
      reasons.push('review-grant-mismatch');
    }
    const revAtMs = Date.parse(reviewEvidence.reviewedAt || '');
    const revGrantIssuedMs = Date.parse(revGrant?.issuedAt || '');
    const revGrantExpiresMs = Date.parse(revGrant?.expiresAt || '');
    if (
      !Number.isFinite(revAtMs)
      || (Number.isFinite(revGrantIssuedMs) && revAtMs < revGrantIssuedMs)
      || (Number.isFinite(revGrantExpiresMs) && revAtMs >= revGrantExpiresMs)
      || revAtMs > nowMs + 60_000
    ) {
      reasons.push('review-timestamp-invalid-or-stale');
    }
  }

  if (!ciEvidence || ciEvidence.status !== 'PASS') {
    reasons.push('ci-evidence-not-pass');
  } else {
    if (!nonEmptyStr(candidateSha) || ciEvidence.candidateSha !== candidateSha) {
      reasons.push('ci-candidate-sha-mismatch');
    }
    if (isFormal && !nonEmptyStr(ciEvidence.candidateTreeSha)) {
      reasons.push('ci-candidate-tree-missing');
    }
    if (isFormal && !nonEmptyStr(ciEvidence.project)) {
      reasons.push('ci-project-missing');
    }
    if (ciEvidence.candidateTreeSha && expectedTreeSha && ciEvidence.candidateTreeSha !== expectedTreeSha) {
      reasons.push('ci-candidate-tree-mismatch');
    }
    if (ciEvidence.project && execGrant?.project && ciEvidence.project !== execGrant.project) {
      reasons.push('ci-project-mismatch');
    }
    if (ciEvidence.taskId && envelopeVerify?.taskId && ciEvidence.taskId !== envelopeVerify.taskId) {
      reasons.push('ci-task-id-mismatch');
    }
  }

  if (!acceptanceGateDecision || acceptanceGateDecision.ok !== true || acceptanceGateDecision.toState !== 'ACCEPTED') {
    reasons.push('external-acceptance-gate-refused');
  } else {
    if (acceptanceMode === 'formal' && !nonEmptyStr(acceptanceGateDecision.candidateSha)) {
      reasons.push('acceptance-gate-candidate-sha-missing');
    } else if (acceptanceGateDecision.candidateSha && candidateSha && acceptanceGateDecision.candidateSha !== candidateSha) {
      reasons.push('acceptance-gate-candidate-sha-mismatch');
    }
    if (isFormal && !nonEmptyStr(acceptanceGateDecision.candidateTreeSha)) {
      reasons.push('acceptance-gate-candidate-tree-missing');
    }
    if (isFormal && !nonEmptyStr(acceptanceGateDecision.taskId)) {
      reasons.push('acceptance-gate-task-id-missing');
    }
    if (isFormal && !Number.isInteger(acceptanceGateDecision.attempt)) {
      reasons.push('acceptance-gate-attempt-missing');
    } else if (isFormal && acceptanceGateDecision.attempt < 1) {
      reasons.push('acceptance-gate-attempt-invalid');
    }
    if (isFormal && !nonEmptyStr(acceptanceGateDecision.project)) {
      reasons.push('acceptance-gate-project-missing');
    }
    if (acceptanceGateDecision.candidateTreeSha && expectedTreeSha && acceptanceGateDecision.candidateTreeSha !== expectedTreeSha) {
      reasons.push('acceptance-gate-candidate-tree-mismatch');
    }
    if (acceptanceGateDecision.taskId && envelopeVerify?.taskId && acceptanceGateDecision.taskId !== envelopeVerify.taskId) {
      reasons.push('acceptance-gate-task-id-mismatch');
    }
    if (acceptanceGateDecision.attempt !== undefined && Number.isInteger(envelopeVerify?.attempt) && acceptanceGateDecision.attempt !== envelopeVerify.attempt) {
      reasons.push('acceptance-gate-attempt-mismatch');
    }
    if (acceptanceGateDecision.project && execGrant?.project && acceptanceGateDecision.project !== execGrant.project) {
      reasons.push('acceptance-gate-project-mismatch');
    }
  }

  const deduped = [...new Set(reasons)];
  return {
    ok: deduped.length === 0,
    accepted: deduped.length === 0,
    formalAcceptance: deduped.length === 0 && acceptanceMode === 'formal',
    acceptanceMode,
    trustAssumption: 'caller-must-supply-verified-inputs',
    reasons: deduped,
  };
}
