/** Pure-data task envelope: dispatch → claim → receipt/handoff fencing in the git common dir.
 *
 * Layout: <git-common-dir>/deepstack/envelopes/<taskId>/
 *   task.json                    immutable identity incl. a digest of the create payload
 *   <attempt>.dispatched.json    attempt fencing start (baseline, authority, authorization)
 *   <attempt>.claimed.json       lease binding (id only — the token stays in the environment)
 *   <attempt>.terminal.json      the attempt's single terminal event: receipt or handoff
 * Every file is fully written to a temporary file, fsynced, then published with `link()`, which is
 * atomic AND exclusive: the moment a name exists, its content is complete, and only one of N
 * concurrent processes can win it. Content under a published name is therefore never partial —
 * anything invalid found there was not written by this code, so mutations fail closed (UNKNOWN)
 * instead of deleting it; only a human removes corrupted envelope state, like a CORRUPT writer
 * lease. Envelopes store ids, refs, git SHAs and short declarative texts only — never secrets and
 * never task content: the project authority (CURRENT/issues/Goal) remains the only task source.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanGitEnv, createGitContext, resolveCommonDeepstackDir } from './git-env.mjs';
import { verifyWriter, withWriterOp } from './writer-lease.mjs';

export const ENVELOPE_SCHEMA = 1;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9_.@-]{1,120}$/;
const LEASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVIDENCE_REF = /^[a-z][a-z0-9-]{0,30}:[^@\s]+@[0-9a-f]{40}$/;
const AUTHORITY_KINDS = new Set(['current', 'issue', 'goal', 'external']);
const RESULT_STATUSES = new Set(['completed', 'stopped']);
const TERMINALS = new Set(['executed', 'handoff']);
const INDEPENDENCE = new Set(['separate-session', 'same-session', 'unknown']);
const ADJUDICATIONS = new Set(['no-blockers', 'rework-required']);
const WAITONS = new Set(['ci', 'approval', 'human']);
const DEFAULT_REWORK_CAP = 2;
const DEFAULT_RELAY_CAP = 4;
const CLASSES = ['dispatched', 'claimed', 'suspended', 'resumed', 'terminal', 'transfer', 'verified', 'reviewed', 'escalated'];
const EVENT_NAME = /^([0-9]+)\.(dispatched|claimed|suspended|resumed|terminal|transfer|verified|reviewed|escalated)\.json$/;
const OWNERSHIP_NOTE = 'envelope lease fields reference the lease id only; the token stays in DEEPSTACK_WRITER_TOKEN and is never stored';
// DS-PAR-1: an execution package binds a task to one execution unit (package id, authorized
// roles, issuer, bound workspace, expiry). The identifiers are DECLARED by the caller: this
// protocol has no host attestation channel, so a package narrows authority without proving it.
const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const PACKAGE_ROLE = /^[a-z][a-z0-9-]{0,31}$/;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
// DS-PAR-2: the envelope records candidates and evidence; it never expresses or grants formal
// integration rights (push/merge into the authoritative line). Any field that claims such a right
// is rejected instead of being stored — a machine-checkable guarantee, not a documentation promise.
const INTEGRATION_CLAIM_KEYS = new Set([
  'integration', 'integrationRight', 'integrationRights', 'integrationGrant', 'integrationRef',
  'integrationAuthorized', 'integrationApproval', 'integrator', 'integratorId',
  'mergeRight', 'mergeRights', 'mayMerge', 'canMerge', 'mergeAuthorized',
  'pushRight', 'pushRights', 'mayPush', 'canPush', 'pushAuthorized',
]);
const INTEGRATION_NOTE = 'the envelope records candidates and evidence only; formal integration rights (push/merge) are held solely by the project authority side and are never expressed or granted here';
const INTEGRATION_AUTHORITY = 'project-authority-side-integrator';
const DEFAULT_TX_LOCK_MS = 3_000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

function envelopesRoot(repo, ctx) {
  // P2: reuse the operation's already-resolved common dir; resolve once when there is none.
  const base = ctx && typeof ctx.deepstackRoot === 'string' ? ctx.deepstackRoot : resolveCommonDeepstackDir(repo);
  return path.join(base, 'envelopes');
}

/** Trailing dots collide on Win32 (`a.` === `a`), which would alias two task directories. */
function validTaskId(taskId) {
  return typeof taskId === 'string' && TASK_ID.test(taskId) && !taskId.endsWith('.');
}

/** Stable stringification: object keys sorted, arrays order-preserving. Payload equality compares
 * canonical forms after stripping the wall-clock `at` field, so a lost receipt can be replayed. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const stripAt = (body) => {
  const { at, ...rest } = body;
  return canonical(rest);
};
const digestPayload = (payload) => crypto.createHash('sha256').update(canonical(payload)).digest('hex');

// A timestamp field is ISO 8601 or it is invalid: Date.parse accepts "Dec 4 2026", "0" and
// silently rolls "2026-02-30" into March, all of which shift expiry judgments.
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/;
function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  // The shape alone is not enough: Date.parse rolls "2026-02-30" into March, which would push an
  // expiry two days later than the caller wrote. Reject any rollover.
  const date = new Date(parsed);
  return date.getUTCFullYear() === Number(value.slice(0, 4))
    && date.getUTCMonth() === Number(value.slice(5, 7)) - 1
    && date.getUTCDate() === Number(value.slice(8, 10));
}

// -- Execution packages and integration rights (DS-PAR-1 / DS-PAR-2) -------------------------

/** Normalize the optional execution-package block of a task header. Every field is a caller
 * DECLARATION: the block narrows who may act on the task, it never attests who they are. */
function normalizePackage(pkg) {
  if (pkg == null) return { ok: true, value: null };
  if (typeof pkg !== 'object' || Array.isArray(pkg)) return { ok: false, reason: 'invalid-package' };
  const { packageId, roles, issuer, workspace, expiresAt } = pkg;
  if (typeof packageId !== 'string' || !PACKAGE_ID.test(packageId)) return { ok: false, reason: 'invalid-package-id' };
  if (!Array.isArray(roles) || roles.length === 0 ||
      roles.some((role) => typeof role !== 'string' || !PACKAGE_ROLE.test(role))) {
    return { ok: false, reason: 'invalid-package-roles' };
  }
  if (typeof issuer !== 'string' || !OWNER.test(issuer)) return { ok: false, reason: 'invalid-package-issuer' };
  if (workspace != null && (typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace))) {
    return { ok: false, reason: 'invalid-package-workspace' };
  }
  if (expiresAt != null && !isIsoDate(expiresAt)) return { ok: false, reason: 'invalid-package-expiry' };
  return {
    ok: true,
    value: {
      packageId,
      roles: [...new Set(roles)],
      issuer,
      workspace: workspace ?? null,
      expiresAt: expiresAt ?? null,
    },
  };
}

/** The field name that claims formal integration rights, or null when the payload claims none.
 * Such a payload is refused at every mutation boundary and refused again when found stored, so
 * "the envelope never grants integration rights" is a checkable property, not a promise. */
export function containsIntegrationClaim(value) {
  const pending = [value];
  const seen = new WeakSet();
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const [key, item] of Object.entries(node)) {
      if (INTEGRATION_CLAIM_KEYS.has(key)) return key;
      if (item && typeof item === 'object') pending.push(item);
    }
  }
  return null;
}

const integrationGuard = (params) => {
  const field = containsIntegrationClaim(params);
  return field ? { status: 'FAIL', reason: 'integration-right-claimed', field } : null;
};

// -- Event validation ---------------------------------------------------------

const EXECUTED_FIELDS = (body) => {
  if (!FULL_SHA.test(body.candidateHeadSha || '')) return 'invalid-candidate-head';
  if (!FULL_SHA.test(body.candidateTreeSha || '')) return 'invalid-candidate-tree';
  if (!Array.isArray(body.evidenceRefs) || body.evidenceRefs.length === 0 ||
      body.evidenceRefs.some((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref))) {
    return 'invalid-evidence-refs';
  }
  if (!RESULT_STATUSES.has(body.resultStatus)) return 'invalid-result-status';
  if (body.resultStatus === 'stopped' && (typeof body.stopReason !== 'string' || body.stopReason.trim().length < 3)) {
    return 'stop-reason-required';
  }
  if (body.resultStatus === 'completed' && body.stopReason !== null) return 'stop-reason-only-for-stopped';
  if (body.nextStep !== null && (typeof body.nextStep !== 'string' || !body.nextStep.trim())) return 'invalid-next-step';
  if (body.stopReason !== null && (typeof body.stopReason !== 'string' || !body.stopReason.trim())) return 'invalid-stop-reason';
  return null;
};

const HANDOFF_FIELDS = (body) => {
  if (typeof body.stopReason !== 'string' || body.stopReason.trim().length < 3) return 'stop-reason-required';
  if (typeof body.workspaceClean !== 'boolean') return 'invalid-workspace-flag';
  if (!body.workspaceClean &&
      (typeof body.externalEffectsRef !== 'string' || !body.externalEffectsRef.trim())) {
    return 'invalid-external-effects';
  }
  if (typeof body.leaseReleased !== 'boolean') return 'invalid-lease-flag';
  return null;
};

/** DS-PAR-3: the relay record that carries a task from one execution package/workspace to the
 * next. It binds the candidate tree it carries and the evidence that certifies that tree, so a
 * cross-workspace relay can be checked exactly like a receipt: the evidence must name the very
 * tree that changes hands. */
const TRANSFER_FIELDS = (body) => {
  if (body.fromPackageId !== null &&
      (typeof body.fromPackageId !== 'string' || !PACKAGE_ID.test(body.fromPackageId))) {
    return 'invalid-transfer-source';
  }
  if (typeof body.toPackageId !== 'string' || !PACKAGE_ID.test(body.toPackageId)) return 'invalid-transfer-target';
  if (body.fromWorkspace !== null &&
      (typeof body.fromWorkspace !== 'string' || !WORKSPACE_ID.test(body.fromWorkspace))) {
    return 'invalid-transfer-source';
  }
  if (body.toWorkspace !== null &&
      (typeof body.toWorkspace !== 'string' || !WORKSPACE_ID.test(body.toWorkspace))) {
    return 'invalid-transfer-target';
  }
  if (!FULL_SHA.test(body.candidateHeadSha || '')) return 'invalid-candidate-head';
  if (!FULL_SHA.test(body.candidateTreeSha || '')) return 'invalid-candidate-tree';
  if (!Array.isArray(body.evidenceRefs) || body.evidenceRefs.length === 0 ||
      body.evidenceRefs.some((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref))) {
    return 'invalid-evidence-refs';
  }
  // The evidence must certify the tree that crosses the workspace boundary.
  if (body.evidenceRefs.some((ref) => !ref.endsWith(`@${body.candidateTreeSha}`))) return 'evidence-tree-mismatch';
  if (typeof body.transferRef !== 'string' || !body.transferRef.trim()) return 'invalid-transfer-ref';
  if (typeof body.transferredBy !== 'string' || !OWNER.test(body.transferredBy)) return 'invalid-transferrer';
  return null;
};

/** Identity records carry whatever the host can attest; every field may be absent or null (UNKNOWN). */
const IDENTITY_FIELDS = (role) => {
  if (!role || typeof role !== 'object' || Array.isArray(role)) return 'invalid-identity';
  for (const key of ['sessionId', 'model', 'hostId']) {
    const value = role[key];
    if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim())) return 'invalid-identity';
  }
  return null;
};

/** Root causes compare on a canonical key (case/punctuation/space variants are the same cause):
 * an automation loop rephrasing its own stop reason must not dodge the rework cap. The key is
 * Unicode-aware (\p{L}\p{N}) so non-ASCII causes keep their own identity instead of collapsing
 * into one ASCII-stripped bucket — and a non-empty cause never collides with "no cause". */
const canonicalCause = (text) => String(text ?? '')
  .trim().toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, '-')
  .replace(/^-+|-+$/g, '');

