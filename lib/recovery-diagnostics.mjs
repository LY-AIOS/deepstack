/**
 * Read-only 3-state recovery diagnostics (G2, Comet-inspired).
 * Separates:
 *   1. stateReadable: boolean (config, lease, envelope readability)
 *   2. executionReconciled: 'RECONCILED' | 'ACTIVE' | 'UNKNOWN' (writer ops / live holder / task lock)
 *   3. storageSettled: boolean (no dangling .tx.lock, temp files, or unresolved staged drift)
 * Never mutates state, never deletes locks, never promotes UNKNOWN to PASS/FAIL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveCommonDeepstackDir } from './git-env.mjs';
import { inspectWriter } from './writer-lease.mjs';
import { inspectTaskLock, showEnvelope } from './task-envelope.mjs';

export function diagnoseRecoveryState(repo, { taskId = null } = {}) {
  const dsDir = resolveCommonDeepstackDir(repo);
  const problemCodes = [];
  const next = [];

  if (!dsDir) {
    return {
      schema: 1,
      repo,
      stateReadable: false,
      executionReconciled: 'UNKNOWN',
      storageSettled: false,
      problemCodes: ['git-context-unavailable'],
      next: [
        {
          action: 'inspect-git',
          command: `git -C "${repo}" status -sb`,
          reason: 'Repository Git context is unavailable or unreadable; do not run side-effectful operations.',
        },
      ],
      lease: null,
      envelope: null,
    };
  }

  let stateReadable = true;
  let executionReconciled = 'RECONCILED';
  let storageSettled = true;

  let lease = null;
  try {
    lease = inspectWriter(repo);
  } catch {
    stateReadable = false;
    executionReconciled = 'UNKNOWN';
    storageSettled = false;
    problemCodes.push('lease-inspect-failed');
  }

  if (lease) {
    if (lease.status === 'UNKNOWN' || lease.opInProgress) {
      executionReconciled = 'UNKNOWN';
      storageSettled = false;
      problemCodes.push(lease.reason || 'writer-op-or-lease-unknown');
      next.push({
        action: 'inspect-writer-lease',
        command: `node scripts/writer-lease.mjs status "${repo}"`,
        reason: 'Writer lease or .op state is unknown; verify old process exited before recovering.',
      });
    } else if (lease.held) {
      executionReconciled = 'ACTIVE';
      const activeLeaseId = lease.id || lease.leaseId;
      if (activeLeaseId) {
        next.push({
          action: 'verify-or-break-after-confirm',
          command: `node scripts/writer-lease.mjs break "${repo}" --expect-id ${activeLeaseId} --reason "confirmed old writer stopped"`,
          reason: 'Lease is held. Only break after confirming the holder process has terminated.',
        });
      }
    }
  }

  // Check dangling temp files in deepstack common dir
  if (dsDir) {
    const activeDir = path.join(dsDir, 'writer.active');
    if (fs.existsSync(activeDir)) {
      try {
        const ops = fs.readdirSync(activeDir).filter((f) => f.endsWith('.op'));
        if (ops.length > 0) {
          executionReconciled = 'UNKNOWN';
          storageSettled = false;
          problemCodes.push('writer-active-op-present');
        }
      } catch {
        stateReadable = false;
        executionReconciled = 'UNKNOWN';
        problemCodes.push('writer-active-unreadable');
      }
    }
  }

  let envelope = null;
  if (taskId) {
    try {
      const lockInfo = inspectTaskLock(repo, taskId);
      const shown = showEnvelope(repo, taskId);
      // showEnvelope reports readability through its status field; it has no separate ok flag.
      const readable = shown?.status === 'PASS';
      envelope = { lock: lockInfo, view: shown?.view ?? null, ok: readable };
      if (!readable) {
        stateReadable = false;
        problemCodes.push(shown?.reason || 'envelope-unreadable');
      }
      if (lockInfo?.locked) {
        executionReconciled = 'UNKNOWN';
        storageSettled = false;
        problemCodes.push('task-tx-lock-present');
        next.push({
          action: 'recover-task-lock-after-confirm',
          command: `node scripts/task-envelope.mjs recover-lock "${repo}" --task-id ${taskId} --reason "confirmed process stopped"`,
          reason: 'Task .tx.lock exists; confirm no process is writing before recovering.',
        });
      }
    } catch {
      stateReadable = false;
      executionReconciled = 'UNKNOWN';
      storageSettled = false;
      problemCodes.push('envelope-inspect-exception');
    }
  }

  return {
    schema: 1,
    repo,
    taskId,
    stateReadable,
    executionReconciled,
    storageSettled,
    problemCodes: [...new Set(problemCodes)],
    next,
    lease,
    envelope,
  };
}
