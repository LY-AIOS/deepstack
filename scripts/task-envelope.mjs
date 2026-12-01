#!/usr/bin/env node
import { verifyWriter } from '../lib/writer-lease.mjs';
import { createTask, claimTask, completeTask, handoffTask, redispatchTask, verifyTask, showEnvelope } from '../lib/task-envelope.mjs';

const COMMANDS = new Set(['create', 'claim', 'complete', 'handoff', 'redispatch', 'show', 'verify']);
const [command, repo, ...rest] = process.argv.slice(2);

function usage() {
  console.error('Usage: node scripts/task-envelope.mjs <create|claim|complete|handoff|redispatch|show|verify> <repo> --task-id <id> [flags]');
  console.error('  create: --authority-kind current|issue|goal|external --authority-ref <ref> --authority-revision <id>');
  console.error('          --expected-revision <40-hex> --baseline-head <40-hex> --authorization-ref <ref> --dispatched-by <owner>');
  console.error('          [--authorization-expires-at <iso>] [--scope-ref <ref>]');
  console.error('Executor commands (claim/complete/handoff) prove the live writer lease via DEEPSTACK_WRITER_TOKEN:');
  console.error('  claim:  --attempt <n> --expected-revision <40-hex> --owner <owner>');
  console.error('  complete: --attempt <n> --expected-revision <40-hex> --candidate-head <40-hex> --candidate-tree <40-hex>');
  console.error('          --evidence-ref <kind:id@40-hex-tree>... [--result-status completed|stopped] [--next-step <text>] [--stop-reason <text>]');
  console.error('  handoff: --attempt <n> --stop-reason <text> --workspace-clean true|false --lease-released true|false [--external-effects-ref <ref>]');
  console.error('  redispatch: --expected-revision <40-hex> --baseline-head <40-hex> --dispatched-by <owner> [--authorization-ref <ref>] [--authorization-expires-at <iso>] [--scope-ref <ref>] [--authority-revision <id>]');
  console.error('  show:   (view only)   verify: [--expected-tree <40-hex>]');
  console.error('Exit codes: 0 PASS, 1 FAIL, 3 UNKNOWN.');
  process.exit(2);
}
if (!repo || !COMMANDS.has(command)) usage();

// Flags take exactly one value unless declared repeatable; unknown, repeated, or valueless flags are errors.
function parseArgs(list, allowed, repeatable = new Set()) {
  const values = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index];
    if (!raw.startsWith('--')) { console.error(`ERROR unexpected argument: ${raw}`); process.exit(2); }
    const name = raw.slice(2);
    if (!allowed.has(name)) { console.error(`ERROR unknown flag: ${raw}`); process.exit(2); }
    const value = list[index + 1];
    if (value === undefined || value.startsWith('--')) { console.error(`ERROR ${raw} requires a value`); process.exit(2); }
    if (values.has(name) && !repeatable.has(name)) { console.error(`ERROR ${raw} given more than once`); process.exit(2); }
    values.set(name, [...(values.get(name) || []), value]);
    index += 1;
  }
  return {
    has: (name) => values.has(name),
    one: (name) => (values.has(name) ? values.get(name)[0] : undefined),
    many: (name) => (values.has(name) ? values.get(name) : []),
  };
}

const truthyFlag = (value, name) => {
  if (value !== 'true' && value !== 'false') { console.error(`ERROR --${name} must be true|false`); process.exit(2); }
  return value === 'true';
};

function emit(result) {
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = result.status === 'UNKNOWN' ? 3 : 1;
}

/** Executor commands act only while their claim lease is still live; the lease id binds the action
 * to the attempt's claim, so a revoked writer cannot finish (or hand off) an attempt it lost. */
function liveLease(repo) {
  const lease = verifyWriter(repo, process.env.DEEPSTACK_WRITER_TOKEN);
  if (lease.status !== 'PASS') {
    emit({ status: 'FAIL', reason: 'writer-lease-not-held', lease });
    process.exit(1);
  }
  return lease.id;
}

try {
  if (command === 'create') {
    const flags = parseArgs(rest, new Set(['task-id', 'authority-kind', 'authority-ref', 'authority-revision',
      'expected-revision', 'baseline-head', 'authorization-ref', 'authorization-expires-at', 'scope-ref', 'dispatched-by']));
    emit(createTask(repo, {
      taskId: flags.one('task-id'),
      authorityKind: flags.one('authority-kind'),
      authorityRef: flags.one('authority-ref'),
      authorityRevision: flags.one('authority-revision'),
      expectedRevision: flags.one('expected-revision'),
      baselineHeadSha: flags.one('baseline-head'),
      authorizationRef: flags.one('authorization-ref'),
      authorizationExpiresAt: flags.one('authorization-expires-at'),
      scopeRef: flags.one('scope-ref'),
      dispatchedBy: flags.one('dispatched-by'),
    }));
  } else if (command === 'claim') {
    const flags = parseArgs(rest, new Set(['task-id', 'attempt', 'expected-revision', 'owner']));
    const leaseId = liveLease(repo);
    emit(claimTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      expectedRevision: flags.one('expected-revision'),
      owner: flags.one('owner'),
      leaseId,
    }));
  } else if (command === 'complete') {
    const flags = parseArgs(rest, new Set(['task-id', 'attempt', 'expected-revision', 'candidate-head', 'candidate-tree',
      'evidence-ref', 'result-status', 'next-step', 'stop-reason']), new Set(['evidence-ref']));
    const leaseId = liveLease(repo);
    emit(completeTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      expectedRevision: flags.one('expected-revision'),
      candidateHeadSha: flags.one('candidate-head'),
      candidateTreeSha: flags.one('candidate-tree'),
      evidenceRefs: flags.many('evidence-ref'),
      resultStatus: flags.one('result-status') ?? 'completed',
      nextStep: flags.one('next-step'),
      stopReason: flags.one('stop-reason'),
      leaseId,
    }));
  } else if (command === 'handoff') {
    const flags = parseArgs(rest, new Set(['task-id', 'attempt', 'stop-reason', 'workspace-clean', 'external-effects-ref', 'lease-released']));
    const leaseId = liveLease(repo);
    emit(handoffTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      stopReason: flags.one('stop-reason'),
      workspaceClean: truthyFlag(flags.one('workspace-clean'), 'workspace-clean'),
      externalEffectsRef: flags.one('external-effects-ref'),
      leaseReleased: truthyFlag(flags.one('lease-released'), 'lease-released'),
      leaseId,
    }));
  } else if (command === 'redispatch') {
    const flags = parseArgs(rest, new Set(['task-id', 'expected-revision', 'baseline-head', 'dispatched-by',
      'authorization-ref', 'authorization-expires-at', 'scope-ref', 'authority-revision']));
    emit(redispatchTask(repo, flags.one('task-id'), {
      expectedRevision: flags.one('expected-revision'),
      baselineHeadSha: flags.one('baseline-head'),
      dispatchedBy: flags.one('dispatched-by'),
      authorizationRef: flags.one('authorization-ref'),
      authorizationExpiresAt: flags.one('authorization-expires-at'),
      scopeRef: flags.one('scope-ref'),
      authorityRevision: flags.one('authority-revision'),
    }));
  } else if (command === 'verify') {
    const flags = parseArgs(rest, new Set(['task-id', 'expected-tree']));
    emit(verifyTask(repo, flags.one('task-id'), { expectedTreeSha: flags.one('expected-tree') }));
  } else {
    const flags = parseArgs(rest, new Set(['task-id']));
    emit(showEnvelope(repo, flags.one('task-id')));
  }
} catch (error) {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 1;
}