const EVENT_VALIDATORS = {
  dispatched(body) {
    if (!body.authority || !AUTHORITY_KINDS.has(body.authority.kind) ||
        typeof body.authority.ref !== 'string' || !body.authority.ref.trim() ||
        typeof body.authority.revision !== 'string' || !body.authority.revision.trim()) {
      return 'invalid-authority';
    }
    if (!FULL_SHA.test(body.expectedRevision || '')) return 'invalid-expected-revision';
    if (!FULL_SHA.test(body.baselineHeadSha || '')) return 'invalid-baseline';
    if (typeof body.authorizationRef !== 'string' || !body.authorizationRef.trim()) return 'invalid-authorization';
    if (body.authorizationExpiresAt !== null && !isIsoDate(body.authorizationExpiresAt)) return 'invalid-authorization-expiry';
    if (body.scopeRef !== null && (typeof body.scopeRef !== 'string' || !body.scopeRef.trim())) return 'invalid-scope';
    const rootCause = body.failureRootCause ?? null;
    if (rootCause !== null && (typeof rootCause !== 'string' || !rootCause.trim())) {
      return 'invalid-root-cause';
    }
    if (typeof body.dispatchedBy !== 'string' || !OWNER.test(body.dispatchedBy)) return 'invalid-dispatcher';
    return null;
  },
  claimed(body) {
    if (typeof body.owner !== 'string' || !OWNER.test(body.owner)) return 'invalid-owner';
    if (typeof body.leaseId !== 'string' || !LEASE_ID.test(body.leaseId)) return 'invalid-lease-id';
    return null;
  },
  suspended(body) {
    if (!WAITONS.has(body.waitOn)) return 'invalid-wait-on';
    if (typeof body.waitRef !== 'string' || !body.waitRef.trim()) return 'invalid-wait-ref';
    return null;
  },
  resumed(body) {
    if (typeof body.resumedBy !== 'string' || !OWNER.test(body.resumedBy)) return 'invalid-owner';
    return null;
  },
  terminal(body) {
    if (!TERMINALS.has(body.terminal)) return 'invalid-terminal';
    return (body.terminal === 'executed' ? EXECUTED_FIELDS : HANDOFF_FIELDS)(body);
  },
  transfer(body) {
    return TRANSFER_FIELDS(body);
  },
  verified(body) {
    if (typeof body.verifiedBy !== 'string' || !OWNER.test(body.verifiedBy)) return 'invalid-verifier';
    if (!Array.isArray(body.evidenceRefs) || body.evidenceRefs.length === 0 ||
        body.evidenceRefs.some((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref))) {
      return 'invalid-evidence-refs';
    }
    return null;
  },
  reviewed(body) {
    if (!INDEPENDENCE.has(body.independence)) return 'invalid-independence';
    if (!ADJUDICATIONS.has(body.adjudication)) return 'invalid-adjudication';
    if (typeof body.reviewRef !== 'string' || !EVIDENCE_REF.test(body.reviewRef)) return 'invalid-evidence-ref';
    const reviewer = IDENTITY_FIELDS(body.reviewer);
    if (reviewer) return reviewer;
    const executor = IDENTITY_FIELDS(body.executor);
    if (executor) return executor;
    if (typeof body.recordedBy !== 'string' || !OWNER.test(body.recordedBy)) return 'invalid-recorder';
    return null;
  },
  escalated(body) {
    if (typeof body.reason !== 'string' || body.reason.trim().length < 3) return 'stop-reason-required';
    if (typeof body.escalatedBy !== 'string' || !OWNER.test(body.escalatedBy)) return 'invalid-escalator';
    return null;
  },
};

/** Returns null when the record is a valid event of the given name, else a short reason. */
function validateEvent(name, body) {
  const match = EVENT_NAME.exec(name);
  if (!match) return 'foreign-file';
  const attempt = Number(match[1]);
  if (!Number.isSafeInteger(attempt) || attempt < 1) return 'bad-attempt';
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not-an-object';
  if (body.schema !== ENVELOPE_SCHEMA) return 'bad-schema';
  if (body.attempt !== attempt) return 'attempt-mismatch';
  if (body.class !== match[2]) return 'class-mismatch';
  if (!isIsoDate(body.at)) return 'bad-timestamp';
  // DS-PAR-2: a stored event that claims formal integration rights is never a valid event.
  if (containsIntegrationClaim(body)) return 'integration-right-claimed';
  return EVENT_VALIDATORS[body.class](body) || null;
}

function readEventFile(filePath) {
  try {
    const body = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const reason = validateEvent(path.basename(filePath), body);
    return { valid: reason === null, body, reason };
  } catch {
    return { valid: false, body: null, reason: 'unparsable' };
  }
}

function readJsonFile(filePath) {
  try { return { body: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; } catch { return { body: null }; }
}

/** Best-effort durability for the directory entry itself; not every platform allows directory fsync. */
function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort only */ }
}

/**
 * Durability mode of this process. 'strict' (the default) fsyncs every published file before it
 * is linked, so a published event survives a power loss. 'relaxed' skips that fsync: the publish
 * stays atomic (tmp + link) in the normal case, but a power loss may lose the most recently
 * published events AND may leave an event file whose CONTENT never reached the disk — the envelope
 * then reads that file as foreign corruption that only a human can clear. Relaxed is therefore
 * "may lose the newest events", not "degrades to an earlier legal state". The mode is
 * process-scoped because the whole toolkit is synchronous: the batch runner sets it for the
 * duration of one run and restores it afterwards.
 */
let durabilityMode = 'strict';
export function setDurabilityMode(mode) {
  durabilityMode = mode === 'relaxed' ? 'relaxed' : 'strict';
  return durabilityMode;
}
export function durabilityModeOf() { return durabilityMode; }

/**
 * Publish one immutable file under its exclusive name. The body is fully written to a temporary
 * file, fsynced, then linked: EEXIST means a concurrent publisher already owns the name, and the
 * raw existing content is returned for the CALLER to adjudicate (events and the task header have
 * different validity rules here, so publishEvent stays content-agnostic).
 */
function publishEvent(dir, finalPath, body) {
  const temporary = path.join(dir, `.tmp.${process.pid}.${crypto.randomUUID()}`);
  // Best effort: drop temporary files left by a crash before their link (a live publish is
  // milliseconds old; a writer stalled for minutes loses only its own retryable attempt).
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^\.tmp\.\d+\./.test(name)) continue;
      const stale = path.join(dir, name);
      try { if (Date.now() - fs.statSync(stale).mtimeMs > 300_000) fs.unlinkSync(stale); } catch { /* keep it */ }
    }
  } catch { /* directory unavailable */ }
  let fd;
  try { fd = fs.openSync(temporary, 'wx', 0o600); }
  catch { return { ioError: true }; }
  let written = false;
  try {
    fs.writeFileSync(fd, JSON.stringify(body));
    if (durabilityMode === 'strict') fs.fsyncSync(fd);
    written = true;
  } catch { /* fall through to cleanup */ }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  if (!written) {
    try { fs.unlinkSync(temporary); } catch { /* swept later */ }
    return { ioError: true };
  }
  try {
    fs.linkSync(temporary, finalPath);
    fsyncDir(dir);
    return { written: true };
  } catch (error) {
    if (error.code !== 'EEXIST') return { ioError: true };
    return { conflict: readJsonFile(finalPath).body };
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* published and unlinked, or swept later */ }
  }
}

function appendEvent(dir, attempt, cls, payload) {
  const body = { schema: ENVELOPE_SCHEMA, attempt, class: cls, at: new Date().toISOString(), ...payload };
  const finalPath = path.join(dir, `${attempt}.${cls}.json`);
  const published = publishEvent(dir, finalPath, body);
  if (published.written || published.ioError) return published;
  // EEXIST: adjudicate the existing content explicitly (null/partial/garbage is foreign corruption).
  const existing = readEventFile(finalPath);
  if (existing.valid) return { conflict: existing.body };
  return { corrupt: true };
}

const sameEvent = (record, attempt, cls, payload) =>
  stripAt(record) === stripAt({ schema: ENVELOPE_SCHEMA, attempt, class: cls, ...payload });

// -- Derived view -------------------------------------------------------------

function readTaskHeader(taskDir, taskId) {
  try {
    const body = JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
    const packageCheck = normalizePackage(body?.package ?? null);
    const ok = body && body.schema === ENVELOPE_SCHEMA && body.taskId === taskId &&
      typeof body.createdAt === 'string' && isIsoDate(body.createdAt) &&
      body.authority && AUTHORITY_KINDS.has(body.authority.kind) &&
      typeof body.authority.ref === 'string' && body.authority.ref.trim() &&
      typeof body.authority.revision === 'string' && body.authority.revision.trim() &&
      Number.isSafeInteger(body.reworkCap) && body.reworkCap >= 1 && body.reworkCap <= 10 &&
      typeof body.createPayloadDigest === 'string' && body.createPayloadDigest.length === 64 &&
      packageCheck.ok &&
      // DS-PAR-2: a task identity that claims integration rights is not a valid identity.
      !containsIntegrationClaim(body);
    return {
      valid: ok,
      body: ok ? body : null,
      // The raw parse is kept so a caller can report WHY an identity was refused.
      raw: body && typeof body === 'object' && !Array.isArray(body) ? body : null,
    };
  } catch {
    return { valid: false, body: null, raw: null };
  }
}

/** The binding that applies to one attempt: a relay that moved the task wins over the task-level
 * package (a transfer explicitly moves the work), while the task's roles and expiry still apply. */
function latestTransferBefore(index, buckets) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (buckets[i]?.transfer) return buckets[i].transfer;
  }
  return null;
}

function bindingForAttempt(index, buckets, headerPackage) {
  const inbound = latestTransferBefore(index, buckets);
  if (inbound) {
    return {
      packageId: inbound.toPackageId,
      workspace: inbound.toWorkspace ?? null,
      roles: headerPackage?.roles ?? null,
      issuer: headerPackage?.issuer ?? null,
      expiresAt: headerPackage?.expiresAt ?? null,
    };
  }
  if (headerPackage) return { ...headerPackage };
  return { packageId: null, workspace: null, roles: null, issuer: null, expiresAt: null };
}

/**
 * Fold all valid events into the derived view. Structural violations (orphans, gaps, non-terminal
 * redispatch, forged create digest) surface in `problems` and fail verification; foreign or corrupt
 * files are invisible notes that never corrupt state but are reported for human cleanup decisions.
 */
