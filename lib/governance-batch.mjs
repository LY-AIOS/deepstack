/**
 * Governance chain runner (PR-A).
 *
 * A host that drives one delivery today makes eight tool calls: acquire a writer lease, then
 * create/claim/complete/record-verified/record-review/verify the envelope, then release the
 * lease. Every call costs a process start (≈70 ms) plus a host round trip (seconds). This runner
 * executes the same sequence in ONE process, sharing ONE repository resolution, so the host pays
 * one round trip and one process.
 *
 * It changes nothing about the protocol: every step is the very same library call the CLI makes,
 * under the very same per-task lock and live-lease re-verification, and every step keeps its own
 * verdict. The runner only decides WHEN to stop and WHAT to report.
 *
 * Honesty rules that shape the implementation:
 * - the writer token never travels in a plan: it is read from the environment, or produced by a
 *   `lease-acquire` step and kept in memory only;
 * - the lease identity is taken from the LIVE lease, never from the plan;
 * - a flag that is not in the operation's schema is refused, never dropped;
 * - the first non-PASS step stops the chain and is reported as such — later steps did not run;
 * - every step entry carries the evidence projection the CLI prints for that verdict — a bare
 *   PASS never hides consumption, binding, identity trust or the delivery qualification;
 * - one chain, one task: the task is pinned by the plan or by the first step that establishes
 *   one, and a step naming a different task is refused even when the plan named none;
 * - an unresolved final lease release (the member could not be removed) turns a passing chain
 *   UNKNOWN: a possibly-still-locked repository is never reported as complete success.
 */
import { createGitContext } from './git-env.mjs';
import { acquireWriter, releaseWriter, verifyWriter } from './writer-lease.mjs';
import {
  createTask, claimTask, completeTask, handoffTask, recordTransfer, recordVerification, recordReview,
  suspendTask, resumeTask, escalateTask, redispatchTask, verifyTask, showEnvelope, readEnvelope,
  setDurabilityMode, durabilityModeOf,
} from './task-envelope.mjs';
import { ENVELOPE_OPS, LEASE_OPS, FORBIDDEN_PLAN_FLAGS } from './flag-schema.mjs';

const WRITER_TOKEN_ENV = 'DEEPSTACK_WRITER_TOKEN';

/** The operations whose `expected-revision` may be the literal "current": the runner resolves
 * it from the envelope that exists right now. `envelope-create` is excluded — it dispatches a
 * task that does not exist yet, so there is nothing to resolve. */
const RESOLVABLE_REVISION_OPS = new Set(Object.keys(ENVELOPE_OPS).filter((op) => op !== 'envelope-create'));

function fail(reason, extra = {}) {
  return { status: 'FAIL', reason, ...extra };
}

/** Turn plan flags into typed library parameters. An unknown flag, a forbidden flag or a value
 * of the wrong shape is refused — never coerced and never ignored. */
function buildParams(op, schema, flags) {
  const params = {};
  for (const [name, value] of Object.entries(flags)) {
    // The forbidden set is matched on a normalized name (case, dash and underscore insensitive):
    // a plan must not be able to smuggle the token through a spelling the schema does not know.
    const normalized = name.toLowerCase().replace(/[-_]/g, '');
    if (FORBIDDEN_PLAN_FLAGS.includes(normalized)) return { error: `forbidden flag: --${name}` };
    // Object.hasOwn, not a plain lookup: `schema['__proto__']` would answer with
    // Object.prototype and accept a flag nobody declared.
    const entry = Object.hasOwn(schema, name) ? schema[name] : undefined;
    if (!entry) return { error: `unknown flag: --${name}` };
    const raw = Array.isArray(value) ? value : [value];
    if (entry.type === 'string[]') {
      if (raw.some((item) => typeof item !== 'string')) return { error: `invalid value: --${name}` };
      params[entry.param] = raw;
      continue;
    }
    if (raw.length !== 1) return { error: `invalid value: --${name}` };
    const single = raw[0];
    if (entry.switch) {
      // A switch takes no value: in a plan it is written as a boolean.
      if (single !== true && single !== 'true') return { error: `invalid value: --${name}` };
      params[entry.param] = true;
      continue;
    }
    if (entry.type === 'number') {
      const parsed = typeof single === 'number' ? single : (typeof single === 'string' ? Number(single) : Number.NaN);
      if (!Number.isSafeInteger(parsed)) return { error: `invalid value: --${name}` };
      params[entry.param] = parsed;
      continue;
    }
    if (entry.type === 'boolean') {
      if (single === true || single === 'true') params[entry.param] = true;
      else if (single === false || single === 'false') params[entry.param] = false;
      else return { error: `invalid value: --${name}` };
      continue;
    }
    if (typeof single !== 'string') return { error: `invalid value: --${name}` };
    params[entry.param] = single;
  }
  return { params };
}

