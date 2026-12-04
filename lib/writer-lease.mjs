/** Cooperative local Git-common-dir writer lease. Does not fence remote machines.
 *
 * Layout: <git-common-dir>/deepstack/writer.lock/<leaseId>.json
 * `mkdir` is the atomic claim and `rmdir` an atomic only-if-empty release, so a stale release can
 * only remove its own member name and can never delete a lease that replaced it.
 * The secret token is the only proof of ownership. It is handed to the acquirer exactly once and
 * persisted only as its SHA-256 digest (schema 3): a same-UID session that reads the shared
 * git-common-dir (worktrees share it) can never reconstruct it, so losing the token loses the
 * lease and the human path (break --force --reason --expect-id) is the only recovery. A plaintext
 * token member from v0.3.7 (schema 2) is foreign contamination: fail-closed, recoverable through
 * break, never honored as a credential.
 * pid/ppid describe the short-lived CLI that
 * created the lease, never the owning agent session: a dead or reused pid never transfers
 * ownership, and nothing here steals, expires, or reclaims a lease automatically.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveCommonDeepstackDir } from './git-env.mjs';

const SCOPE = 'local-git-common-dir';
const MEMBER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const PID_SEMANTICS = 'pid fields describe the short-lived CLI that created the lease, not the owning agent session; a dead or reused pid never transfers ownership';
const DEFAULT_OP_DRAIN_MS = 3_000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
// DS-PAR-1: an execution package binds a writer lease to one execution unit. The binding is a
// DECLARATION made by the caller (the protocol has no host attestation channel): it narrows what
// the holder may act on, it never proves who the holder is.
const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const PACKAGE_ROLE = /^[a-z][a-z0-9-]{0,31}$/;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const BINDING_KEYS = ['packageId', 'role', 'workspace'];

function commonDeepstackDir(repo, ctx) {
  if (ctx && typeof ctx.deepstackRoot === 'string') return ctx.deepstackRoot;
  return resolveCommonDeepstackDir(repo);
}
function leaseDir(repo, ctx) {
  return path.join(commonDeepstackDir(repo, ctx), 'writer.lock');
}
function activeOpsDir(repo, ctx) {
  return path.join(commonDeepstackDir(repo, ctx), 'writer.active');
}
function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}
function listActiveOps(activeDir) {
  try {
    return fs.readdirSync(activeDir).filter((name) => name.endsWith('.op'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
function waitForActiveOpsDrain(activeDir, timeoutMs = DEFAULT_OP_DRAIN_MS) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let delay = 5;
  while (true) {
    const remaining = listActiveOps(activeDir);
    if (remaining.length === 0) return { drained: true, activeOps: 0 };
    const left = deadline - Date.now();
    if (left <= 0) return { drained: false, activeOps: remaining.length };
    sleepSyncMs(Math.min(delay, left));
    delay = Math.min(25, delay + 5);
  }
}

/**
 * Cross-layer writer operation fence (Level 2): marks an in-flight writer-protected envelope
 * operation so concurrent releaseWriter/breakWriter waits for it to finish before releasing the
 * lease directory (or fails closed with writer-op-busy if the holder crashed). Never touches
 * writer.lock directly and never blocks unrelated tasks or release-vs-break races when idle.
 */
