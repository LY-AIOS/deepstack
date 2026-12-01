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

export const ENVELOPE_SCHEMA = 1;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9_.@-]{1,120}$/;
const LEASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVIDENCE_REF = /^[a-z][a-z0-9-]{0,30}:[^@\s]+@[0-9a-f]{40}$/;
const AUTHORITY_KINDS = new Set(['current', 'issue', 'goal', 'external']);
const RESULT_STATUSES = new Set(['completed', 'stopped']);
const TERMINALS = new Set(['executed', 'handoff']);
const CLASSES = ['dispatched', 'claimed', 'terminal'];
const EVENT_NAME = /^([0-9]+)\.(dispatched|claimed|terminal)\.json$/;
const OWNERSHIP_NOTE = 'envelope lease fields reference the lease id only; the token stays in DEEPSTACK_WRITER_TOKEN and is never stored';

function envelopesRoot(repo) {
  const root = path.resolve(repo);
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 15_000,
  });
  if (result.status !== 0) throw new Error('not-a-git-repository');
  return path.join(result.stdout.trim(), 'deepstack', 'envelopes');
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

function isIsoDate(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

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
    if (typeof body.dispatchedBy !== 'string' || !OWNER.test(body.dispatchedBy)) return 'invalid-dispatcher';
    return null;
  },
  claimed(body) {
    if (typeof body.owner !== 'string' || !OWNER.test(body.owner)) return 'invalid-owner';
    if (typeof body.leaseId !== 'string' || !LEASE_ID.test(body.leaseId)) return 'invalid-lease-id';
    return null;
  },
  terminal(body) {
    if (!TERMINALS.has(body.terminal)) return 'invalid-terminal';
    return (body.terminal === 'executed' ? EXECUTED_FIELDS : HANDOFF_FIELDS)(body);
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
  return EVENT_VALIDATORS[body.class](body) || null;
}

function readEventFile(filePath) {
  try {
    const body = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { valid: validateEvent(path.basename(filePath), body) === null, body };
  } catch {
    return { valid: false, body: null };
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
    fs.fsyncSync(fd);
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
    const ok = body && body.schema === ENVELOPE_SCHEMA && body.taskId === taskId &&
      typeof body.createdAt === 'string' && isIsoDate(body.createdAt) &&
      body.authority && AUTHORITY_KINDS.has(body.authority.kind) &&
      typeof body.authority.ref === 'string' && body.authority.ref.trim() &&
      typeof body.authority.revision === 'string' && body.authority.revision.trim() &&
      typeof body.createPayloadDigest === 'string' && body.createPayloadDigest.length === 64;
    return ok ? { valid: true, body } : { valid: false, body: null };
  } catch {
    return { valid: false, body: null };
  }
}

/**
 * Fold all valid events into the derived view. Structural violations (orphans, gaps, non-terminal
 * redispatch, forged create digest) surface in `problems` and fail verification; foreign or corrupt
 * files are invisible notes that never corrupt state but are reported for human cleanup decisions.
 */