/** The execution package of a create step: absent unless the plan declares one, mirroring the
 * CLI (an absent package keeps the legacy dispatch digest byte-for-byte). */
function packageBlock(params) {
  const declared = params.packageId !== undefined || params.packageRoles !== undefined ||
    params.packageIssuer !== undefined || params.packageWorkspace !== undefined ||
    params.packageExpiresAt !== undefined;
  if (!declared) return null;
  const roles = params.packageRoles === undefined ? []
    : String(params.packageRoles).split(',').map((role) => role.trim()).filter(Boolean);
  return {
    packageId: params.packageId,
    roles,
    issuer: params.packageIssuer,
    workspace: params.packageWorkspace ?? null,
    expiresAt: params.packageExpiresAt ?? null,
  };
}

/**
 * Run one declared chain.
 * plan: { taskId?: string, steps: [{ op: string, flags?: object }] }
 * options: { env?: object }
 * Returns { status, steps: [{ op, status, reason?, ... }], taskId?, stoppedAt? }.
 */
export function runGovernanceChain(repo, plan, options = {}) {
  // The durability mode is a property of THIS RUN: it is set before the chain starts and restored
  // afterwards, so a relaxed run cannot leave the process relaxed for the next caller.
  const previousDurability = durabilityModeOf();
  const state = { leaseRelease: null };
  let outcome;
  try {
    outcome = runChainBody(repo, plan, options, state);
  } finally {
    setDurabilityMode(previousDurability);
  }
  if (!state.leaseRelease) return outcome;
  // The chain steps may all have passed, but if the chain's own lease cleanup is UNRESOLVED the
  // repository may still be locked — the overall verdict must not claim complete success.
  if (state.releaseUnresolved && outcome.status === 'PASS') {
    return { ...outcome, status: 'UNKNOWN', reason: 'lease-release-failed', leaseRelease: state.leaseRelease };
  }
  return { ...outcome, leaseRelease: state.leaseRelease };
}