export function foldView(header, events, notes, extraProblems = []) {
  const problems = [...extraProblems];
  const byAttempt = new Map();
  for (const event of events) {
    if (!byAttempt.has(event.attempt)) byAttempt.set(event.attempt, {});
    const bucket = byAttempt.get(event.attempt);
    if (bucket[event.class]) problems.push(`duplicate-event:${event.attempt}.${event.class}`);
    else bucket[event.class] = event;
  }
  const attempts = [...byAttempt.keys()].sort((a, b) => a - b);
  const headerPackage = header.valid ? normalizePackage(header.body.package ?? null).value : null;
  const buckets = [];
  let previous = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = index + 1;
    if (attempts[index] !== attempt) { problems.push(`attempt-gap:${attempt}`); break; }
    const bucket = byAttempt.get(attempt);
    buckets.push(bucket);
    const dispatched = bucket.dispatched;
    if (!dispatched) { problems.push(`missing-dispatched:${attempt}`); break; }
    if (header.valid && (dispatched.authority.kind !== header.body.authority.kind || dispatched.authority.ref !== header.body.authority.ref)) {
      problems.push(`authority-identity-mismatch:${attempt}`);
    }
    if (attempt > 1 && previous && previous.terminalKind === null && !previous.escalated) {
      problems.push(`redispatch-without-terminal:${attempt - 1}`);
    }
    if (attempt > 1 && previous && previous.escalated) {
      // Escalation is the bounded-execution stop: no further attempt may exist after it.
      problems.push(`redispatch-after-escalation:${attempt - 1}`);
    }
    if (attempt === 1 && header.valid &&
        digestPayload({
          ...dispatchOf(dispatched),
          reworkCap: header.body.reworkCap,
          // The package block is part of the task identity: a replay with a different package
          // must not match the recorded digest. Absent packages keep the legacy digest shape.
          ...(headerPackage ? { package: headerPackage } : {}),
        }) !== header.body.createPayloadDigest) {
      problems.push('create-mismatch');
    }
    const terminal = bucket.terminal;
    const claimed = bucket.claimed;
    const transfer = bucket.transfer || null;
    const terminalKind = terminal?.terminal || null;
    if (claimed && !dispatched) problems.push(`orphan-claimed:${attempt}`);
    if (terminal && !claimed) problems.push(`terminal-without-claim:${attempt}`);
    if (bucket.verified && terminalKind !== 'executed') problems.push(`verified-without-receipt:${attempt}`);
    if (bucket.reviewed && !bucket.verified) problems.push(`reviewed-without-verification:${attempt}`);
    if (bucket.suspended && !claimed) problems.push(`suspended-without-claim:${attempt}`);
    if (bucket.resumed && !bucket.suspended) problems.push(`resumed-without-suspension:${attempt}`);
    // DS-PAR-1/3: the recorded claim and relay must match the binding that applies to this
    // attempt. A hand-edited claim or a forged relay that names another execution package is a
    // structural violation, not a detail: the fold refuses to bless it.
    const expected = bindingForAttempt(index, buckets, headerPackage);
    if (claimed) {
      if ((claimed.packageId ?? null) !== (expected.packageId ?? null)) {
        problems.push(`claim-package-mismatch:${attempt}`);
      }
      if (expected.workspace && (claimed.workspace ?? null) !== expected.workspace) {
        problems.push(`claim-workspace-mismatch:${attempt}`);
      }
      if (Array.isArray(expected.roles) && expected.roles.length &&
          !expected.roles.includes(claimed.role ?? null)) {
        problems.push(`claim-role-unauthorized:${attempt}`);
      }
    }
    if (transfer) {
      // A relay only exists after a handoff: handoff -> transfer -> redispatch.
      if (terminalKind !== 'handoff') problems.push(`transfer-without-handoff:${attempt}`);
      if ((transfer.fromPackageId ?? null) !== (expected.packageId ?? null) ||
          (transfer.fromWorkspace ?? null) !== (expected.workspace ?? null)) {
        problems.push(`transfer-source-mismatch:${attempt}`);
      }
      if ((transfer.evidenceRefs || []).some((ref) => !ref.endsWith(`@${transfer.candidateTreeSha}`))) {
        problems.push(`stale-transfer-evidence:${attempt}`);
      }
    }
    // The fold never trusts a recorded independence claim: separate-session must carry two
    // different attested session ids, or the event is self-inconsistent (verify FAIL).
    const rv = bucket.reviewed;
    if (rv?.independence === 'separate-session' &&
        !(rv.reviewer?.sessionId && rv.executor?.sessionId && rv.reviewer.sessionId !== rv.executor.sessionId)) {
      problems.push(`independence-unattested:${attempt}`);
    }
    previous = { dispatched, claimed, terminalKind, terminal, escalated: Boolean(bucket.escalated), bucket };
  }
  const current = previous;
  const dispatch = current?.dispatched || null;
  const claim = current?.claimed || null;
  const terminalBody = current?.terminal || null;
  const receipt = current?.terminalKind === 'executed' ? terminalBody : null;
  const handoffBody = current?.terminalKind === 'handoff' ? terminalBody : null;
  const currentBucket = current?.bucket || {};
  const verified = currentBucket.verified || null;
  const reviewedBody = currentBucket.reviewed || null;
  const escalatedBody = currentBucket.escalated || null;
  const suspendedBody = currentBucket.suspended || null;
  const resumedBody = currentBucket.resumed || null;
  // DS-03 evidence ladder over a receipt: REVIEWED is only reached by an independent review
  // (different attested session ids on both sides) with no blockers; same-session or UNKNOWN
  // identity is recorded honestly but never advances the state, and ACCEPTED stays a human
  // decision in the project authority — this protocol never stores it.
  const isStoppedReceipt = receipt?.resultStatus === 'stopped';
  const reviewIndependent = !isStoppedReceipt &&
    reviewedBody?.independence === 'separate-session' &&
    reviewedBody?.adjudication === 'no-blockers' &&
    Boolean(reviewedBody?.reviewRef) &&
    reviewedBody.reviewRef.endsWith(`@${receipt?.candidateTreeSha}`) &&
    Boolean(reviewedBody?.reviewer?.sessionId && reviewedBody?.executor?.sessionId &&
      reviewedBody.reviewer.sessionId !== reviewedBody.executor.sessionId);
  let state;
  if (!current) state = 'uninitialized';
  else if (current.escalated) state = 'escalated';
  else if (current.terminalKind === 'handoff') state = 'handed-off';
  else if (current.terminalKind === 'executed') state = reviewIndependent ? 'reviewed'
    : (verified ? 'verified' : 'executed');
  else if (suspendedBody && !resumedBody) state = 'suspended';
  else if (current.claimed) state = 'claimed';
  else state = 'dispatched';
  // Event-driven: the evidence exists because its events exist, NOT because the state label says
  // so. An escalation stops the task; it must not RETRACT an already-achieved ladder rung (the
  // state-derived version downgraded REVIEWED to VERIFIED and reported a false "a required
  // reviewer is missing" basis).
  const evidenceState = reviewIndependent ? 'REVIEWED'
    : verified ? 'VERIFIED'
      : receipt ? 'EXECUTED' : null;
  // DS-04 no-progress signal: the run length of consecutive EXECUTED attempts whose candidate tree
  // did not change. A handoff (takeover) is not a progress event and must not reset the streak —
  // otherwise one takeover in the middle of a loop hides it forever. Commit counts and token
  // budgets are deliberately NOT progress signals.
  let noProgressStreak = 0;
  let lastTree = null;
  for (const attempt of attempts) {
    const bucket = byAttempt.get(attempt);
    const terminalKind = bucket.terminal?.terminal;
    if (terminalKind === 'handoff') continue; // not a progress event, not a streak breaker
    if (terminalKind !== 'executed') break; // no receipt yet: nothing to compare
    const tree = bucket.terminal.candidateTreeSha;
    if (tree && tree === lastTree) noProgressStreak += 1;
    else if (tree) noProgressStreak = 1;
    else break;
    lastTree = tree;
  }
  const rootCauses = [];
  let relayCount = 0;
  for (const attempt of attempts) {
    if (attempt <= 1) continue;
    const bucket = byAttempt.get(attempt);
    if (!bucket?.dispatched) continue;
    const prevTerminal = byAttempt.get(attempt - 1)?.terminal?.terminal;
    if (prevTerminal === 'handoff') relayCount += 1;
    else rootCauses.push(canonicalCause(bucket.dispatched.failureRootCause));
  }
  // Global rework budget: counts failure reworks separately from normal continuity handoff relays
  // while keeping relay count independently bounded (H07).
  const reworkCount = rootCauses.length;
  const priorLeaseIds = events
    .filter((event) => event.class === 'claimed')
    .map((event) => event.leaseId);
  const reworkCap = Number.isSafeInteger(header.body?.reworkCap) && header.body.reworkCap >= 1
    ? header.body.reworkCap : DEFAULT_REWORK_CAP;
  const relayCap = DEFAULT_RELAY_CAP;
  // DS-PAR-1: the binding that governs the CURRENT attempt, and the execution package the task
  // declares. Both are caller DECLARATIONS — the view says so next to the flag, so no consumer
  // can read them as attested identity.
  const inboundTransfer = latestTransferBefore(buckets.length - 1, buckets);
  const transferEvents = attempts.map((attempt) => byAttempt.get(attempt).transfer).filter(Boolean);
  const binding = bindingForAttempt(Math.max(0, buckets.length - 1), buckets, headerPackage);
  return {
    schema: ENVELOPE_SCHEMA,
    taskId: header.valid ? header.body.taskId : null,
    createdAt: header.valid ? header.body.createdAt : null,
    authority: header.valid ? { ...header.body.authority, revision: dispatch?.authority?.revision ?? header.body.authority.revision } : null,
    attempt: current ? current.dispatched.attempt : 0,
    state,
    evidenceState,
    reworkCap,
    reworkCount,
    relayCap,
    relayCount,
    noProgressStreak,
    rootCauses,
    expectedRevision: dispatch?.expectedRevision || null,
    baselineHeadSha: dispatch?.baselineHeadSha || null,
    authorizationRef: dispatch?.authorizationRef || null,
    authorizationExpiresAt: dispatch?.authorizationExpiresAt ?? null,
    scopeRef: dispatch?.scopeRef ?? null,
    owner: claim?.owner || null,
    leaseId: claim?.leaseId || null,
    priorLeaseIds,
    leaseNote: claim ? OWNERSHIP_NOTE : null,
    // DS-PAR-1: the execution package of the task and the binding that governs this attempt.
    package: headerPackage ? {
      ...headerPackage,
      identityTrust: 'caller-declared',
      note: 'execution package identity is declared by the caller; DeepStack cannot attest it',
    } : null,
    binding: {
      ...binding,
      source: binding.packageId ? (inboundTransfer ? 'transfer' : 'task') : 'none',
      transferRef: inboundTransfer?.transferRef ?? null,
      identityTrust: 'caller-declared',
    },
    claim: claim ? {
      owner: claim.owner,
      leaseId: claim.leaseId,
      packageId: claim.packageId ?? null,
      role: claim.role ?? null,
      workspace: claim.workspace ?? null,
    } : null,
    // DS-PAR-3: the relay trail. `inboundTransfer` is the relay that brought the task to the
    // current attempt; `transfers` is the full audit trail.
    inboundTransfer,
    transfers: transferEvents,
    // DS-PAR-2: formal integration rights are never expressed or granted by this protocol.
    integration: {
      rights: 'none',
      granted: false,
      authority: INTEGRATION_AUTHORITY,
      note: INTEGRATION_NOTE,
    },
    candidateHeadSha: receipt?.candidateHeadSha || null,
    candidateTreeSha: receipt?.candidateTreeSha || null,
    evidenceRefs: receipt?.evidenceRefs || [],
    resultStatus: receipt?.resultStatus || null,
    nextStep: receipt?.nextStep ?? null,
    stopReason: receipt?.stopReason ?? handoffBody?.stopReason ?? null,
    handoff: handoffBody ? {
      stopReason: handoffBody.stopReason,
      workspaceClean: handoffBody.workspaceClean,
      externalEffectsRef: handoffBody.externalEffectsRef ?? null,
      leaseReleased: handoffBody.leaseReleased,
    } : null,
    verification: verified ? {
      verifiedBy: verified.verifiedBy,
      evidenceRefs: verified.evidenceRefs,
    } : null,
    review: reviewedBody ? {
      reviewRef: reviewedBody.reviewRef,
      independence: reviewedBody.independence,
      adjudication: reviewedBody.adjudication,
      reviewer: reviewedBody.reviewer,
      executor: reviewedBody.executor,
      // The protocol has no host attestation channel: session ids arrive from the caller. The
      // independence claim is therefore DECLARED, never VERIFIED — consumers must not read
      // `independence: separate-session` as a checked credential.
      identityTrust: 'caller-declared',
      identityNote: 'session ids are supplied by the caller; DeepStack cannot attest that the two sessions are independent',
    } : null,
    suspension: suspendedBody ? {
      waitOn: suspendedBody.waitOn,
      waitRef: suspendedBody.waitRef,
      resumed: Boolean(resumedBody),
    } : null,
    escalation: escalatedBody ? {
      reason: escalatedBody.reason,
      escalatedBy: escalatedBody.escalatedBy,
    } : null,
    acceptance: {
      // ACCEPTED is a human decision recorded in the project authority; DeepStack never stores it.
      // Only a COMPLETED receipt with independent review reaches deliveryEligible=true (H03).
      requiresIndependentReview: true,
      reviewRecorded: evidenceState === 'REVIEWED',
      // Escalation keeps the achieved evidence rung but holds delivery: the task is stopped and
      // waits on a human decision.
      deliveryEligible: receipt?.resultStatus === 'completed' && evidenceState === 'REVIEWED' && !escalatedBody,
      identityTrust: reviewedBody ? 'caller-declared' : null,
      evidenceState,
      basis: isStoppedReceipt
        ? 'stopped receipt is not a deliverable completed candidate (postmortem review only)'
        : escalatedBody
          ? 'the task is escalated (stopped); the evidence ladder is preserved but delivery waits on the human decision'
          : evidenceState === 'REVIEWED'
            ? 'an independent review is recorded; its identity is caller-declared, not attested'
            : (receipt ? 'no independent review recorded — a required reviewer is missing' : 'no receipt yet'),
    },
    problems,
    notes,
  };
}

