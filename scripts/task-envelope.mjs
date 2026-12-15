#!/usr/bin/env node
import { verifyWriter } from '../lib/writer-lease.mjs';
import { cliFlagSchema, parseFlagArgs, flagAccessors } from '../lib/flag-schema.mjs';
import { statusExitCode } from '../lib/runtime.mjs';
import { createTask, claimTask, completeTask, handoffTask, redispatchTask, verifyTask, showEnvelope,
  recordVerification, recordReview, suspendTask, resumeTask, escalateTask, recordTransfer, recoverTaskLock, inspectTaskLock } from '../lib/task-envelope.mjs';

const COMMANDS = new Set(['create', 'claim', 'complete', 'handoff', 'redispatch', 'record-verified',
  'record-review', 'suspend', 'resume', 'escalate', 'transfer', 'recover-lock', 'inspect-lock', 'show', 'verify']);
const [command, repo, ...rest] = process.argv.slice(2);

function usage() {
  console.error('用法：node scripts/task-envelope.mjs <command> <repo> --task-id <id> [flags]');
  console.error('说明：任务信封是唯一任务权威；以下命令与参数名保持不变，输出字段/枚举保持协议原文。');
  console.error('  create: --authority-kind current|issue|goal|external --authority-ref <ref> --authority-revision <id>');
  console.error('          --expected-revision <40-hex> --baseline-head <40-hex> --authorization-ref <ref> --dispatched-by <owner>');
  console.error('          [--authorization-expires-at <iso>] [--scope-ref <ref>] [--rework-cap <1-10>]');
  console.error('          [--package-id <id> --package-roles <role,role> --package-issuer <owner> [--package-workspace <ws>] [--package-expires-at <iso>]]');
  console.error('Executor commands (claim/complete/handoff/transfer/suspend/resume) prove the live writer lease via DEEPSTACK_WRITER_TOKEN:');
  console.error('  claim:  --attempt <n> --expected-revision <40-hex> --owner <owner>');
  console.error('  complete: --attempt <n> --expected-revision <40-hex> --candidate-head <40-hex> --candidate-tree <40-hex>');
  console.error('          --evidence-ref <kind:id@40-hex-tree>... [--result-status completed|stopped] [--next-step <text>] [--stop-reason <text>]');
  console.error('  handoff: --attempt <n> --stop-reason <text> --workspace-clean true|false --lease-released true|false [--external-effects-ref <ref>]');
  console.error('  transfer: --attempt <n> --to-package-id <id> [--to-workspace <ws>] --candidate-head <40-hex> --candidate-tree <40-hex>');
  console.error('          --evidence-ref <kind:id@40-hex-tree>... --transfer-ref <ref> --transferred-by <owner>');
  console.error('  suspend: --attempt <n> --wait-on ci|approval|human --wait-ref <ref>');
  console.error('  resume:  --attempt <n>');
  console.error('Verifier/reviewer commands (no writer lease: distinct roles):');
  console.error('  record-verified: --attempt <n> --evidence-ref <kind:id@40-hex-tree>... --verified-by <owner>');
  console.error('  record-review: --attempt <n> --review-ref <kind:id@40-hex-tree> --independence separate-session|same-session|unknown');
  console.error('          --adjudication no-blockers|rework-required --recorded-by <owner>');
  console.error('          [--reviewer-session-id <id> --reviewer-model <id> --reviewer-host <id>]');
  console.error('          [--executor-session-id <id> --executor-model <id>]');
  console.error('Coordination:');
  console.error('  redispatch: --expected-revision <40-hex> --baseline-head <40-hex> --dispatched-by <owner>');
  console.error('          [--failure-root-cause <text>] [--authorization-ref <ref>] [--authorization-expires-at <iso>] [--scope-ref <ref>] [--authority-revision <id>]');
  console.error('  escalate: --reason <text> --escalated-by <owner>');
  console.error('  inspect-lock: (view the abandoned .tx.lock identity members)');
  console.error('  recover-lock: --force --reason <text> --expect-owner <member> (member id shown by inspect-lock; only the named member is removed)');
  console.error('  show:   (view only)   verify: [--expected-tree <40-hex>]');
  console.error('The envelope never carries formal integration rights (push/merge): no field may claim them.');
  console.error('Exit codes: 0 PASS, 1 FAIL, 3 UNKNOWN.');
  process.exit(2);
}
if (!repo || !COMMANDS.has(command)) usage();

// Flags are validated against the SHARED schema (lib/flag-schema.mjs): the CLI and the batch
// runner accept exactly the same flag names, and a flag nobody declared is refused instead of
// being dropped.
function flagsFor(command) {
  const parsed = parseFlagArgs(rest, cliFlagSchema(command));
  if (!parsed.ok) {
    console.error(`ERROR ${parsed.error}`);
    process.exit(2);
  }
  return flagAccessors(parsed.values);
}

const truthyFlag = (value, name) => {
  if (value !== 'true' && value !== 'false') { console.error(`ERROR --${name} must be true|false`); process.exit(2); }
  return value === 'true';
};

function emit(result) {
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
}

/** Executor commands act only while their claim lease is still live; the lease id binds the action
 * to the attempt's claim, so a revoked writer cannot finish (or hand off) an attempt it lost. */
function liveLease(repo) {
  const writerToken = process.env.DEEPSTACK_WRITER_TOKEN;
  const lease = verifyWriter(repo, writerToken);
  if (lease.status !== 'PASS') {
    emit({ status: 'FAIL', reason: 'writer-lease-not-held', lease });
    process.exit(1);
  }
  return { leaseId: lease.id, writerToken };
}