function runChainBody(repo, plan, options, state) {
  const env = options.env ?? process.env;
  // The durability mode is REPORTED with the result: a consumer must never mistake a
  // relaxed-durability chain for a crash-durable one.
  const durability = setDurabilityMode(options.durability === 'relaxed' ? 'relaxed' : 'strict');
  const steps = plan && Array.isArray(plan.steps) ? plan.steps : null;
  if (!steps || steps.length === 0) return { status: 'FAIL', reason: 'empty-plan', steps: [], durability };

  let ctx;
  try { ctx = createGitContext(repo); }
  catch (error) {
    return { status: 'UNKNOWN', reason: error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error', steps: [], durability };
  }

  const reported = [];
  // The lease token lives here and nowhere else: a plan can trigger an acquire, but the token it
  // produces is never written into the plan, the report, or the environment of later steps.
  let leaseToken = typeof env[WRITER_TOKEN_ENV] === 'string' && env[WRITER_TOKEN_ENV] ? env[WRITER_TOKEN_ENV] : null;
  let leaseId = null;
  // A lease this run acquired must not outlive it: a lease never expires and nobody reclaims it
  // automatically, so a chain that failed halfway would leave the repository locked for EVERY
  // writer until a human breaks it.
  let acquiredHere = false;
  const taskId = typeof plan.taskId === 'string' && plan.taskId ? plan.taskId : null;
  let actualTaskId = null;
  // The task of a chain that names none at the top level: pinned by the first step that
  // establishes one (a create's generated id, or the first task-targeting step's explicit id).
  let adoptedTaskId = null;

  try {

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      reported.push({ op: null, status: 'FAIL', reason: 'invalid-step' });
      return { status: 'FAIL', reason: 'invalid-step', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
    const op = step.op;
    const table = ENVELOPE_OPS[op] ?? LEASE_OPS[op];
    if (!table) {
      reported.push({ op: op ?? null, status: 'FAIL', reason: 'unknown-op' });
      return { status: 'FAIL', reason: 'unknown-op', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
    const flags = step.flags === undefined ? {} : step.flags;
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
      reported.push({ op, status: 'FAIL', reason: 'invalid-flags' });
      return { status: 'FAIL', reason: 'invalid-flags', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
    const built = buildParams(op, table.flags, flags);
    if (built.error) {
      reported.push({ op, status: 'FAIL', reason: built.error.startsWith('unknown') ? 'unknown-flag' : built.error.startsWith('forbidden') ? 'forbidden-flag' : 'invalid-flag-value' });
      return { status: 'FAIL', reason: 'invalid-step-flags', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
    const params = built.params;
    // One chain, one task — the chain's task is pinned by the plan's `taskId`, or by the first
    // thing that establishes one: the task a create step made, or the first task-targeting step.
    // A step that names a different task would put the evidence somewhere else than the report says.
    const declared = typeof params.taskId === 'string' && params.taskId ? params.taskId : null;
    const stepTaskId = declared ?? taskId ?? actualTaskId ?? adoptedTaskId;
    const effective = taskId ?? actualTaskId ?? adoptedTaskId ?? declared;
    if (stepTaskId && effective && stepTaskId !== effective) {
      reported.push({ op, status: 'FAIL', reason: 'task-id-mismatch' });
      return { status: 'FAIL', reason: 'task-id-mismatch', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
    if (declared && !taskId && !actualTaskId && op !== 'envelope-create') adoptedTaskId = declared;

    // The writer lease is the AUTHORIZATION gate of a writer-protected step: it is checked
    // BEFORE the runner reads any envelope state, so a step without a live lease is refused for
    // the authorization reason, never for a reason that leaks the state of a task it may not touch.
    if (table.writer) {
      if (!leaseToken) {
        reported.push({ op, status: 'FAIL', reason: 'writer-token-required' });
        return { status: 'FAIL', reason: 'writer-token-required', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      const live = verifyWriter(repo, leaseToken, ctx);
      if (live.status === 'UNKNOWN') {
        reported.push({ op, status: 'UNKNOWN', reason: live.reason });
        return { status: 'UNKNOWN', reason: live.reason, steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      if (live.status !== 'PASS') {
        reported.push({ op, status: 'FAIL', reason: 'writer-lease-not-held' });
        return { status: 'FAIL', reason: 'writer-lease-not-held', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      params.leaseId = live.id;
      params.writerToken = leaseToken;
    }

    // A live revision is resolved from the envelope that exists right now; the operation itself
    // still compares it under the task lock, so a concurrent change is still refused.
    if (params.expectedRevision === 'current') {
      if (!RESOLVABLE_REVISION_OPS.has(op) || !stepTaskId) {
        reported.push({ op, status: 'FAIL', reason: 'revision-not-resolvable' });
        return { status: 'FAIL', reason: 'revision-not-resolvable', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      const read = readEnvelope(repo, stepTaskId, ctx);
      if (read.status !== 'PASS') {
        reported.push({ op, status: 'FAIL', reason: read.reason ?? 'task-not-found' });
        return { status: 'FAIL', reason: 'revision-not-resolvable', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      params.expectedRevision = read.view.expectedRevision;
    }

    let result;
    if (op === 'lease-acquire') {
      result = acquireWriter(repo, params.owner, {
        ctx,
        ...(params.packageId === undefined ? {} : { packageId: params.packageId }),
        ...(params.role === undefined ? {} : { role: params.role }),
        ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
      });
      if (result.status === 'PASS') { leaseToken = result.token; leaseId = result.id; acquiredHere = true; }
    } else if (op === 'lease-release') {
      if (!leaseToken) {
        reported.push({ op, status: 'FAIL', reason: 'writer-token-required' });
        return { status: 'FAIL', reason: 'writer-token-required', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      result = releaseWriter(repo, leaseToken, { ctx });
      if (result.status === 'PASS') { leaseToken = null; leaseId = null; acquiredHere = false; }
    } else {
      if (!stepTaskId && op !== 'envelope-create') {
        reported.push({ op, status: 'FAIL', reason: 'task-not-found' });
        return { status: 'FAIL', reason: 'task-not-found', steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
      }
      result = runEnvelopeOp(op, repo, stepTaskId, params, ctx);
      if (op === 'envelope-create' && result.taskId) actualTaskId = result.taskId;
    }

    // The report carries the same evidence projection the CLI prints for the verdict: a bare
    // PASS would hide exactly the fields a consumer needs to judge it — consumption, binding,
    // identity trust, the explicit no-integration-rights statement. The writer token is never
    // among the projected fields.
    const entry = { op, status: result.status };
    for (const field of ['reason', 'taskId', 'state', 'attempt', 'problems', 'notes', 'unresolved',
      'evidenceState', 'evidenceBinding', 'evidenceConsumption', 'identityTrust', 'acceptance',
      'binding', 'integration', 'candidateTreeSha', 'evidenceCount', 'note', 'staleRefs', 'activeOps']) {
      if (result[field] !== undefined) entry[field] = result[field];
    }
    if (result.replayed === true) entry.replayed = true;
    reported.push(entry);
    if (result.status !== 'PASS') {
      return { status: result.status, reason: result.reason, steps: reported, stoppedAt: index, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
    }
  }
  return { status: 'PASS', steps: reported, taskId: actualTaskId ?? taskId ?? adoptedTaskId, durability };
  } finally {
    // The chain owns the lease it took: a failed chain must not leave the repository locked for
    // every other writer (a lease never expires and nobody reclaims it automatically).
    if (acquiredHere && leaseToken) {
      const released = releaseWriter(repo, leaseToken, { ctx });
      state.leaseRelease = released.status === 'PASS' ? 'released' : 'release-failed';
      // An UNRESOLVED release (the member could not be removed) may leave the repository locked
      // for every writer: that outcome must never read as complete success. A release that
      // failed because the lease is no longer ours (broken, or busy-but-released) is reported
      // through `leaseRelease` without changing the step verdicts.
      if (released.status === 'UNKNOWN' && released.leaseRevoked !== true) state.releaseUnresolved = true;
    }
  }
}

function runEnvelopeOp(op, repo, taskId, params, ctx) {
  switch (op) {
    case 'envelope-create': {
      const createParams = { ...params };
      const taskPackage = packageBlock(createParams);
      delete createParams.packageId; delete createParams.packageRoles; delete createParams.packageIssuer;
      delete createParams.packageWorkspace; delete createParams.packageExpiresAt;
      return createTask(repo, { ...createParams, taskId, package: taskPackage }, ctx);
    }
    case 'envelope-claim': return claimTask(repo, taskId, params, ctx);
    case 'envelope-complete': {
      // The CLI defaults an absent --result-status to "completed"; the batch keeps that default.
      const completeParams = { resultStatus: 'completed', ...params };
      return completeTask(repo, taskId, completeParams, ctx);
    }
    case 'envelope-handoff': return handoffTask(repo, taskId, params, ctx);
    case 'envelope-transfer': return recordTransfer(repo, taskId, params, ctx);
    case 'envelope-redispatch': return redispatchTask(repo, taskId, params, ctx);
    case 'envelope-record-verified': return recordVerification(repo, taskId, params, ctx);
    case 'envelope-record-review': {
      const review = { ...params };
      review.reviewer = { sessionId: review.reviewerSessionId, model: review.reviewerModel, hostId: review.reviewerHost };
      review.executor = { sessionId: review.executorSessionId, model: review.executorModel, hostId: review.executorHost };
      delete review.reviewerSessionId; delete review.reviewerModel; delete review.reviewerHost;
      delete review.executorSessionId; delete review.executorModel; delete review.executorHost;
      return recordReview(repo, taskId, review, ctx);
    }
    case 'envelope-suspend': return suspendTask(repo, taskId, params, ctx);
    case 'envelope-resume': return resumeTask(repo, taskId, params, ctx);
    case 'envelope-escalate': return escalateTask(repo, taskId, params, ctx);
    case 'envelope-verify': return verifyTask(repo, taskId, { ...params, ctx });
    case 'envelope-show': return showEnvelope(repo, taskId, ctx);
    default: return fail('unknown-op');
  }
}