function listEvents(taskDir) {
  let names = [];
  try { names = fs.readdirSync(taskDir); } catch { return { events: [], notes: [], problems: [] }; }
  const events = [];
  const notes = [];
  const problems = [];
  for (const name of names) {
    if (name === 'task.json' || name.startsWith('.')) continue;
    if (!EVENT_NAME.test(name)) {
      notes.push(`foreign-file:${name}`);
      continue;
    }
    const event = readEventFile(path.join(taskDir, name));
    if (event.valid) events.push(event.body);
    else {
      notes.push(`corrupt-event:${name}`);
      const attempt = EVENT_NAME.exec(name)[1];
      // DS-PAR-2/3: two rejections are structural violations rather than merely unparsable
      // content, so verification must fail loudly with a stable reason instead of degrading to
      // a note: an event that claims integration rights, and a relay whose evidence no longer
      // certifies the tree it carries.
      if (event.reason === 'integration-right-claimed') problems.push(`integration-right-claimed:${attempt}`);
      else if (event.reason === 'evidence-tree-mismatch') problems.push(`stale-transfer-evidence:${attempt}`);
      else problems.push(`corrupt-event:${attempt}`);
      // An event file that exists but is unreadable is foreign by construction (publish never
      // writes partial files). Whatever the shape, it is a STRUCTURAL violation, not a display
      // note: treating it as cosmetic would let a tampered envelope keep verifying PASS — a
      // damaged escalation record would silently un-stop a task, a damaged relay would silently
      // unbind it. The more specific reason above wins when there is one.
    }
  }
  events.sort((a, b) => (a.attempt - b.attempt) || (CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class)));
  return { events, notes, problems };
}

/** Read the derived view of one envelope. */
export function readEnvelope(repo, taskId, ctx = null) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  let taskDir;
  try {
    taskDir = path.join(envelopesRoot(repo, ctx), taskId);
  } catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  if (!fs.existsSync(path.join(taskDir, 'task.json'))) {
    return { status: 'FAIL', reason: 'task-not-found' };
  }
  const header = readTaskHeader(taskDir, taskId);
  const { events, notes, problems } = listEvents(taskDir);
  if (!header.valid) notes.push('task-header-invalid');
  // DS-PAR-2: a task identity that claims integration rights is refused by verification.
  if (header.raw && containsIntegrationClaim(header.raw)) problems.push('integration-right-claimed');
  const view = foldView(header, events, notes, problems);
  return { status: 'PASS', view, taskDir, header };
}

/** UNKNOWN guard: mutations refuse to act on a structurally corrupt envelope (fail closed, like the
 * writer lease CORRUPT state — only a human cleans it up). */
function corruptGuard(read) {
  if (read.status !== 'PASS') return read;
  if (read.view.notes.includes('task-header-invalid')) return { status: 'UNKNOWN', reason: 'task-header-invalid' };
  if (read.view.problems.length) return { status: 'UNKNOWN', reason: `envelope-corrupt:${read.view.problems[0]}` };
  return null;
}

function attemptGuard(view, attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) return { status: 'FAIL', reason: 'invalid-attempt' };
  if (attempt < view.attempt) return { status: 'FAIL', reason: 'stale-attempt', attempt: view.attempt };
  if (attempt > view.attempt) return { status: 'FAIL', reason: 'unknown-attempt', attempt: view.attempt };
  return null;
}

/**
 * Level 1 per-task transaction lock (<taskDir>/.tx.lock). Serializes read -> validate -> append
 * across concurrent processes on the same task without blocking unrelated tasks. Never steals a
 * lock by timestamp: if a holder crashes, callers fail closed (envelope-tx-busy) until a human
 * clears the lock via recoverTaskLock.
 *
 * R04: the holder writes its OWN identity member `<uuid>.owner.json` inside the lock directory,
 * and a failed member write aborts the acquisition (fail closed — identity is not optional
 * diagnostics). Release removes ONLY its own member and then rmdir's the directory only if empty,
 * so it can never unlink a fresh holder's identity. Recovery (recoverTaskLock) must name the
 * member it clears — a blind wipe could delete a LIVE holder's lock and admit a second concurrent
 * holder (the reproduced double-holder hazard).
 */
function lockMemberName(expectOwner) {
  const target = String(expectOwner).trim();
  if (!target) return null;
  if (target === 'owner.json' || target.endsWith('.owner.json')) return target;
  return `${target}.owner.json`;
}

function listLockMembers(lockDir) {
  return fs.readdirSync(lockDir).filter((name) => name === 'owner.json' || name.endsWith('.owner.json'));
}

/** Same liveness predicate as lib/writer-lease.mjs: EPERM means "alive but hidden", only ESRCH
 * means gone, and anything unanswerable counts as alive. */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    return null;
  }
}

function withTaskLock(taskDir, fn, options = {}) {
  const lockDir = path.join(taskDir, '.tx.lock');
  const ownerPath = path.join(lockDir, `${crypto.randomUUID()}.owner.json`);
  const timeoutMs = Number.isFinite(options?.lockTimeoutMs) && options.lockTimeoutMs >= 0
    ? options.lockTimeoutMs : DEFAULT_TX_LOCK_MS;
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  while (true) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') return { status: 'UNKNOWN', reason: 'lock-io-error' };
      const left = deadline - Date.now();
      if (left <= 0) return { status: 'UNKNOWN', reason: 'envelope-tx-busy' };
      sleepSyncMs(Math.min(delay, left));
      delay = Math.min(25, delay + 5);
    }
  }
  try {
    const fd = fs.openSync(ownerPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ppid: process.ppid, startedAt: new Date().toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Identity is what makes recovery safe: without it, refuse to run the critical section at all.
    try { fs.unlinkSync(ownerPath); } catch { /* partial or absent */ }
    try { fs.rmdirSync(lockDir); } catch { /* non-empty: never touched */ }
    return { status: 'UNKNOWN', reason: 'lock-owner-write-failed' };
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(ownerPath); } catch { /* already gone */ }
    try { fs.rmdirSync(lockDir); } catch { /* empty-only removal; ENOTEMPTY means another member */ }
  }
}

/** Read-only inspection of an abandoned .tx.lock: which identity members exist right now. */
export function inspectTaskLock(repo, taskId) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  let taskDir;
  try { taskDir = path.join(envelopesRoot(repo), taskId); }
  catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  const lockDir = path.join(taskDir, '.tx.lock');
  let stat;
  try { stat = fs.lstatSync(lockDir); }
  catch (error) {
    if (error.code === 'ENOENT') return { status: 'PASS', locked: false, taskId, members: [] };
    return { status: 'UNKNOWN', reason: 'lock-io-error' };
  }
  if (!stat.isDirectory()) return { status: 'UNKNOWN', reason: 'lock-not-a-directory' };
  const members = [];
  for (const name of listLockMembers(lockDir)) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(path.join(lockDir, name), 'utf8')); } catch { info = { unreadable: true }; }
    members.push({ member: name, pid: info?.pid ?? null, startedAt: info?.startedAt ?? null });
  }
  return { status: 'PASS', locked: true, taskId, members };
}

/**
 * Explicit human recovery for an abandoned .tx.lock directory left by a crashed process.
 * R04: destructive recovery must NAME its target (expectOwner — the `<uuid>` member shown by
 * inspectTaskLock, mirroring breakWriter's --expect-id). Only the named member is removed; the
 * directory is then rmdir'd only if empty, and a leftover member (a live or concurrently
 * recovered holder) is reported instead of being destroyed.
 */
export function recoverTaskLock(repo, taskId, { force = false, reason = '', expectOwner = '' } = {}) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  if (force !== true || typeof reason !== 'string' || reason.trim().length < 3) {
    return { status: 'FAIL', reason: 'force-and-reason-required' };
  }
  const member = lockMemberName(expectOwner);
  if (!member) return { status: 'FAIL', reason: 'recover-expect-owner-required' };
  let taskDir;
  try { taskDir = path.join(envelopesRoot(repo), taskId); }
  catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  const lockDir = path.join(taskDir, '.tx.lock');
  let stat;
  try { stat = fs.lstatSync(lockDir); }
  catch (error) {
    if (error.code === 'ENOENT') return { status: 'PASS', cleared: false, taskId, reason: 'already-unlocked' };
    return { status: 'UNKNOWN', reason: 'lock-io-error' };
  }
  // A non-directory .tx.lock cannot carry identity; removing tampered state is a human filesystem
  // decision, not something this gate guesses at.
  if (!stat.isDirectory()) return { status: 'UNKNOWN', reason: 'lock-not-a-directory' };
  let members;
  try { members = listLockMembers(lockDir); }
  catch { return { status: 'UNKNOWN', reason: 'lock-io-error' }; }
  // The named member carries the pid of the CLI that took the lock. A LIVE pid means a live
  // holder: clearing its member would admit a second concurrent holder into the same critical
  // section. Recovery is for holders that are provably gone; an unanswerable liveness check
  // counts as alive (fail closed).
  const namedMemberPath = path.join(lockDir, member);
  let memberPid = null;
  try {
    const body = JSON.parse(fs.readFileSync(namedMemberPath, 'utf8'));
    if (body && Number.isInteger(body.pid) && body.pid > 0) memberPid = body.pid;
  } catch { /* an unparsable member is still clearable: it cannot prove a live holder */ }
  if (memberPid !== null && isPidAlive(memberPid) !== false) {
    return { status: 'FAIL', reason: 'recover-owner-live', pid: memberPid, expectOwner: member,
      note: 'the named holder process is still alive; recover only after confirming that process is gone' };
  }
  if (!members.includes(member)) {
    // P1-2 (review): an IDENTITYLESS lock (holder crashed between mkdir and the member write, or
    // Windows released the member but an EPERM rmdir left the empty directory) is unreachable via
    // --expect-owner by construction. rmdirSync is only-if-empty, so clearing a member-less
    // directory cannot race a fresh holder into existence — the recoverer would have to hold the
    // removal window while a concurrent acquirer mkdirs FIRST, and then the directory is non-empty
    // and rmdir fails closed. Give the operator a named, actionable verdict instead of
    // recover-owner-not-found against a member list that can never match.
    if (members.length === 0) {
      const rest = [];
      try { for (const name of fs.readdirSync(lockDir)) rest.push(name); } catch { return { status: 'UNKNOWN', reason: 'lock-io-error' }; }
      if (rest.length === 0) {
        try { fs.rmdirSync(lockDir); } catch (error) {
          if (error.code === 'ENOTEMPTY') return { status: 'UNKNOWN', reason: 'recover-owner-vanished' };
          return { status: 'UNKNOWN', reason: 'recover-failed' };
        }
        return { status: 'PASS', cleared: true, taskId, recoveredMember: null, remainingMembers: [],
          identityless: true, reason: reason.trim(),
          note: 'empty identityless .tx.lock removed (no identity member to prove a holder). RACE WINDOW: a holder killed between mkdir and its member write is indistinguishable from residue, and a holder in that window right now could re-create the directory and write into a replacement holder\'s lock. Confirm no writer is running before relying on this verdict' };
      }
      return { status: 'UNKNOWN', reason: 'recover-blocked-by-residue', expectOwner: member, knownMembers: members, residue: rest };
    }
    return { status: 'FAIL', reason: 'recover-owner-not-found', expectOwner: member, knownMembers: members };
  }
  try {
    fs.unlinkSync(path.join(lockDir, member));
  } catch (error) {
    // The named member vanished mid-recovery: another recovery or the holder itself finished.
    // Re-inspect instead of assuming, and never touch what remains.
    if (error.code === 'ENOENT') return { status: 'UNKNOWN', reason: 'recover-owner-vanished' };
    return { status: 'UNKNOWN', reason: 'recover-failed' };
  }
  let remaining = [];
  try {
    fs.rmdirSync(lockDir);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') {
      return { status: 'UNKNOWN', reason: 'recover-failed' };
    }
  }
  // P1-1 (review): the cleared flag must describe the LOCK, not just the members. A non-member
  // residue (foreign file) keeps the directory and with it the envelope-tx-busy gate — claiming
  // success here would strand the operator with a lock the tool can no longer name.
  let lockGone = false;
  try { lockGone = !fs.existsSync(lockDir); } catch { lockGone = false; }
  if (!lockGone) {
    try { remaining = listLockMembers(lockDir); } catch { remaining = []; }
    const residue = [];
    try {
      for (const name of fs.readdirSync(lockDir)) {
        if (!remaining.includes(name)) residue.push(name);
      }
    } catch { /* directory vanished between checks */ }
    return { status: remaining.length ? 'PASS' : 'UNKNOWN',
      ...(remaining.length ? {} : { reason: 'recover-blocked-by-residue' }),
      cleared: false, taskId, recoveredMember: member, remainingMembers: remaining, residue,
      note: 'the lock directory still exists; envelope-tx-busy remains in force — remove the listed residue manually' };
  }
  return { status: 'PASS', cleared: true, taskId, recoveredMember: member, remainingMembers: [],
    reason: reason.trim() };
}