export function foldView(header, events, notes) {
  const problems = [];
  const byAttempt = new Map();
  for (const event of events) {
    if (!byAttempt.has(event.attempt)) byAttempt.set(event.attempt, {});
    const bucket = byAttempt.get(event.attempt);
    if (bucket[event.class]) problems.push(`duplicate-event:${event.attempt}.${event.class}`);
    else bucket[event.class] = event;
  }
  const attempts = [...byAttempt.keys()].sort((a, b) => a - b);
  let previous = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = index + 1;
    if (attempts[index] !== attempt) { problems.push(`attempt-gap:${attempt}`); break; }
    const bucket = byAttempt.get(attempt);
    const dispatched = bucket.dispatched;
    if (!dispatched) { problems.push(`missing-dispatched:${attempt}`); break; }
    if (attempt > 1 && previous && previous.terminalKind === null) {
      problems.push(`redispatch-without-terminal:${attempt - 1}`);
    }
    if (attempt === 1 && header.valid &&
        digestPayload(dispatchOf(dispatched)) !== header.body.createPayloadDigest) {
      problems.push('create-mismatch');
    }
    const terminal = bucket.terminal;
    const claimed = bucket.claimed;
    const terminalKind = terminal?.terminal || null;
    if (claimed && !dispatched) problems.push(`orphan-claimed:${attempt}`);
    if (terminal && !claimed) problems.push(`terminal-without-claim:${attempt}`);
    previous = { dispatched, claimed, terminalKind, terminal };
  }
  const current = previous;
  const state = !current ? 'uninitialized'
    : current.terminalKind === 'handoff' ? 'handed-off'
      : current.terminalKind === 'executed' ? 'executed'
        : current.claimed ? 'claimed' : 'dispatched';
  const dispatch = current?.dispatched || null;
  const claim = current?.claimed || null;
  const terminalBody = current?.terminal || null;
  const receipt = current?.terminalKind === 'executed' ? terminalBody : null;
  const handoffBody = current?.terminalKind === 'handoff' ? terminalBody : null;
  const priorLeaseIds = events
    .filter((event) => event.class === 'claimed')
    .map((event) => event.leaseId);
  return {
    schema: ENVELOPE_SCHEMA,
    taskId: header.valid ? header.body.taskId : null,
    createdAt: header.valid ? header.body.createdAt : null,
    authority: header.valid ? header.body.authority : null,
    attempt: current ? current.dispatched.attempt : 0,
    state,
    expectedRevision: dispatch?.expectedRevision || null,
    baselineHeadSha: dispatch?.baselineHeadSha || null,
    authorizationRef: dispatch?.authorizationRef || null,
    authorizationExpiresAt: dispatch?.authorizationExpiresAt ?? null,
    scopeRef: dispatch?.scopeRef ?? null,
    owner: claim?.owner || null,
    leaseId: claim?.leaseId || null,
    priorLeaseIds,
    leaseNote: claim ? OWNERSHIP_NOTE : null,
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
    problems,
    notes,
  };
}

function listEvents(taskDir) {
  let names = [];
  try { names = fs.readdirSync(taskDir); } catch { return { events: [], notes: [] }; }
  const events = [];
  const notes = [];
  for (const name of names) {
    if (name === 'task.json' || name.startsWith('.')) continue;
    if (!EVENT_NAME.test(name)) {
      notes.push(`foreign-file:${name}`);
      continue;
    }
    const event = readEventFile(path.join(taskDir, name));
    if (event.valid) events.push(event.body);
    else notes.push(`corrupt-event:${name}`);
  }
  events.sort((a, b) => (a.attempt - b.attempt) || (CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class)));
  return { events, notes };
}