export function withWriterOp(repo, fn, ctx = null) {
  let activeDir;
  try { activeDir = activeOpsDir(repo, ctx); } catch (error) { return failure(error); }
  const marker = path.join(activeDir, `${process.pid}.${crypto.randomUUID()}.op`);
  try {
    fs.mkdirSync(activeDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(marker, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ppid: process.ppid, startedAt: new Date().toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { status: 'UNKNOWN', reason: 'lock-io-error' };
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(marker); } catch { /* already gone */ }
  }
}

/** Explicit human recovery for an abandoned writer.active marker left by a crashed process. */
export function recoverWriterOpLock(repo, { force = false, reason = '' } = {}) {
  if (force !== true || typeof reason !== 'string' || reason.trim().length < 3) {
    return { status: 'FAIL', reason: 'force-and-reason-required' };
  }
  let activeDir;
  try { activeDir = activeOpsDir(repo); } catch (error) { return failure(error); }
  const markers = listActiveOps(activeDir);
  if (markers.length === 0) return { status: 'PASS', cleared: 0, reason: reason.trim() };
  let cleared = 0;
  const liveOps = [];
  try {
    for (const name of markers) {
      // The marker name carries the pid of the CLI that owns the in-flight operation, and that
      // pid is a LIVE process pid (unlike the lease creator's). A marker whose pid is still
      // alive belongs to a running writer: clearing it would dismantle the Level-2 fence and let
      // a revoked writer finish its publish. Recovery therefore clears only markers whose pid is
      // provably dead; an unanswerable liveness check counts as alive (fail closed).
      const pid = Number.parseInt(name.split('.')[0], 10);
      if (isPidAlive(Number.isInteger(pid) && pid > 0 ? pid : Number.NaN) !== false) {
        liveOps.push(name);
        continue;
      }
      try { fs.unlinkSync(path.join(activeDir, name)); cleared += 1; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    try { fs.rmdirSync(activeDir); } catch { /* ignore if non-empty or gone */ }
  } catch {
    return { status: 'UNKNOWN', reason: 'recover-failed' };
  }
  if (liveOps.length) {
    return { status: 'FAIL', reason: 'writer-op-live', liveOps, cleared,
      note: 'markers whose owning pid is still alive were not cleared; recover only after confirming that process is gone' };
  }
  return { status: 'PASS', cleared, reason: reason.trim() };
}
/** Best-effort durability for the directory entry itself; not every platform allows directory
 * fsync (Windows: FlushFileBuffers rejects directory handles, so there the publish is atomic but
 * not power-loss durable). */
function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort only */ }
}

function sameToken(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected), b = Buffer.from(actual);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const TOKEN_HASH = /^[0-9a-f]{64}$/;
const tokenHashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** The optional execution-package binding of a lease. Absent means "unbound" (legacy single
 * executor); present means "this lease may only act for that package/role/workspace". A role or
 * workspace without a package id is malformed — a partial binding must never read as a weaker one. */
function normalizeBinding(options) {
  const source = options && typeof options === 'object' ? options : {};
  const packageId = source.packageId ?? null;
  const role = source.role ?? null;
  const workspace = source.workspace ?? null;
  if (packageId == null && role == null && workspace == null) return { value: {} };
  if (typeof packageId !== 'string' || !PACKAGE_ID.test(packageId)) return { error: 'invalid-package-id' };
  if (role != null && (typeof role !== 'string' || !PACKAGE_ROLE.test(role))) return { error: 'invalid-package-role' };
  if (workspace != null && (typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace))) return { error: 'invalid-package-workspace' };
  return { value: { packageId, role: role ?? null, workspace: workspace ?? null } };
}

/** Read the binding off a stored member. A malformed stored binding is foreign content, not a
 * value to coerce: it makes the member invalid, so the lease layer fails closed (CORRUPT). */
function bindingOf(body) {
  const present = BINDING_KEYS.filter((key) => body[key] !== undefined && body[key] !== null);
  if (!present.length) return { packageId: null, role: null, workspace: null };
  const normalized = normalizeBinding({ packageId: body.packageId ?? null, role: body.role ?? null, workspace: body.workspace ?? null });
  if (normalized.error || !present.includes('packageId')) return { invalid: true };
  return normalized.value;
}