/** Strict two-level entry for writer-protected task operations (H01 + H04):
 * 1. Authenticate the secret writerToken via verifyWriter BEFORE reading or locking the task.
 * 2. Acquire Level 1 (<taskDir>/.tx.lock), then Level 2 (writer.active), re-verify the live
 *    token inside both locks, then execute read -> validate -> append atomically.
 */
function authorizeWriterOp(repo, taskId, params, fn, ctx = null) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  const integration = integrationGuard(params);
  if (integration) return integration;
  const payload = params && typeof params === 'object' ? params : {};
  if (typeof payload.writerToken !== 'string' || !payload.writerToken) {
    return { status: 'FAIL', reason: 'writer-token-required' };
  }
  if (payload.leaseId !== undefined && payload.leaseId !== null &&
      (typeof payload.leaseId !== 'string' || !LEASE_ID.test(payload.leaseId))) {
    return { status: 'FAIL', reason: 'invalid-lease-id' };
  }
  // P2: resolve the git-common-dir ONCE per operation and share it across every path lookup
  // below (preAuth/live verifyWriter, withWriterOp, readEnvelope, envelopesRoot).
  // PR-A: a caller that already owns a context (batch runner) passes it in, so a whole
  // governance chain resolves the repository once instead of once per step.
  let context = ctx;
  if (!context) {
    try { context = createGitContext(repo); }
    catch (error) {
      // A missing git executable is a broken installation, not an unlocked repository.
      return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
        ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
    }
  }
  const preAuth = verifyWriter(repo, payload.writerToken, context);
  if (preAuth.status === 'UNKNOWN') return preAuth;
  if (preAuth.status !== 'PASS') return { status: 'FAIL', reason: 'writer-lease-not-held' };
  if (payload.leaseId !== undefined && payload.leaseId !== null && payload.leaseId !== preAuth.id) {
    return { status: 'FAIL', reason: 'writer-lease-not-current' };
  }
  let taskDir;
  try { taskDir = path.join(envelopesRoot(repo, context), taskId); }
  catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  if (!fs.existsSync(path.join(taskDir, 'task.json'))) {
    return { status: 'FAIL', reason: 'task-not-found' };
  }
  return withTaskLock(taskDir, () => withWriterOp(repo, () => {
    const live = verifyWriter(repo, payload.writerToken, context);
    if (live.status === 'UNKNOWN') return live;
    if (live.status !== 'PASS') return { status: 'FAIL', reason: 'writer-lease-not-held' };
    if (payload.leaseId !== undefined && payload.leaseId !== null && payload.leaseId !== live.id) {
      return { status: 'FAIL', reason: 'writer-lease-not-current' };
    }
    const read = readEnvelope(repo, taskId, context);
    if (read.status !== 'PASS') return read;
    const guard = corruptGuard(read);
    if (guard) return guard;
    return fn(read, live);
  }, context), payload);
}

/** Non-writer task mutation entry (Level 1 <taskDir>/.tx.lock only). */
function withExistingTaskLock(repo, taskId, params, fn, ctx = null) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  const integration = integrationGuard(params);
  if (integration) return integration;
  let taskDir, context = ctx;
  try {
    if (!context) context = createGitContext(repo);
    taskDir = path.join(envelopesRoot(repo, context), taskId);
  }
  catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  if (!fs.existsSync(path.join(taskDir, 'task.json'))) {
    return { status: 'FAIL', reason: 'task-not-found' };
  }
  return withTaskLock(taskDir, () => {
    const read = readEnvelope(repo, taskId, context);
    if (read.status !== 'PASS') return read;
    const guard = corruptGuard(read);
    if (guard) return guard;
    return fn(read);
  }, params);
}

/** DS-PAR-1: bind the live lease's execution package to the package the task is bound to. Every
 * mismatch fails closed: the envelope narrows authority, it never widens it. The comparison is
 * made against the LIVE lease (not against what the caller says), so a caller cannot claim a
 * package it does not hold. */
function packageGuard(binding, lease) {
  if (!binding.packageId) {
    // The task declares no execution package: a packaged executor may not act on it.
    if (lease.packageId) return { status: 'FAIL', reason: 'package-unbound', packageId: lease.packageId };
    return null;
  }
  if (!lease.packageId) return { status: 'FAIL', reason: 'package-undeclared' };
  if (lease.packageId !== binding.packageId) {
    return { status: 'FAIL', reason: 'package-mismatch', expected: binding.packageId, actual: lease.packageId };
  }
  if (Array.isArray(binding.roles) && binding.roles.length) {
    if (!lease.role) return { status: 'FAIL', reason: 'package-role-undeclared' };
    if (!binding.roles.includes(lease.role)) {
      return { status: 'FAIL', reason: 'package-role-unauthorized', role: lease.role, roles: binding.roles };
    }
  }
  if (binding.workspace) {
    if (!lease.workspace) return { status: 'FAIL', reason: 'workspace-undeclared' };
    if (lease.workspace !== binding.workspace) {
      return { status: 'FAIL', reason: 'workspace-mismatch', expected: binding.workspace, actual: lease.workspace };
    }
  }
  if (binding.expiresAt && Date.now() > Date.parse(binding.expiresAt)) {
    return { status: 'FAIL', reason: 'package-expired', expiresAt: binding.expiresAt };
  }
  return null;
}

// -- Operations ---------------------------------------------------------------

function dispatchPayload(params) {
  return {
    authority: { kind: params.authorityKind, ref: params.authorityRef, revision: params.authorityRevision },
    expectedRevision: params.expectedRevision,
    baselineHeadSha: params.baselineHeadSha,
    authorizationRef: params.authorizationRef,
    authorizationExpiresAt: params.authorizationExpiresAt ?? null,
    scopeRef: params.scopeRef ?? null,
    failureRootCause: params.failureRootCause ?? null,
    dispatchedBy: params.dispatchedBy,
  };
}

/** The pure dispatch payload of a stored dispatched event (the header digest is computed over
 * exactly this shape, so a stored event and the create call agree byte-for-byte). */
const dispatchOf = (event) => ({
  authority: event.authority,
  expectedRevision: event.expectedRevision,
  baselineHeadSha: event.baselineHeadSha,
  authorizationRef: event.authorizationRef,
  authorizationExpiresAt: event.authorizationExpiresAt ?? null,
  scopeRef: event.scopeRef ?? null,
  failureRootCause: event.failureRootCause ?? null,
  dispatchedBy: event.dispatchedBy,
});

const validOptionalRef = (value) => value == null || (typeof value === 'string' && value.trim().length > 0);

/** Bounded execution (DS-04): the rework cap is part of the task identity set at create time, so a
 * replay cannot quietly loosen it. */
const normalizeReworkCap = (value) =>
  Number.isSafeInteger(value) && value >= 1 && value <= 10 ? value : DEFAULT_REWORK_CAP;

export function createTask(repo, params, ctx = null) {
  if (!validTaskId(params.taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  const integration = integrationGuard(params);
  if (integration) return integration;
  if (!AUTHORITY_KINDS.has(params.authorityKind)) return { status: 'FAIL', reason: 'invalid-authority-kind' };
  if (typeof params.authorityRef !== 'string' || !params.authorityRef.trim()) return { status: 'FAIL', reason: 'invalid-authority-ref' };
  if (typeof params.authorityRevision !== 'string' || !params.authorityRevision.trim()) return { status: 'FAIL', reason: 'invalid-authority-revision' };
  if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
  if (!FULL_SHA.test(params.baselineHeadSha || '')) return { status: 'FAIL', reason: 'invalid-baseline' };
  if (typeof params.authorizationRef !== 'string' || !params.authorizationRef.trim()) return { status: 'FAIL', reason: 'invalid-authorization' };
  if (params.authorizationExpiresAt != null && !isIsoDate(params.authorizationExpiresAt)) return { status: 'FAIL', reason: 'invalid-authorization-expiry' };
  if (!validOptionalRef(params.scopeRef)) return { status: 'FAIL', reason: 'invalid-scope' };
  if (params.reworkCap != null && !(Number.isSafeInteger(params.reworkCap) && params.reworkCap >= 1 && params.reworkCap <= 10)) {
    return { status: 'FAIL', reason: 'invalid-rework-cap' };
  }
  if (typeof params.dispatchedBy !== 'string' || !OWNER.test(params.dispatchedBy)) return { status: 'FAIL', reason: 'invalid-dispatcher' };
  // DS-PAR-1: the optional execution-package block is part of the task identity. It records WHO is
  // allowed to act (by declaration) — it never grants integration rights and never proves identity.
  const packageCheck = normalizePackage(params.package ?? null);
  if (!packageCheck.ok) return { status: 'FAIL', reason: packageCheck.reason };
  const taskPackage = packageCheck.value;

  let taskDir;
  try {
    taskDir = path.join(envelopesRoot(repo, ctx), params.taskId);
    fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { status: 'UNKNOWN', reason: (error.message === 'git-executable-not-found' || error.message === 'git-spawn-failed')
      ? error.message : (error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error') };
  }
  return withTaskLock(taskDir, () => {
    const payload = dispatchPayload(params);
    const reworkCap = normalizeReworkCap(params.reworkCap);
    const headerPath = path.join(taskDir, 'task.json');
    // The package block joins the create digest, so a replay cannot smuggle a different execution
    // package past the identity check. Absent packages keep the legacy digest shape byte-for-byte.
    const digestInput = { ...payload, reworkCap, ...(taskPackage ? { package: taskPackage } : {}) };
    const header = {
      schema: ENVELOPE_SCHEMA,
      taskId: params.taskId,
      createdAt: new Date().toISOString(),
      authority: payload.authority,
      reworkCap,
      ...(taskPackage ? { package: taskPackage } : {}),
      createPayloadDigest: digestPayload(digestInput),
    };
    // Exclusive identity publish makes duplicate dispatch impossible: a different payload against an
    // existing task is rejected, the same payload is an idempotent replay that completes a partial
    // create. Corrupted header content is foreign by construction and is never deleted here.
    let existingHeader = false;
    const published = publishEvent(taskDir, headerPath, header);
    if (published.ioError) return { status: 'UNKNOWN', reason: 'task-io-error' };
    if (!published.written) {
      // EEXIST: the replay is accepted only when the full header shape validates and the payload
      // digest matches — a digest alone does not make a corrupted file an identity. A valid header
      // with a different payload is a duplicate dispatch; unparsable header content is foreign
      // corruption (publish never writes partial files) and is only removed by a human.
      const headerShape = readTaskHeader(taskDir, params.taskId);
      const existing = published.conflict;
      if (headerShape.valid && existing &&
          existing.createPayloadDigest === header.createPayloadDigest &&
          existing.taskId === params.taskId) {
        existingHeader = true;
      } else if (headerShape.valid) {
        return { status: 'FAIL', reason: 'duplicate-dispatch' };
      } else {
        return { status: 'UNKNOWN', reason: 'task-header-invalid' };
      }
    }
    const appended = appendEvent(taskDir, 1, 'dispatched', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, 1, 'dispatched', payload)
        ? { status: 'PASS', taskId: params.taskId, attempt: 1, state: 'dispatched', replayed: true }
        : { status: 'FAIL', reason: 'duplicate-dispatch' };
    }
    return { status: 'PASS', taskId: params.taskId, attempt: 1, state: 'dispatched', replayed: existingHeader };
  }, params);
}

export function claimTask(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
    if (params.expectedRevision !== view.expectedRevision) {
      return { status: 'FAIL', reason: 'revision-conflict', expected: view.expectedRevision };
    }
    if (view.state === 'claimed') {
      if (view.leaseId !== live.id || view.owner !== params.owner) {
        return { status: 'FAIL', reason: 'already-claimed', owner: view.owner };
      }
      return { status: 'PASS', taskId, attempt: view.attempt, leaseId: view.leaseId, replayed: true };
    }
    if (view.state !== 'dispatched') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    if (view.authorizationExpiresAt && Date.now() > Date.parse(view.authorizationExpiresAt)) {
      return { status: 'FAIL', reason: 'authorization-expired', expiresAt: view.authorizationExpiresAt };
    }
    if (typeof params.owner !== 'string' || !OWNER.test(params.owner)) return { status: 'FAIL', reason: 'invalid-owner' };
    // A lease id is single-use per task: a fresh attempt must present a freshly acquired lease, so a
    // stale writer cannot re-present the identity of a lease that has already driven an attempt.
    if (view.priorLeaseIds.includes(live.id)) return { status: 'FAIL', reason: 'lease-reused' };
    // DS-PAR-1: the lease's execution package must match the binding of this attempt. A package
    // that was not declared, a foreign package, an unauthorized role, a foreign workspace or an
    // expired package are all refused — the claim is the authorization boundary.
    const bound = packageGuard(view.binding, live);
    if (bound) return bound;
    const payload = {
      owner: params.owner,
      leaseId: live.id,
      packageId: live.packageId ?? null,
      role: live.role ?? null,
      workspace: live.workspace ?? null,
    };
    const appended = appendEvent(read.taskDir, view.attempt, 'claimed', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'claimed', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, leaseId: live.id, replayed: true }
        : { status: 'FAIL', reason: 'already-claimed', owner: appended.conflict.owner || null };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, leaseId: live.id };
  }, ctx);
}

