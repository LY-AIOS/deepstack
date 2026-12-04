/**
 * Flag schemas and one parser for every CLI surface that speaks the envelope protocol.
 *
 * Two consumers, one vocabulary:
 * - the `task-envelope` CLI parses `--flag value` pairs from argv;
 * - the batch runner parses the same flag names out of a JSON plan.
 *
 * The parser is pure: it returns a verdict instead of exiting, so a caller decides how to
 * report a malformed input. Unknown, repeated or valueless flags are refused — a flag that is
 * not in the schema is never silently dropped, because a dropped flag can turn a refusal into
 * an approval.
 */

/** Parse `--flag value` pairs against a schema.
 * schema entry: { repeatable?: boolean, switch?: boolean }
 * Returns { ok: true, values: Map<string, string[]> } or { ok: false, error: string }. */
export function parseFlagArgs(list, schema) {
  const values = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index];
    if (!raw.startsWith('--')) return { ok: false, error: `unexpected argument: ${raw}` };
    const name = raw.slice(2);
    const entry = schema[name];
    if (!entry) return { ok: false, error: `unknown flag: ${raw}` };
    if (entry.switch) {
      if (values.has(name)) return { ok: false, error: `${raw} given more than once` };
      values.set(name, ['true']);
      continue;
    }
    const value = list[index + 1];
    if (value === undefined || value.startsWith('--')) return { ok: false, error: `${raw} requires a value` };
    if (values.has(name) && !entry.repeatable) return { ok: false, error: `${raw} given more than once` };
    values.set(name, [...(values.get(name) ?? []), value]);
    index += 1;
  }
  return { ok: true, values };
}

/** Build the accessor triple used by the CLI call sites. */
export function flagAccessors(values) {
  return {
    has: (name) => values.has(name),
    one: (name) => (values.has(name) ? values.get(name)[0] : undefined),
    many: (name) => (values.get(name) ?? []),
  };
}

const str = (param) => ({ param });
const num = (param) => ({ param, type: 'number' });
const bool = (param) => ({ param, type: 'boolean', switch: true });
const list = (param) => ({ param, type: 'string[]', repeatable: true });

/**
 * The envelope operation table. `writer: true` marks the operations that act only while a live
 * writer lease is held — the batch runner injects the live lease identity for them and never
 * accepts one from a plan.
 */
export const ENVELOPE_OPS = {
  'envelope-create': {
    writer: false,
    flags: {
      'task-id': str('taskId'),
      'authority-kind': str('authorityKind'),
      'authority-ref': str('authorityRef'),
      'authority-revision': str('authorityRevision'),
      'expected-revision': str('expectedRevision'),
      'baseline-head': str('baselineHeadSha'),
      'authorization-ref': str('authorizationRef'),
      'authorization-expiry': str('authorizationExpiresAt'),
      'scope-ref': str('scopeRef'),
      'dispatched-by': str('dispatchedBy'),
      'rework-cap': num('reworkCap'),
      'package-id': str('packageId'),
      'package-roles': str('packageRoles'),
      'package-issuer': str('packageIssuer'),
      'package-workspace': str('packageWorkspace'),
      'package-expiry': str('packageExpiresAt'),
    },
  },
  'envelope-claim': {
    writer: true,
    flags: { 'attempt': num('attempt'), 'expected-revision': str('expectedRevision'), owner: str('owner') },
  },
  'envelope-complete': {
    writer: true,
    flags: {
      attempt: num('attempt'), 'expected-revision': str('expectedRevision'),
      'candidate-head': str('candidateHeadSha'), 'candidate-tree': str('candidateTreeSha'),
      'evidence-ref': list('evidenceRefs'), 'result-status': str('resultStatus'),
      'next-step': str('nextStep'), 'stop-reason': str('stopReason'),
    },
  },
  'envelope-handoff': {
    writer: true,
    flags: {
      attempt: num('attempt'), 'stop-reason': str('stopReason'), 'workspace-clean': bool('workspaceClean'),
      'external-effects-ref': str('externalEffectsRef'), 'lease-released': bool('leaseReleased'),
    },
  },
  'envelope-transfer': {
    writer: true,
    flags: {
      attempt: num('attempt'), 'to-package-id': str('toPackageId'), 'to-workspace': str('toWorkspace'),
      'candidate-head': str('candidateHeadSha'), 'candidate-tree': str('candidateTreeSha'),
      'evidence-ref': list('evidenceRefs'), 'transfer-ref': str('transferRef'), 'transferred-by': str('transferredBy'),
    },
  },
  'envelope-redispatch': {
    writer: false,
    flags: {
      'expected-revision': str('expectedRevision'), 'baseline-head': str('baselineHeadSha'),
      'dispatched-by': str('dispatchedBy'), 'failure-root-cause': str('failureRootCause'),
      'authorization-ref': str('authorizationRef'), 'authorization-expiry': str('authorizationExpiresAt'),
      'scope-ref': str('scopeRef'), 'authority-revision': str('authorityRevision'),
    },
  },
  'envelope-record-verified': {
    writer: false,
    flags: { attempt: num('attempt'), 'evidence-ref': list('evidenceRefs'), 'verified-by': str('verifiedBy') },
  },
  'envelope-record-review': {
    writer: false,
    flags: {
      attempt: num('attempt'), 'review-ref': str('reviewRef'), independence: str('independence'),
      adjudication: str('adjudication'), 'recorded-by': str('recordedBy'),
      'reviewer-session-id': str('reviewerSessionId'), 'reviewer-model': str('reviewerModel'),
      'reviewer-host': str('reviewerHost'), 'executor-session-id': str('executorSessionId'),
      'executor-model': str('executorModel'), 'executor-host': str('executorHost'),
    },
  },
  'envelope-suspend': {
    writer: true,
    flags: { attempt: num('attempt'), 'wait-on': str('waitOn'), 'wait-ref': str('waitRef') },
  },
  'envelope-resume': {
    writer: true,
    flags: { attempt: num('attempt') },
  },
  'envelope-escalate': {
    writer: false,
    flags: { reason: str('reason'), 'escalated-by': str('escalatedBy') },
  },
  'envelope-verify': {
    writer: false,
    flags: { 'expected-tree': str('expectedTreeSha'), 'verify-git-objects': bool('verifyGitObjects') },
  },
  'envelope-show': { writer: false, flags: {} },
};

/** Lease operations the chain can drive. The lease token never travels in a plan: it is read
 * from the environment, exactly like the CLI does. */
export const LEASE_OPS = {
  'lease-acquire': {
    writer: false,
    flags: { owner: str('owner'), 'package-id': str('packageId'), role: str('role'), workspace: str('workspace') },
  },
  'lease-release': { writer: false, flags: {} },
};

/** Flags a plan may never carry: the secret token and the lease identity are injected by the
 * runner from the live lease, never taken from untrusted input. The names are stored NORMALIZED
 * (lower case, no dash/underscore) so a plan cannot smuggle the token through a spelling the
 * operation schema does not know. */
export const FORBIDDEN_PLAN_FLAGS = ['writertoken', 'leaseid'];