/** Read the derived view of one envelope. */
export function readEnvelope(repo, taskId) {
  if (!validTaskId(taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  let taskDir;
  try {
    taskDir = path.join(envelopesRoot(repo), taskId);
  } catch (error) {
    return { status: 'UNKNOWN', reason: error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error' };
  }
  if (!fs.existsSync(path.join(taskDir, 'task.json'))) {
    return { status: 'FAIL', reason: 'task-not-found' };
  }
  const header = readTaskHeader(taskDir, taskId);
  const { events, notes } = listEvents(taskDir);
  if (!header.valid) notes.push('task-header-invalid');
  const view = foldView(header, events, notes);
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

/** A receipt or handoff must be presented by the lease that claimed this attempt; otherwise a
 * revoked writer could still act on the attempt it lost. */
function leaseGuard(view, leaseId) {
  if (typeof leaseId !== 'string' || !LEASE_ID.test(leaseId)) return { status: 'FAIL', reason: 'invalid-lease-id' };
  if (view.leaseId !== leaseId) return { status: 'FAIL', reason: 'writer-lease-not-current' };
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
  dispatchedBy: event.dispatchedBy,
});

const validOptionalRef = (value) => value == null || (typeof value === 'string' && value.trim().length > 0);

export function createTask(repo, params) {
  if (!validTaskId(params.taskId)) return { status: 'FAIL', reason: 'invalid-task-id' };
  if (!AUTHORITY_KINDS.has(params.authorityKind)) return { status: 'FAIL', reason: 'invalid-authority-kind' };
  if (typeof params.authorityRef !== 'string' || !params.authorityRef.trim()) return { status: 'FAIL', reason: 'invalid-authority-ref' };
  if (typeof params.authorityRevision !== 'string' || !params.authorityRevision.trim()) return { status: 'FAIL', reason: 'invalid-authority-revision' };
  if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
  if (!FULL_SHA.test(params.baselineHeadSha || '')) return { status: 'FAIL', reason: 'invalid-baseline' };
  if (typeof params.authorizationRef !== 'string' || !params.authorizationRef.trim()) return { status: 'FAIL', reason: 'invalid-authorization' };
  if (params.authorizationExpiresAt != null && !isIsoDate(params.authorizationExpiresAt)) return { status: 'FAIL', reason: 'invalid-authorization-expiry' };
  if (!validOptionalRef(params.scopeRef)) return { status: 'FAIL', reason: 'invalid-scope' };
  if (typeof params.dispatchedBy !== 'string' || !OWNER.test(params.dispatchedBy)) return { status: 'FAIL', reason: 'invalid-dispatcher' };

  let taskDir;
  try {
    taskDir = path.join(envelopesRoot(repo), params.taskId);
    fs.mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { status: 'UNKNOWN', reason: error.message === 'not-a-git-repository' ? 'git-unavailable' : 'root-io-error' };
  }
  const payload = dispatchPayload(params);
  const headerPath = path.join(taskDir, 'task.json');
  const header = {
    schema: ENVELOPE_SCHEMA,
    taskId: params.taskId,
    createdAt: new Date().toISOString(),
    authority: payload.authority,
    createPayloadDigest: digestPayload(payload),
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
}

export function claimTask(repo, taskId, params) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  const guard = corruptGuard(read);
  if (guard) return guard;
  const { view } = read;
  const stale = attemptGuard(view, params.attempt);
  if (stale) return stale;
  if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
  if (params.expectedRevision !== view.expectedRevision) {
    return { status: 'FAIL', reason: 'revision-conflict', expected: view.expectedRevision };
  }
  if (view.state === 'claimed') {
    return view.leaseId === params.leaseId && view.owner === params.owner
      ? { status: 'PASS', taskId, attempt: view.attempt, leaseId: view.leaseId, replayed: true }
      : { status: 'FAIL', reason: 'already-claimed', owner: view.owner };
  }
  if (view.state !== 'dispatched') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
  if (view.authorizationExpiresAt && Date.now() > Date.parse(view.authorizationExpiresAt)) {
    return { status: 'FAIL', reason: 'authorization-expired', expiresAt: view.authorizationExpiresAt };
  }
  if (typeof params.owner !== 'string' || !OWNER.test(params.owner)) return { status: 'FAIL', reason: 'invalid-owner' };
  if (typeof params.leaseId !== 'string' || !LEASE_ID.test(params.leaseId)) return { status: 'FAIL', reason: 'invalid-lease-id' };
  // A lease id is single-use per task: a fresh attempt must present a freshly acquired lease, so a
  // stale writer cannot re-present the identity of a lease that has already driven an attempt.
  if (view.priorLeaseIds.includes(params.leaseId)) return { status: 'FAIL', reason: 'lease-reused' };
  const payload = { owner: params.owner, leaseId: params.leaseId };
  const appended = appendEvent(read.taskDir, view.attempt, 'claimed', payload);
  if (appended.corrupt) return { status: 'UNKNOWN', reason: 'event-corrupt' };
  if (appended.ioError) return { status: 'UNKNOWN', reason: 'event-io-error' };
  if (appended.conflict) {
    return sameEvent(appended.conflict, view.attempt, 'claimed', payload)
      ? { status: 'PASS', taskId, attempt: view.attempt, leaseId: params.leaseId, replayed: true }
      : { status: 'FAIL', reason: 'already-claimed', owner: appended.conflict.owner || null };
  }
  return { status: 'PASS', taskId, attempt: view.attempt, leaseId: params.leaseId };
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

export function completeTask(repo, taskId, params) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  const guard = corruptGuard(read);
  if (guard) return guard;
  const { view } = read;
  const stale = attemptGuard(view, params.attempt);
  if (stale) return stale;
  if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
  if (params.expectedRevision !== view.expectedRevision) {
    return { status: 'FAIL', reason: 'revision-conflict', expected: view.expectedRevision };
  }
  if (view.state === 'executed') {
    // Even a replayed receipt must be presented by the lease that claimed the attempt.
    const lease = leaseGuard(view, params.leaseId);
    if (lease) return lease;
    const replayPayload = receiptPayload(params);
    const same = sameEvent({ schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'terminal', ...currentReceipt(view) },
      view.attempt, 'terminal', replayPayload);
    return same ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'executed' }
      : { status: 'FAIL', reason: 'receipt-conflict' };
  }
  if (view.state !== 'claimed') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
  const lease = leaseGuard(view, params.leaseId);
  if (lease) return lease;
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

export function handoffTask(repo, taskId, params) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  const guard = corruptGuard(read);
  if (guard) return guard;
  const { view } = read;
  const stale = attemptGuard(view, params.attempt);
  if (stale) return stale;
  if (view.state === 'handed-off') {
    const lease = leaseGuard(view, params.leaseId);
    if (lease) return lease;
    const same = sameEvent(
      { schema: ENVELOPE_SCHEMA, attempt: view.attempt, class: 'terminal', ...currentHandoff(view) },
      view.attempt, 'terminal', handoffPayload(params),
    );
    return same ? { status: 'PASS', taskId, attempt: view.attempt, replayed: true, state: 'handed-off' }
      : { status: 'FAIL', reason: 'handoff-conflict' };
  }
  if (view.state !== 'claimed') return { status: 'FAIL', reason: 'illegal-transition', state: view.state };
  const lease = leaseGuard(view, params.leaseId);
  if (lease) return lease;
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
}

export function redispatchTask(repo, taskId, params) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  const guard = corruptGuard(read);
  if (guard) return guard;
  const { view } = read;
  if (view.state !== 'executed' && view.state !== 'handed-off') {
    return { status: 'FAIL', reason: 'previous-attempt-active', state: view.state };
  }
  if (!FULL_SHA.test(params.expectedRevision || '')) return { status: 'FAIL', reason: 'invalid-expected-revision' };
  if (!FULL_SHA.test(params.baselineHeadSha || '')) return { status: 'FAIL', reason: 'invalid-baseline' };
  if (typeof params.dispatchedBy !== 'string' || !OWNER.test(params.dispatchedBy)) return { status: 'FAIL', reason: 'invalid-dispatcher' };
  if (!validOptionalRef(params.scopeRef)) return { status: 'FAIL', reason: 'invalid-scope' };
  const authorizationRef = params.authorizationRef ?? view.authorizationRef;
  if (typeof authorizationRef !== 'string' || !authorizationRef.trim()) return { status: 'FAIL', reason: 'invalid-authorization' };
  const authorizationExpiresAt = params.authorizationExpiresAt !== undefined
    ? params.authorizationExpiresAt : view.authorizationExpiresAt;
  if (authorizationExpiresAt !== null && !isIsoDate(authorizationExpiresAt)) {
    return { status: 'FAIL', reason: 'invalid-authorization-expiry' };
  }
  const scopeRef = params.scopeRef !== undefined ? params.scopeRef : view.scopeRef;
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
}

export function verifyTask(repo, taskId, { expectedTreeSha } = {}) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  const { view } = read;
  const problems = [...view.problems];
  if (expectedTreeSha !== undefined) {
    if (!FULL_SHA.test(expectedTreeSha || '')) return { status: 'FAIL', reason: 'invalid-expected-tree' };
    if (view.state !== 'executed') problems.push('candidate-not-executed');
    else if (view.candidateTreeSha !== expectedTreeSha) problems.push('stale-candidate');
  }
  const staleEvidence = view.evidenceRefs.filter((ref) => !ref.endsWith(`@${view.candidateTreeSha}`));
  if (staleEvidence.length) problems.push('stale-evidence');
  if (problems.length) {
    return { status: 'FAIL', taskId, reason: problems[0], problems, attempt: view.attempt, state: view.state };
  }
  if (view.notes.length) {
    return { status: 'UNKNOWN', taskId, reason: 'envelope-notes', notes: view.notes, attempt: view.attempt, state: view.state };
  }
  return { status: 'PASS', taskId, attempt: view.attempt, state: view.state,
    candidateTreeSha: view.candidateTreeSha, evidenceCount: view.evidenceRefs.length };
}

export function showEnvelope(repo, taskId) {
  const read = readEnvelope(repo, taskId);
  if (read.status !== 'PASS') return read;
  return { status: 'PASS', view: read.view };
}