function receiptPayload(params) {
  return {
    terminal: 'executed',
    candidateHeadSha: params.candidateHeadSha,
    candidateTreeSha: params.candidateTreeSha,
    evidenceRefs: params.evidenceRefs,
    resultStatus: params.resultStatus,
    nextStep: params.nextStep ?? null,
    stopReason: params.stopReason ?? null,
  };
}

function currentReceipt(view) {
  return {
    terminal: 'executed',
    candidateHeadSha: view.candidateHeadSha,
    candidateTreeSha: view.candidateTreeSha,
    evidenceRefs: view.evidenceRefs,
    resultStatus: view.resultStatus,
    nextStep: view.nextStep,
    stopReason: view.resultStatus === 'stopped' ? view.stopReason : null,
  };
}

export function completeTask(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
    if (params.expectedRevision !== view.expectedRevision) {
      return { status: 'FAIL', reason: 'revision-conflict', expected: view.expectedRevision };
    }
    if (view.state === 'executed') {
      if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
      const replayPayload = receiptPayload(params);
      const same = sameEvent({ schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'terminal', ...currentReceipt(view) },
        view.attempt, 'terminal', replayPayload);
      return same ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'executed' }
        : { status: 'FAIL', reason: 'receipt-conflict' };
    }
    if (view.state !== 'claimed') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
    if (!FULL_SHA.test(params.candidateHeadSha || '')) return { status: 'FAIL', reason: 'invalid-candidate-head' };
    if (!FULL_SHA.test(params.candidateTreeSha || '')) return { status: 'FAIL', reason: 'invalid-candidate-tree' };
    const refs = Array.isArray(params.evidenceRefs) ? params.evidenceRefs : [];
    if (refs.length === 0) return { status: 'FAIL', reason: 'evidence-required' };
    const badFormat = refs.find((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref));
    if (badFormat !== undefined) return { status: 'FAIL', reason: 'invalid-evidence-ref', ref: String(badFormat) };
    // Evidence certifies a tree: a reference bound to any tree other than the submitted candidate is
    // stale (the candidate changed after the evidence was produced) and must be re-verified.
    const staleRefs = refs.filter((ref) => !ref.endsWith(`@${params.candidateTreeSha}`));
    if (staleRefs.length) return { status: 'FAIL', reason: 'evidence-tree-mismatch', staleRefs };
    if (!RESULT_STATUSES.has(params.resultStatus)) return { status: 'FAIL', reason: 'invalid-result-status' };
    if (params.resultStatus === 'completed' && params.stopReason != null) {
      return { status: 'FAIL', reason: 'stop-reason-only-for-stopped' };
    }
    if (params.resultStatus === 'stopped' && (typeof params.stopReason !== 'string' || params.stopReason.trim().length < 3)) {
      return { status: 'FAIL', reason: 'stop-reason-required' };
    }
    const payload = receiptPayload(params);
    const appended = appendEvent(read.taskDir, view.attempt, 'terminal', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'terminal', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'executed' }
        : { status: 'FAIL', reason: 'terminal-conflict', terminal: appended.conflict.terminal || null };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'executed',
      candidateTreeSha: params.candidateTreeSha, evidenceCount: refs.length };
  }, ctx);
}

function handoffPayload(params) {
  return {
    terminal: 'handoff',
    stopReason: params.stopReason,
    workspaceClean: params.workspaceClean,
    externalEffectsRef: params.externalEffectsRef ?? null,
    leaseReleased: params.leaseReleased,
  };
}

function currentHandoff(view) {
  return {
    terminal: 'handoff',
    stopReason: view.handoff?.stopReason ?? null,
    workspaceClean: view.handoff?.workspaceClean ?? null,
    externalEffectsRef: view.handoff?.externalEffectsRef ?? null,
    leaseReleased: view.handoff?.leaseReleased ?? null,
  };
}

export function handoffTask(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (view.state === 'handed-off') {
      if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
      const same = sameEvent(
        { schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'terminal', ...currentHandoff(view) },
        view.attempt, 'terminal', handoffPayload(params),
      );
      return same ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'handed-off' }
        : { status: 'FAIL', reason: 'handoff-conflict' };
    }
    if (view.state !== 'claimed') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
    if (typeof params.stopReason !== 'string' || params.stopReason.trim().length < 3) return { status: 'FAIL', reason: 'stop-reason-required' };
    if (typeof params.workspaceClean !== 'boolean') return { status: 'FAIL', reason: 'invalid-workspace-flag' };
    // The takeover precondition: an executor stops only with a reconciliation declaration — a dirty
    // workspace must name where its external side effects are recorded, or nobody may safely continue.
    if (!params.workspaceClean && (typeof params.externalEffectsRef !== 'string' || !params.externalEffectsRef.trim())) {
      return { status: 'FAIL', reason: 'reconciliation-incomplete' };
    }
    if (typeof params.leaseReleased !== 'boolean') return { status: 'FAIL', reason: 'invalid-lease-flag' };
    const payload = handoffPayload(params);
    const appended = appendEvent(read.taskDir, view.attempt, 'terminal', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'terminal', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'handed-off' }
        : { status: 'FAIL', reason: 'terminal-conflict', terminal: appended.conflict.terminal || null };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'handed-off' };
  }, ctx);
}

// -- DS-PAR-3: cross-workspace relay ------------------------------------------------
// The relay is a separate, verifiable record: handoff -> transfer -> redispatch. It states which
// execution package and workspace the work moves to, and it carries the candidate tree together
// with the evidence that certifies that tree. It never weakens the tree binding: the evidence
// must name the very tree that crosses the boundary, and the receiving attempt must be claimed
// by the lease bound to the named package/workspace.

function transferPayload(params, binding) {
  return {
    fromPackageId: binding.packageId ?? null,
    fromWorkspace: binding.workspace ?? null,
    toPackageId: params.toPackageId,
    toWorkspace: params.toWorkspace ?? null,
    candidateHeadSha: params.candidateHeadSha,
    candidateTreeSha: params.candidateTreeSha,
    evidenceRefs: params.evidenceRefs,
    transferRef: params.transferRef,
    transferredBy: params.transferredBy,
  };
}

export function recordTransfer(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    // The relay only exists after a handoff: the outgoing executor declares it is stopping, then
    // the relay is published, then the coordinator opens the next attempt.
    if (view.state !== 'handed-off') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
    const binding = view.binding;
    // The presenter must be the execution package this attempt is bound to: a package may not
    // publish a relay on behalf of another package.
    const bound = packageGuard(binding, live);
    if (bound) return bound;
    // A declared source that does not match the binding is a forged relay.
    if (params.fromPackageId != null && params.fromPackageId !== (binding.packageId ?? null)) {
      return { status: 'FAIL', reason: 'transfer-source-mismatch', field: 'fromPackageId',
        expected: binding.packageId ?? null, actual: params.fromPackageId };
    }
    if (params.fromWorkspace != null && params.fromWorkspace !== (binding.workspace ?? null)) {
      return { status: 'FAIL', reason: 'transfer-source-mismatch', field: 'fromWorkspace',
        expected: binding.workspace ?? null, actual: params.fromWorkspace };
    }
    if (typeof params.toPackageId !== 'string' || !PACKAGE_ID.test(params.toPackageId)) {
      return { status: 'FAIL', reason: 'invalid-transfer-target' };
    }
    const toWorkspace = params.toWorkspace ?? null;
    if (toWorkspace !== null && (typeof toWorkspace !== 'string' || !WORKSPACE_ID.test(toWorkspace))) {
      return { status: 'FAIL', reason: 'invalid-transfer-target' };
    }
    // A relay out of a workspace-bound task must name the workspace it hands over to.
    if (binding.workspace && !toWorkspace) return { status: 'FAIL', reason: 'transfer-workspace-required' };
    // A relay that changes nothing is not a relay: it must move the work to a different
    // package/workspace pair.
    if (params.toPackageId === (binding.packageId ?? null) && toWorkspace === (binding.workspace ?? null)) {
      return { status: 'FAIL', reason: 'transfer-not-a-relay' };
    }
    if (!FULL_SHA.test(params.candidateHeadSha || '')) return { status: 'FAIL', reason: 'invalid-candidate-head' };
    if (!FULL_SHA.test(params.candidateTreeSha || '')) return { status: 'FAIL', reason: 'invalid-candidate-tree' };
    const refs = Array.isArray(params.evidenceRefs) ? params.evidenceRefs : [];
    if (refs.length === 0) return { status: 'FAIL', reason: 'evidence-required' };
    const badFormat = refs.find((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref));
    if (badFormat !== undefined) return { status: 'FAIL', reason: 'invalid-evidence-ref', ref: String(badFormat) };
    // The evidence must certify the tree that crosses the workspace boundary.
    const staleRefs = refs.filter((ref) => !ref.endsWith(`@${params.candidateTreeSha}`));
    if (staleRefs.length) return { status: 'FAIL', reason: 'evidence-tree-mismatch', staleRefs };
    if (typeof params.transferRef !== 'string' || !params.transferRef.trim()) {
      return { status: 'FAIL', reason: 'invalid-transfer-ref' };
    }
    if (typeof params.transferredBy !== 'string' || !OWNER.test(params.transferredBy)) {
      return { status: 'FAIL', reason: 'invalid-transferrer' };
    }
    const payload = transferPayload(params, binding);
    const appended = appendEvent(read.taskDir, view.attempt, 'transfer', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'transfer', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: view.state }
        : { status: 'FAIL', reason: 'transfer-conflict' };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: view.state,
      toPackageId: params.toPackageId, toWorkspace, transferRef: params.transferRef };
  }, ctx);
}

// -- DS-03: deterministic verification and independent review ----------------
// The verifier is a distinct role from the writer and needs no writer lease: verification evidence
// (deterministic commands bound to the candidate tree) is what makes the event checkable.

