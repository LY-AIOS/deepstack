/**
 * Small process-runtime helpers that more than one governance module needs. They live in ONE
 * place so that a semantic change (a stricter liveness predicate, a different durability
 * behavior) cannot be applied to one module and silently not to the other.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Best-effort durability for a directory entry itself; not every platform allows directory
 * fsync (Windows: FlushFileBuffers rejects directory handles — there a publish stays atomic but
 * is not power-loss durable). */
export function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort only */ }
}

/** Liveness of a process id: EPERM means "alive but hidden", only ESRCH means gone, and anything
 * unanswerable counts as ALIVE so a recovery path can never clear a maybe-running holder. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    return null;
  }
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Synchronous sleep that does not spin a core (used by lock waits, which must not yield the
 * event loop because the whole toolkit is synchronous). */
export function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

/** The one exit-code convention every CLI shares: 0 PASS, 1 FAIL, 3 UNKNOWN. A usage error is
 * not a verdict — those exit 2 at the call site and never go through this mapping. */
export function statusExitCode(status) {
  return status === 'PASS' ? 0 : status === 'UNKNOWN' ? 3 : 1;
}

/** The one JSON accessor for repository documents and checked-in fixtures. It throws like the
 * copies it replaced — a caller that needs a verdict keeps its own catch. */
export function readJsonFrom(root, relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}