try {
  if (command === 'create') {
    const flags = flagsFor('create');
    // The execution-package block is optional: without it the task is bound to no package and a
    // packaged executor may not act on it.
    const packageId = flags.one('package-id');
    const roles = flags.one('package-roles');
    const issuer = flags.one('package-issuer');
    const taskPackage = packageId === undefined && roles === undefined && issuer === undefined
      && flags.one('package-workspace') === undefined && flags.one('package-expires-at') === undefined
      ? null
      : {
        packageId,
        roles: roles === undefined ? [] : roles.split(',').map((role) => role.trim()).filter(Boolean),
        issuer,
        workspace: flags.one('package-workspace') ?? null,
        expiresAt: flags.one('package-expires-at') ?? null,
      };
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
      reworkCap: flags.one('rework-cap') === undefined ? undefined : Number(flags.one('rework-cap')),
      package: taskPackage,
    }));
  } else if (command === 'claim') {
    const flags = flagsFor('claim');
    const auth = liveLease(repo);
    emit(claimTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      expectedRevision: flags.one('expected-revision'),
      owner: flags.one('owner'),
      ...auth,
    }));
  } else if (command === 'complete') {
    const flags = flagsFor('complete');
    const auth = liveLease(repo);
    emit(completeTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      expectedRevision: flags.one('expected-revision'),
      candidateHeadSha: flags.one('candidate-head'),
      candidateTreeSha: flags.one('candidate-tree'),
      evidenceRefs: flags.many('evidence-ref'),
      resultStatus: flags.one('result-status') ?? 'completed',
      nextStep: flags.one('next-step'),
      stopReason: flags.one('stop-reason'),
      ...auth,
    }));
  } else if (command === 'handoff') {
    const flags = flagsFor('handoff');
    const auth = liveLease(repo);
    emit(handoffTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      stopReason: flags.one('stop-reason'),
      workspaceClean: truthyFlag(flags.one('workspace-clean'), 'workspace-clean'),
      externalEffectsRef: flags.one('external-effects-ref'),
      leaseReleased: truthyFlag(flags.one('lease-released'), 'lease-released'),
      ...auth,
    }));
  } else if (command === 'transfer') {
    const flags = flagsFor('transfer');
    const auth = liveLease(repo);
    emit(recordTransfer(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      toPackageId: flags.one('to-package-id'),
      toWorkspace: flags.one('to-workspace') ?? null,
      candidateHeadSha: flags.one('candidate-head'),
      candidateTreeSha: flags.one('candidate-tree'),
      evidenceRefs: flags.many('evidence-ref'),
      transferRef: flags.one('transfer-ref'),
      transferredBy: flags.one('transferred-by'),
      ...auth,
    }));
  } else if (command === 'redispatch') {
    const flags = flagsFor('redispatch');
    emit(redispatchTask(repo, flags.one('task-id'), {
      expectedRevision: flags.one('expected-revision'),
      baselineHeadSha: flags.one('baseline-head'),
      dispatchedBy: flags.one('dispatched-by'),
      failureRootCause: flags.one('failure-root-cause'),
      authorizationRef: flags.one('authorization-ref'),
      authorizationExpiresAt: flags.one('authorization-expires-at'),
      scopeRef: flags.one('scope-ref'),
      authorityRevision: flags.one('authority-revision'),
    }));
  } else if (command === 'record-verified') {
    const flags = flagsFor('record-verified');
    emit(recordVerification(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      evidenceRefs: flags.many('evidence-ref'),
      verifiedBy: flags.one('verified-by'),
    }));
  } else if (command === 'record-review') {
    const flags = flagsFor('record-review');
    emit(recordReview(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      reviewRef: flags.one('review-ref'),
      independence: flags.one('independence'),
      adjudication: flags.one('adjudication'),
      recordedBy: flags.one('recorded-by'),
      reviewer: { sessionId: flags.one('reviewer-session-id'), model: flags.one('reviewer-model'), hostId: flags.one('reviewer-host') },
      executor: { sessionId: flags.one('executor-session-id'), model: flags.one('executor-model'), hostId: flags.one('executor-host') },
    }));
  } else if (command === 'suspend') {
    const flags = flagsFor('suspend');
    const auth = liveLease(repo);
    emit(suspendTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      waitOn: flags.one('wait-on'),
      waitRef: flags.one('wait-ref'),
      ...auth,
    }));
  } else if (command === 'resume') {
    const flags = flagsFor('resume');
    const auth = liveLease(repo);
    emit(resumeTask(repo, flags.one('task-id'), {
      attempt: Number(flags.one('attempt')),
      ...auth,
    }));
  } else if (command === 'escalate') {
    const flags = flagsFor('escalate');
    emit(escalateTask(repo, flags.one('task-id'), {
      reason: flags.one('reason'),
      escalatedBy: flags.one('escalated-by'),
    }));
  } else if (command === 'recover-lock') {
    const flags = flagsFor('recover-lock');
    emit(recoverTaskLock(repo, flags.one('task-id'), {
      force: flags.has('force'),
      reason: flags.one('reason') ?? '',
      expectOwner: flags.one('expect-owner') ?? '',
    }));
  } else if (command === 'inspect-lock') {
    const flags = flagsFor('inspect-lock');
    emit(inspectTaskLock(repo, flags.one('task-id')));
  } else if (command === 'verify') {
    const flags = flagsFor('verify');
    emit(verifyTask(repo, flags.one('task-id'), {
      expectedTreeSha: flags.one('expected-tree'),
      verifyGitObjects: flags.has('verify-git-objects'),
    }));
  } else {
    const flags = flagsFor('show');
    emit(showEnvelope(repo, flags.one('task-id')));
  }
} catch (error) {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 1;
}