export function recordVerification(repo, taskId, params, ctx = null) {
  return withExistingTaskLock(repo, taskId, params, (read) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (view.state !== 'executed' && view.state !== 'verified') {
      return { status: 'FAIL', reason: 'receipt-required', state: view.state };
    }
    if (typeof params.verifiedBy !== 'string' || !OWNER.test(params.verifiedBy)) return { status: 'FAIL', reason: 'invalid-verifier' };
    const refs = Array.isArray(params.evidenceRefs) ? params.evidenceRefs : [];
    if (refs.length === 0) return { status: 'FAIL', reason: 'evidence-required' };
    const badFormat = refs.find((ref) => typeof ref !== 'string' || !EVIDENCE_REF.test(ref));
    if (badFormat !== undefined) return { status: 'FAIL', reason: 'invalid-evidence-ref', ref: String(badFormat) };
    const staleRefs = refs.filter((ref) => !ref.endsWith(`@${view.candidateTreeSha}`));
    if (staleRefs.length) return { status: 'FAIL', reason: 'evidence-tree-mismatch', staleRefs };
    const payload = { verifiedBy: params.verifiedBy, evidenceRefs: refs };
    const appended = appendEvent(read.taskDir, view.attempt, 'verified', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'verified', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, state: 'verified', replayed: true }
        : { status: 'FAIL', reason: 'verification-conflict' };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'verified', evidenceCount: refs.length };
  }, ctx);
}

// Identity is recorded only as the host attests it. A model-name difference alone is NOT
// independence: separate-session requires two DIFFERENT session ids; otherwise the review is
// recorded as same-session or unknown and REVIEWED is never reached.
const normalizeIdentity = (role) => ({
  sessionId: typeof role?.sessionId === 'string' && role.sessionId.trim() ? role.sessionId.trim() : null,
  model: typeof role?.model === 'string' && role.model.trim() ? role.model.trim() : null,
  hostId: typeof role?.hostId === 'string' && role.hostId.trim() ? role.hostId.trim() : null,
});

export function recordReview(repo, taskId, params, ctx = null) {
  return withExistingTaskLock(repo, taskId, params, (read) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (view.state !== 'verified' && view.state !== 'reviewed') {
      return { status: 'FAIL', reason: 'verification-required', state: view.state };
    }
    if (!INDEPENDENCE.has(params.independence)) return { status: 'FAIL', reason: 'invalid-independence' };
    if (!ADJUDICATIONS.has(params.adjudication)) return { status: 'FAIL', reason: 'invalid-adjudication' };
    if (typeof params.reviewRef !== 'string' || !EVIDENCE_REF.test(params.reviewRef)) return { status: 'FAIL', reason: 'invalid-evidence-ref' };
    if (!params.reviewRef.endsWith(`@${view.candidateTreeSha}`)) {
      return { status: 'FAIL', reason: 'evidence-tree-mismatch', staleRefs: [params.reviewRef] };
    }
    const reviewer = normalizeIdentity(params.reviewer);
    const executor = normalizeIdentity(params.executor);
    if (params.independence === 'separate-session' &&
        !(reviewer.sessionId && executor.sessionId && reviewer.sessionId !== executor.sessionId)) {
      return { status: 'FAIL', reason: 'independence-unsupported',
        note: 'separate-session requires two different attested session ids; record unknown instead' };
    }
    if (typeof params.recordedBy !== 'string' || !OWNER.test(params.recordedBy)) return { status: 'FAIL', reason: 'invalid-recorder' };
    const payload = { reviewRef: params.reviewRef, reviewer, executor, independence: params.independence,
      adjudication: params.adjudication, recordedBy: params.recordedBy };
    const appended = appendEvent(read.taskDir, view.attempt, 'reviewed', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'reviewed', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, state: view.state === 'reviewed' ? 'reviewed' : 'verified', replayed: true }
        : { status: 'FAIL', reason: 'review-conflict' };
    }
    const independent = view.resultStatus === 'completed' && params.independence === 'separate-session' && params.adjudication === 'no-blockers';
    return { status: 'PASS', taskId, attempt: view.attempt, state: independent ? 'reviewed' : 'verified',
      evidenceState: independent ? 'REVIEWED' : 'VERIFIED',
      ...(independent ? {} : {
        note: view.resultStatus === 'stopped'
          ? 'postmortem review recorded on stopped receipt; deliverable REVIEWED not attained'
          : 'review recorded honestly; REVIEWED is not attained',
      }) };
  }, ctx);
}

// -- DS-04: bounded execution — suspend while waiting, escalate when going in circles ----------

export function suspendTask(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (view.state === 'suspended') {
      if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
      // Replay is judged against the STORED event: comparing the request with itself would accept
      // a different wait reason as if it had been recorded.
      const payload = { waitOn: params.waitOn, waitRef: params.waitRef };
      const stored = { waitOn: view.suspension?.waitOn, waitRef: view.suspension?.waitRef };
      return sameEvent({ schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'suspended', ...stored },
        view.attempt, 'suspended', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'suspended' }
        : { status: 'FAIL', reason: 'suspend-conflict' };
    }
    if (view.state !== 'claimed') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
    if (!WAITONS.has(params.waitOn)) return { status: 'FAIL', reason: 'invalid-wait-on' };
    if (typeof params.waitRef !== 'string' || !params.waitRef.trim()) return { status: 'FAIL', reason: 'invalid-wait-ref' };
    const payload = { waitOn: params.waitOn, waitRef: params.waitRef };
    const appended = appendEvent(read.taskDir, view.attempt, 'suspended', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'suspended', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'suspended' }
        : { status: 'FAIL', reason: 'suspend-conflict' };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'suspended',
      note: 'suspend waits without polling; the lease stays held and never auto-expires' };
  }, ctx);
}

export function resumeTask(repo, taskId, params, ctx = null) {
  return authorizeWriterOp(repo, taskId, params, (read, live) => {
    const { view } = read;
    const stale = attemptGuard(view, params.attempt);
    if (stale) return stale;
    if (view.state !== 'suspended') {
      // A resume that already happened is an idempotent replay (the response may have been lost).
      if (view.suspension?.resumed) {
        if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
        return { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: view.state };
      }
      return { status: 'FAIL', reason: 'not-suspended', state: view.state };
    }
    if (view.leaseId !== live.id) return { status: 'FAIL', reason: 'writer-lease-not-current' };
    const payload = { resumedBy: view.owner || 'unknown' };
    const appended = appendEvent(read.taskDir, view.attempt, 'resumed', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'resumed', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'claimed' }
        : { status: 'FAIL', reason: 'resume-conflict' };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'claimed' };
  }, ctx);
}

/** Safety stop: records that this task may not continue (same root cause reworked to the cap, or a
 * human/operator decision). Escalation is not a dead end to unlock silently — redispatch stays
 * rejected; a human re-creates the task with a new identity if work must genuinely continue. */
export function escalateTask(repo, taskId, params, ctx = null) {
  return withExistingTaskLock(repo, taskId, params, (read) => {
    const { view } = read;
    if (view.state === 'escalated') {
      const payload = { reason: params.reason, escalatedBy: params.escalatedBy };
      const stored = { reason: view.escalation?.reason, escalatedBy: view.escalation?.escalatedBy };
      return sameEvent({ schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'escalated', ...stored },
        view.attempt, 'escalated', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'escalated' }
        : { status: 'FAIL', reason: 'escalation-conflict' };
    }
    // A safety stop must be reachable from any live state: waiting on CI, mid-flight, fully reviewed,
    // or never claimed at all. Only an uninitialized or already-escalated task cannot be stopped.
    if (view.state === 'uninitialized' || view.state === 'escalated') {
      return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
    }
    if (typeof params.reason !== 'string' || params.reason.trim().length < 3) return { status: 'FAIL', reason: 'stop-reason-required' };
    if (typeof params.escalatedBy !== 'string' || !OWNER.test(params.escalatedBy)) return { status: 'FAIL', reason: 'invalid-escalator' };
    const payload = { reason: params.reason, escalatedBy: params.escalatedBy };
    const appended = appendEvent(read.taskDir, view.attempt, 'escalated', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, view.attempt, 'escalated', payload)
        ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'escalated' }
        : { status: 'FAIL', reason: 'escalation-conflict' };
    }
    return { status: 'PASS', taskId, attempt: view.attempt, state: 'escalated',
      note: 'task stopped: no further attempts may be dispatched' };
  }, ctx);
}

export function redispatchTask(repo, taskId, params, ctx = null) {
  return withExistingTaskLock(repo, taskId, params, (read) => {
    const { view } = read;
    if (view.state === 'escalated') return { status: 'FAIL', reason: 'task-escalated' };
    // A retry after a lost response arrives while the target attempt is already dispatched.
    const isRetry = view.state === 'dispatched';
    // A review that asks for rework is an explicit instruction to rework: without this path the
    // 'rework-required' verdict would be a dead end (the only way out would be escalate).
    const reworkRequested = view.review?.adjudication === 'rework-required';
    const redispatchable = ['executed', 'handed-off'].includes(view.state) ||
      (reworkRequested && ['verified', 'reviewed'].includes(view.state));
    if (!isRetry && !redispatchable) {
      return { status: 'FAIL', reason: 'previous-attempt-active', state: view.state };
    }
    if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
    if (!FULL_SHA.test(params.baselineHeadSha || '')) return { status: 'FAIL', reason: 'invalid-baseline' };
    if (typeof params.dispatchedBy !== 'string' || !OWNER.test(params.dispatchedBy)) return { status: 'FAIL', reason: 'invalid-dispatcher' };
    if (!validOptionalRef(params.scopeRef)) return { status: 'FAIL', reason: 'invalid-scope' };
    if (params.authorityRevision !== undefined && (typeof params.authorityRevision !== 'string' || !params.authorityRevision.trim())) {
      return { status: 'FAIL', reason: 'invalid-authority-revision' };
    }
    const rootCause = typeof params.failureRootCause === 'string' && params.failureRootCause.trim()
      ? params.failureRootCause.trim() : null;
    if (params.failureRootCause != null && !rootCause) return { status: 'FAIL', reason: 'invalid-root-cause' };
    const authorizationRef = params.authorizationRef ?? view.authorizationRef;
    if (typeof authorizationRef !== 'string' || !authorizationRef.trim()) return { status: 'FAIL', reason: 'invalid-authorization' };
    const authorizationExpiresAt = params.authorizationExpiresAt !== undefined
      ? params.authorizationExpiresAt : view.authorizationExpiresAt;
    if (authorizationExpiresAt !== null && !isIsoDate(authorizationExpiresAt)) {
      return { status: 'FAIL', reason: 'invalid-authorization-expiry' };
    }
    const scopeRef = params.scopeRef !== undefined ? params.scopeRef : view.scopeRef;
    // DS-PAR-1: an expired execution package cannot open a new attempt. The expiry gates ENTRY
    // (like the task authorization): an attempt already running is governed by its live lease.
    if (view.package?.expiresAt && Date.now() > Date.parse(view.package.expiresAt)) {
      return { status: 'FAIL', reason: 'package-expired', expiresAt: view.package.expiresAt };
    }
    const attempt = view.attempt + 1;
    const payload = dispatchPayload({
      authorityKind: view.authority.kind,
      authorityRef: view.authority.ref,
      authorityRevision: params.authorityRevision ?? view.authority.revision,
      expectedRevision: params.expectedRevision,
      baselineHeadSha: params.baselineHeadSha,
      authorizationRef,
      authorizationExpiresAt,
      scopeRef,
      dispatchedBy: params.dispatchedBy,
    });
    payload.failureRootCause = rootCause;
    // Idempotent replay first: an exact re-send of an already-recorded dispatch must return
    // replayed:true even when its cause bucket has since reached the cap (the breaker below only
    // gates genuinely NEW dispatches; a replay records nothing). A retry after a lost response
    // targets the CURRENT unclaimed attempt; a concurrent retry targets the next one.
    for (const probeAttempt of isRetry ? [view.attempt] : [attempt]) {
      const existing = readEventFile(path.join(read.taskDir, `${probeAttempt}.dispatched.json`));
      if (existing.valid) {
        return sameEvent(existing.body, probeAttempt, 'dispatched', payload)
          ? { status: 'PASS', taskId, attempt: probeAttempt, state: 'dispatched', replayed: true }
          : { status: 'FAIL', reason: 'dispatch-conflict' };
      }
      if (isRetry) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    }
    // DS-04 circuit breakers ... (genuinely new dispatches only)
    const isRelay = view.state === 'handed-off';
    const causeKey = canonicalCause(rootCause);
    if (isRelay) {
      if (view.relayCount >= view.relayCap) {
        return { status: 'FAIL', reason: 'relay-cap-reached', cap: view.relayCap, relays: view.relayCount };
      }
      if (view.noProgressStreak >= view.reworkCap) {
        return { status: 'FAIL', reason: 'no-progress-cap-reached', streak: view.noProgressStreak, cap: view.reworkCap };
      }
    } else {
      const prior = view.rootCauses.filter((cause) => cause === causeKey).length;
      if (prior >= view.reworkCap) {
        return { status: 'FAIL', reason: 'rework-cap-reached',
          rootCause: causeKey || '(no root cause declared)', cap: view.reworkCap, occurrences: prior };
      }
      // Brake order by information content: same cause first, then unchanged candidate tree, then global budget.
      if (view.noProgressStreak >= view.reworkCap) {
        return { status: 'FAIL', reason: 'no-progress-cap-reached', streak: view.noProgressStreak, cap: view.reworkCap };
      }
      if (view.reworkCount >= view.reworkCap) {
        return { status: 'FAIL', reason: 'rework-cap-reached',
          rootCause: causeKey || '(no root cause declared)', cap: view.reworkCap, occurrences: view.reworkCount, scope: 'global' };
      }
    }
    if (view.attempt >= 1 + view.reworkCap + view.relayCap) {
      return { status: 'FAIL', reason: 'attempt-cap-reached', attempt: view.attempt };
    }
    const appended = appendEvent(read.taskDir, attempt, 'dispatched', payload);
    if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
    if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
    if (appended.conflict) {
      return sameEvent(appended.conflict, attempt, 'dispatched', payload)
        ? { status: 'PASS', taskId, attempt, state: 'dispatched', replayed: true }
        : { status: 'FAIL', reason: 'dispatch-conflict' };
    }
    return { status: 'PASS', taskId, attempt, state: 'dispatched',
      note: 'next claim requires a freshly acquired writer lease (single-use lease ids)' };
  }, ctx);
}