function parseMember(memberPath, name) {
  try {
    const body = MEMBER.test(name) && fs.lstatSync(memberPath).isFile()
      ? JSON.parse(fs.readFileSync(memberPath, 'utf8')) : null;
    if (!body || body.schema !== 3 || body.id !== name.slice(0, -5) ||
        typeof body.owner !== 'string' || typeof body.tokenHash !== 'string' || !TOKEN_HASH.test(body.tokenHash)) {
      return null;
    }
    const binding = bindingOf(body);
    if (binding.invalid) return null;
    return { ...body, packageId: binding.packageId, role: binding.role, workspace: binding.workspace };
  } catch { return null; }
}
/** none | empty | corrupt | locked. ENOENT anywhere means the lease was released concurrently. */
function readState(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return { kind: 'none' }; throw error; }
  if (!stat.isDirectory()) return { kind: 'corrupt', reason: 'unknown-lock-format' };
  let names;
  try { names = fs.readdirSync(dir).filter((name) => !name.startsWith('.')); }
  catch (error) { if (error.code === 'ENOENT') return { kind: 'none' }; throw error; }
  if (names.length === 0) return { kind: 'empty' };
  if (names.length > 1) return { kind: 'corrupt', reason: 'multiple-lease-members' };
  const memberPath = path.join(dir, names[0]);
  const body = parseMember(memberPath, names[0]);
  return body ? { kind: 'locked', id: body.id, body, memberPath }
    : { kind: 'corrupt', reason: 'invalid-lease-format' };
}
function failure(error) {
  // A missing git executable is a broken installation, not an unlocked repository: the two
  // reasons must stay distinguishable or the operator debugs the wrong thing.
  if (error.message === 'git-executable-not-found') return { status: 'UNKNOWN', reason: 'git-executable-not-found' };
  if (error.message === 'git-spawn-failed') return { status: 'UNKNOWN', reason: 'git-spawn-failed' };
  return { status: 'UNKNOWN', reason: error.message === 'not-a-git-repository' ? 'git-unavailable' : 'lock-io-error' };
}
const stateId = (state) => (state.kind === 'locked' ? state.id : 'unknown');
function safeId(dir) {
  try { return stateId(readState(dir)); } catch { return 'unknown'; }
}
function isPidAlive(pid) {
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
function removeEntry(entry) {
  if (fs.lstatSync(entry).isDirectory()) fs.rmSync(entry, { recursive: true, force: true });
  else fs.unlinkSync(entry);
}

export function acquireWriter(repo, owner, options = {}) {
  if (typeof owner !== 'string' || !/^[A-Za-z0-9_.@-]{1,120}$/.test(owner)) {
    return { status: 'FAIL', reason: 'invalid-owner' };
  }
  const binding = normalizeBinding(options);
  if (binding.error) return { status: 'FAIL', reason: binding.error };
  let dir, activeDir;
  // PR-A: a caller that already resolved the repository (batch runner) passes its context in, so a
  // whole chain resolves the git-common-dir once instead of once per lease operation.
  try {
    const ctx = options.ctx ?? { deepstackRoot: commonDeepstackDir(repo) };
    dir = leaseDir(repo, ctx); activeDir = activeOpsDir(repo, ctx);
  } catch (error) { return failure(error); }
  try {
    if (listActiveOps(activeDir).length > 0) return { status: 'BLOCKED', reason: 'writer-op-in-progress' };
  } catch {
    return { status: 'UNKNOWN', reason: 'lock-io-error' };
  }
  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  const body = { schema: 3, id, owner, tokenHash: tokenHashOf(token), pid: process.pid, ppid: process.ppid,
    cwd: process.cwd(), acquiredAt: new Date().toISOString(), scope: SCOPE, ...binding.value };
  const member = path.join(dir, `${id}.json`);
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return { status: 'BLOCKED', reason: 'other-or-stale-writer-lease' };
    return { status: 'UNKNOWN', reason: 'lock-io-error' };
  }
  try {
    // Publish the member the same way envelope events are published: fully written to a temporary
    // file, fsynced, then linked under its exclusive name. A crash mid-acquire can then leave
    // either no member or a complete one — never a half-written lease that a concurrent reader
    // would misread as CORRUPT (and that only a human could clear).
    const temporary = path.join(dir, `.tmp.${process.pid}.${crypto.randomUUID()}`);
    let fd;
    try { fd = fs.openSync(temporary, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') return { status: 'BLOCKED', reason: 'other-or-stale-writer-lease' }; return { status: 'UNKNOWN', reason: 'lock-io-error' }; }
    let written = false;
    try {
      fs.writeFileSync(fd, JSON.stringify(body));
      fs.fsyncSync(fd);
      written = true;
    } finally { fs.closeSync(fd); }
    if (!written) {
      try { fs.unlinkSync(temporary); } catch { /* swept below */ }
      return { status: 'UNKNOWN', reason: 'lock-io-error' };
    }
    try {
      fs.linkSync(temporary, member);
      fsyncDir(dir);
      if (stateId(readState(dir)) !== id) throw new Error('lease-directory-replaced');
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* published and unlinked, or swept below */ }
    }
  } catch {
    // Only our own member name is removed; a directory that now belongs to someone else is left alone.
    try { fs.unlinkSync(member); } catch { /* already gone */ }
    try { fs.rmdirSync(dir); } catch { /* not empty: not ours anymore */ }
    return { status: 'UNKNOWN', reason: 'acquire-interrupted-retry' };
  }
  return { status: 'PASS', owner, id, pid: body.pid, token, scope: SCOPE,
    packageId: body.packageId ?? null, role: body.role ?? null, workspace: body.workspace ?? null };
}
/** The token lives only in the acquirer's environment; on disk there is only its SHA-256 digest. */
function holdsLease(state, token) {
  return state.kind === 'locked' && typeof token === 'string' && token !== '' &&
    sameToken(state.body.tokenHash, tokenHashOf(token));
}
export function verifyWriter(repo, token, ctx = null) {
  let state;
  try { state = readState(leaseDir(repo, ctx)); } catch (error) { return failure(error); }
  if (!holdsLease(state, token)) {
    return { status: 'FAIL', reason: 'writer-lease-not-held' };
  }
  return { status: 'PASS', owner: state.body.owner, id: state.id, scope: SCOPE,
    packageId: state.body.packageId ?? null, role: state.body.role ?? null, workspace: state.body.workspace ?? null };
}
export function releaseWriter(repo, token, options = {}) {
  let dir, activeDir, state;
  try {
    const ctx = options.ctx ?? { deepstackRoot: commonDeepstackDir(repo) };
    dir = leaseDir(repo, ctx); activeDir = activeOpsDir(repo, ctx); state = readState(dir);
  } catch (error) { return failure(error); }
  if (!holdsLease(state, token)) {
    return { status: 'FAIL', reason: 'writer-lease-not-held' };
  }
  try { fs.unlinkSync(state.memberPath); }
  catch (error) { if (error.code !== 'ENOENT') return { status: 'UNKNOWN', reason: 'release-failed' }; }
  let drain;
  try { drain = waitForActiveOpsDrain(activeDir, options?.opDrainTimeoutMs ?? DEFAULT_OP_DRAIN_MS); }
  catch { return { status: 'UNKNOWN', reason: 'release-failed' }; }
  if (!drain.drained) {
    // The member is gone but an in-flight writer op is still draining: the release DID happen.
    // Report it honestly and clear our (now empty) directory so acquirers are not blocked forever.
    try { fs.rmdirSync(dir); } catch { /* non-empty: someone else holds it now */ }
    return { status: 'UNKNOWN', reason: 'writer-op-busy', activeOps: drain.activeOps, leaseRevoked: true };
  }
  try { fs.rmdirSync(dir); return { status: 'PASS', released: true }; }
  catch (error) { if (error.code === 'ENOENT') return { status: 'PASS', released: true }; }
  // Still present: either a new writer owns the directory now, or removing our own empty one failed.
  try {
    const next = readState(dir);
    if (next.kind === 'locked' && next.id !== state.id) return { status: 'PASS', released: true, replacedBy: next.id };
  } catch { /* reported below */ }
  return { status: 'UNKNOWN', reason: 'release-failed' };
}
/** The lease id currently held, or null when none is held. This is the single reader other
 * modules must use for liveness: it applies the SAME member validation as the lease itself, so a
 * forged lock file (schema/id/owner/tokenHash mismatch) can never look like a live lease. */
export function currentLeaseId(repo) {
  const lease = currentLease(repo);
  return lease ? lease.id : null;
}

/** The live lease with its execution-package binding (DS-PAR-1), or null when none is held. The
 * binding travels with the lease, so the envelope can bind "who holds the lease" to "which
 * execution package may act" without trusting anything the caller says about itself. */
export function currentLease(repo) {
  let dir, state;
  try { dir = leaseDir(repo); state = readState(dir); } catch { return null; }
  if (state.kind !== 'locked') return null;
  return {
    id: state.id,
    owner: state.body.owner,
    packageId: state.body.packageId ?? null,
    role: state.body.role ?? null,
    workspace: state.body.workspace ?? null,
  };
}

export function inspectWriter(repo) {
  let state, activeOps = 0;
  try {
    const ctx = { deepstackRoot: commonDeepstackDir(repo) };
    state = readState(leaseDir(repo, ctx));
    activeOps = listActiveOps(activeOpsDir(repo, ctx)).length;
  } catch (error) { return { status: 'UNKNOWN', held: null, reason: failure(error).reason }; }
  if (state.kind === 'none') return activeOps > 0 ? { status: 'UNLOCKED', held: false, activeOps } : { status: 'UNLOCKED', held: false };
  if (state.kind !== 'locked') {
    return { status: state.kind === 'empty' ? 'EMPTY' : 'CORRUPT', held: state.kind !== 'empty', id: 'unknown',
      ...(activeOps > 0 ? { activeOps } : {}),
      reason: state.kind === 'empty' ? 'acquire-interrupted-or-in-progress' : state.reason,
      // DS-039-D: a pre-0.3.8 binary reads a healthy schema-3 lease as CORRUPT and its break flow
      // deletes it one-step; the operator must use THIS version's break flow here, never an old one.
      ...(state.kind === 'corrupt' ? { hint: 'CORRUPT can be a schema-2 (pre-0.3.8) plaintext member or a mixed directory; recover only with this version\'s break flow — never let a pre-0.3.8 binary run break against this directory' } : {}) };
  }
  const { body } = state;
  const acquiredMs = Date.parse(body.acquiredAt);
  return {
    status: 'LOCKED', held: true, id: state.id, owner: body.owner,
    ...(activeOps > 0 ? { activeOps } : {}),
    // DS-PAR-1: the execution-package binding is a caller DECLARATION, not an attested credential.
    packageId: body.packageId ?? null,
    role: body.role ?? null,
    workspace: body.workspace ?? null,
    packageTrust: 'caller-declared',
    pid: Number.isInteger(body.pid) ? body.pid : null,
    ppid: Number.isInteger(body.ppid) ? body.ppid : null,
    acquirePidAlive: isPidAlive(body.pid),
    acquiredAt: body.acquiredAt || null,
    ageMs: Number.isFinite(acquiredMs) ? Math.max(0, Date.now() - acquiredMs) : null,
    scope: body.scope || SCOPE,
    pidSemantics: PID_SEMANTICS,
    break: `--force --reason <text> --expect-id ${state.id}`,
  };
}
export function breakWriter(repo, { force = false, reason = '', expectId = '', opDrainTimeoutMs = DEFAULT_OP_DRAIN_MS } = {}) {
  if (force !== true || typeof reason !== 'string' || reason.trim().length < 3) {
    return { status: 'FAIL', reason: 'force-and-reason-required' };
  }
  if (typeof expectId !== 'string' || !expectId.trim()) return { status: 'FAIL', reason: 'expect-id-required' };
  const expected = expectId.trim();
  let dir, activeDir, state;
  try { const ctx = { deepstackRoot: commonDeepstackDir(repo) }; dir = leaseDir(repo, ctx); activeDir = activeOpsDir(repo, ctx); state = readState(dir); } catch (error) { return failure(error); }
  if (state.kind === 'none') {
    let drain;
    try { drain = waitForActiveOpsDrain(activeDir, opDrainTimeoutMs); }
    catch { return { status: 'UNKNOWN', reason: 'break-failed' }; }
    if (!drain.drained) {
    // The member is gone but an in-flight writer op is still draining: the release DID happen.
    // Report it honestly and clear our (now empty) directory so acquirers are not blocked forever.
    try { fs.rmdirSync(dir); } catch { /* non-empty: someone else holds it now */ }
    return { status: 'UNKNOWN', reason: 'writer-op-busy', activeOps: drain.activeOps, leaseRevoked: true };
  }
    return { status: 'PASS', broken: false, reason: 'already-unlocked' };
  }
  // Breaking is bound to the lease a human actually inspected; a lease that changed since is not ours to remove.
  if (stateId(state) !== expected) return { status: 'FAIL', reason: 'lease-changed-reinspect', id: stateId(state) };
  try {
    if (!fs.lstatSync(dir).isDirectory()) fs.unlinkSync(dir);
    else {
      const clearIfDeadDebris = (name) => {
        // A dot-named publish temporary is debris from a crashed acquire whose pid is IN THE
        // NAME: clear it when that pid is provably dead, or the target member's removal would
        // strand an undrainable directory. A temporary whose pid is still alive belongs to a
        // concurrent acquirer and is left alone — the rmdir below then fails closed and the
        // operator re-inspects.
        if (!name.startsWith('.tmp.')) return false;
        const pid = Number.parseInt(name.slice(5), 10);
        if (isPidAlive(Number.isInteger(pid) && pid > 0 ? pid : Number.NaN) !== false) return false;
        removeEntry(path.join(dir, name));
        return true;
      };
      for (const name of fs.readdirSync(dir)) {
        const isTarget = state.kind === 'locked' && name === `${state.id}.json`;
        // A valid lease that appeared after inspection is never removed. When the inspected lease
        // is a VALID member, only THAT member is removed: an invalid-looking name may be a new
        // holder caught mid-publish, and deleting it would break the lease that replaced ours.
        // Residue cleaning (invalid names) stays the documented job of `--expect-id unknown`,
        // which is only reachable when the directory holds no valid member at all.
        if (!isTarget && parseMember(path.join(dir, name), name)) continue;
        if (state.kind === 'locked' && !isTarget) {
          clearIfDeadDebris(name);
          continue;
        }
        if (!isTarget && clearIfDeadDebris(name)) continue;
        removeEntry(path.join(dir, name));
      }
      const drain = waitForActiveOpsDrain(activeDir, opDrainTimeoutMs);
      if (!drain.drained) {
        // The member is already gone: the lease IS revoked, whatever the drain says. Say so, and
        // do not strand an empty directory that would block every future acquirer forever.
        try { fs.rmdirSync(dir); } catch { /* non-empty: a replacement holder exists, leave it */ }
        return { status: 'UNKNOWN', reason: 'writer-op-busy', activeOps: drain.activeOps,
          leaseRevoked: true, note: 'the lease member was already removed; the repository is no longer locked by it' };
      }
      fs.rmdirSync(dir);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'PASS', broken: true };
    if (error.code === 'ENOTEMPTY') return { status: 'FAIL', reason: 'lease-changed-reinspect', id: safeId(dir) };
    return { status: 'UNKNOWN', reason: 'break-failed' };
  }
  return {
    status: 'PASS', broken: true,
    previousOwner: state.kind === 'locked' ? state.body.owner : null,
    previousPid: state.kind === 'locked' && Number.isInteger(state.body.pid) ? state.body.pid : null,
    reason: reason.trim(),
  };
}