function verifyCommitAndTree(repo, commitSha, expectedTreeSha, missingReason, mismatchReason = 'candidate-tree-mismatch') {
  const cwd = path.resolve(repo);
  const exists = spawnSync('git', ['-C', cwd, 'cat-file', '-e', `${commitSha}^{commit}`], {
    encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv(),
  });
  if (exists.status !== 0) return missingReason;
  if (expectedTreeSha) {
    const resolved = spawnSync('git', ['-C', cwd, 'rev-parse', `${commitSha}^{tree}`], {
      encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv(),
    });
    if (resolved.status !== 0 || resolved.stdout.trim() !== expectedTreeSha) return mismatchReason;
  }
  return null;
}

/**
 * PR-A: one `git cat-file --batch-check` process answers every object question of a single
 * verification instead of one `cat-file -e` + one `rev-parse` per object. The reason codes are
 * identical to the per-object path (missing commit -> missingReason, wrong or absent tree ->
 * mismatchReason). When the batch itself cannot answer (git unavailable, unexpected output
 * shape) the caller falls back to the per-object path, so a batching failure never turns a
 * verdict into a different one.
 */
function verifyObjectsBatched(repo, objects) {
  if (objects.length === 0) return [];
  const queries = [];
  for (const object of objects) {
    queries.push(`${object.head}^{commit}`);
    if (object.tree) queries.push(`${object.head}^{tree}`);
  }
  const result = spawnSync('git', ['-C', path.resolve(repo), 'cat-file', '--batch-check'], {
    input: `${queries.join('\n')}\n`, encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv(),
  });
  if (result.error || result.status !== 0) return null;
  const answers = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (answers.length !== queries.length) return null;
  const byQuery = new Map();
  answers.forEach((answer, index) => {
    const parts = answer.split(/\s+/).filter((part) => part.length > 0);
    // `--batch-check` answers one line per query, in order. A HIT echoes the RESOLVED object
    // name ("<oid> <type> <size>"); a MISS echoes the query itself ("<query> missing"). The answer
    // is bound to its query by POSITION, never by parsing the echoed name.
    if (parts.length >= 3) byQuery.set(queries[index], { name: parts[0], type: parts[1] });
    else byQuery.set(queries[index], { name: parts[1] === 'missing' || parts[1] === 'ambiguous' ? parts[1] : null, type: null });
  });
  const problems = [];
  for (const object of objects) {
    const commit = byQuery.get(`${object.head}^{commit}`);
    if (!commit || commit.name === 'missing' || commit.name === 'ambiguous' || commit.type !== 'commit') {
      problems.push(object.missingReason);
      continue;
    }
    if (object.tree) {
      const tree = byQuery.get(`${object.head}^{tree}`);
      if (!tree || tree.name === 'missing' || tree.name === 'ambiguous' || tree.name !== object.tree) {
        problems.push(object.mismatchReason);
      }
    }
  }
  return problems;
}

/** The candidate-object facts a strict verification must check (R02): the current receipt and
 * EVERY relay in the trail — an outgoing relay is as much an entity claim as a receipt, and a
 * consumed inbound relay must keep being checked even after the receiving attempt has its own
 * receipt. `view.transfers` covers the current attempt's outgoing relay, the consumed inbound
 * relay and every historical relay in the same object store. */
function collectCandidateObjects(view) {
  const objects = [];
  if (view.candidateHeadSha) {
    objects.push({ head: view.candidateHeadSha, tree: view.candidateTreeSha,
      missingReason: 'candidate-commit-missing', mismatchReason: 'candidate-tree-mismatch' });
  }
  for (const transfer of view.transfers || []) {
    objects.push({ head: transfer.candidateHeadSha, tree: transfer.candidateTreeSha,
      missingReason: 'transfer-commit-missing', mismatchReason: 'transfer-tree-mismatch' });
  }
  return objects;
}

/** The tree-bound evidence refs the envelope asserts on the CURRENT acceptance path: receipt,
 * verification, review and relays. (Unbound pointers such as handoff externalEffectsRef,
 * suspension waitRef or the dispatch authorizationRef are audit-trail fields, not delivery
 * evidence — they never gate acceptance and are therefore not consumption targets.) */
function collectEvidenceRefs(view) {
  return [...new Set([
    ...view.evidenceRefs,
    ...(view.verification?.evidenceRefs || []),
    ...(view.review?.reviewRef ? [view.review.reviewRef] : []),
    ...(view.transfers || []).flatMap((transfer) => transfer.evidenceRefs || []),
  ])];
}

// R01: verifyTask distinguishes three layers that must never be conflated by a consumer:
// 1. structural validity      — problems === [] (events, digests, transitions, tree-bound refs);
// 2. git-object binding       — verifyGitObjects=true and the declared commits/trees exist (H02);
// 3. evidence consumption     — the REFERENCED artifacts (reports, CI runs, review records) exist
//    and say what the envelope claims. The envelope never fetches: `resolveEvidence(ref, ctx)` is
//    a consumer-provided synchronous resolver returning 'ok' | 'missing' | 'unknown'. Without it
//    the result states `evidenceConsumption.performed: false` — refs are caller-declared strings
//    and a structural+git PASS is NOT an acceptance decision.
export function verifyTask(repo, taskId, { expectedTreeSha, verifyGitObjects = false, resolveEvidence, ctx = null } = {}) {
  const read = readEnvelope(repo, taskId, ctx);
  if (read.status !== 'PASS') return read;
  const { view } = read;
  const problems = [...view.problems];
  if (resolveEvidence !== undefined && typeof resolveEvidence !== 'function') {
    return { status: 'FAIL', taskId, reason: 'invalid-evidence-resolver' };
  }
  if (expectedTreeSha !== undefined) {
    if (!FULL_SHA.test(expectedTreeSha || '')) return { status: 'FAIL', reason: 'invalid-expected-tree' };
    if (!['executed', 'verified', 'reviewed'].includes(view.state)) problems.push('candidate-not-executed');
    else if (view.candidateTreeSha !== expectedTreeSha) problems.push('stale-candidate');
  }
  if (verifyGitObjects === true) {
    // R02: every relay in the trail is an entity claim about git objects in this same object
    // store — verify the receipt AND all relays, not just whichever head the view shows first.
    const objects = [];
    if (view.baselineHeadSha) {
      objects.push({ head: view.baselineHeadSha, tree: null,
        missingReason: 'baseline-commit-missing', mismatchReason: 'candidate-tree-mismatch' });
    }
    const seen = new Set();
    for (const object of collectCandidateObjects(view)) {
      const key = `${object.head}@${object.tree ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      objects.push(object);
    }
    const batched = verifyObjectsBatched(repo, objects);
    if (batched === null) {
      for (const object of objects) {
        const candProblem = verifyCommitAndTree(repo, object.head, object.tree, object.missingReason, object.mismatchReason);
        if (candProblem) problems.push(candProblem);
      }
    } else {
      problems.push(...batched);
    }
  }
  const staleEvidence = view.evidenceRefs.filter((ref) => !ref.endsWith(`@${view.candidateTreeSha}`));
  if (staleEvidence.length) problems.push('stale-evidence');
  const staleVerification = (view.verification?.evidenceRefs || []).filter((ref) => !ref.endsWith(`@${view.candidateTreeSha}`));
  if (staleVerification.length) problems.push('stale-verification');
  if (view.review?.reviewRef && !view.review.reviewRef.endsWith(`@${view.candidateTreeSha}`)) {
    problems.push('stale-review');
  }
  // Layer 3 (R01): the envelope lists its referenced evidence honestly; only a consumer-supplied
  // resolver turns that list into an existence/result verdict. A resolver exception is UNRESOLVED
  // (never silently 'ok'), and the envelope itself performs no I/O beyond this repository.
  const refs = collectEvidenceRefs(view);
  let consumption;
  let unresolved = [];
  if (typeof resolveEvidence === 'function') {
    const missing = [];
    const resolved = [];
    unresolved = [];
    for (const ref of refs) {
      let verdict;
      try {
        verdict = resolveEvidence(ref, { taskId, attempt: view.attempt, candidateTreeSha: view.candidateTreeSha });
      } catch {
        verdict = 'unknown';
      }
      if (verdict === 'ok') resolved.push(ref);
      else if (verdict === 'missing') missing.push(ref);
      else unresolved.push(ref);
    }
    consumption = { performed: true, checked: refs.length, resolved: resolved.length, missing, unresolved };
    if (missing.length) problems.push('evidence-ref-missing');
  } else {
    consumption = { performed: false, refs: refs.length,
      note: 'evidence references are caller-declared strings; verify checked their shape and tree binding only — a consumer must resolve them (existence + outcome) before treating this as acceptance' };
  }
  if (problems.length) {
    return { status: 'FAIL', taskId, reason: problems[0], problems, attempt: view.attempt, state: view.state,
      resultStatus: view.resultStatus, evidenceConsumption: consumption };
  }
  if (view.notes.length) {
    return { status: 'UNKNOWN', taskId, reason: 'envelope-notes', notes: view.notes, attempt: view.attempt,
      state: view.state, resultStatus: view.resultStatus, evidenceConsumption: consumption };
  }
  if (unresolved.length) {
    return { status: 'UNKNOWN', taskId, reason: 'evidence-ref-unresolved', unresolved, attempt: view.attempt,
      state: view.state, resultStatus: view.resultStatus, evidenceConsumption: consumption };
  }
  return { status: 'PASS', taskId, attempt: view.attempt, state: view.state,
    resultStatus: view.resultStatus,
    evidenceState: view.evidenceState,
    evidenceBinding: verifyGitObjects === true ? 'git-objects-verified' : 'structural-only',
    evidenceConsumption: consumption,
    identityTrust: view.review?.identityTrust || null,
    acceptance: { ...view.acceptance,
      evidenceConsumed: consumption.performed,
      basis: consumption.performed
        ? view.acceptance.basis
        : `${view.acceptance.basis}; evidence refs were not resolved by a consumer`,
    },
    // DS-PAR-1/2: the verification projection carries the execution binding and the explicit
    // "no integration rights" statement, so a consumer never has to infer them from prose.
    binding: view.binding,
    integration: view.integration,
    candidateTreeSha: view.candidateTreeSha, evidenceCount: view.evidenceRefs.length };
}

export function showEnvelope(repo, taskId, ctx = null) {
  const read = readEnvelope(repo, taskId, ctx);
  if (read.status !== 'PASS') return read;
  return { status: 'PASS', view: read.view };
}
