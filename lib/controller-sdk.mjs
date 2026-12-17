/**
 * DeepStack Controller SDK (v0.3.15 R3).
 *
 * Shared, deterministic controller contract used by Pi-Web (direct SDK) and CLI/MCP.
 * - Controller role is explicit; it never inherits Worker grants or bridge tools.
 * - Structured commands -> receipts with explicit states
 *   proposed -> accepted -> delivered -> effected | rejected | unknown | unsupported.
 * - Idempotent by commandId + fingerprint; never auto-retries unsafe writes;
 *   timeout/transport ambiguity is UNKNOWN and requires reconcile with the same ID.
 * - Stop/takeover only count as effected when the provider verifies termination and
 *   writer fencing/revocation; otherwise the receipt stays UNKNOWN.
 * - Providers are local (repo .git/deepstack state only) or injected external transports.
 *   This module performs no network I/O and exposes no shell/file-write primitive.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const CONTROLLER_SCHEMA = 1;
export const CONTROLLER_ROLE = 'Controller';
export const COMMAND_KINDS = ['propose', 'message', 'pause', 'resume', 'stop', 'retry', 'takeover'];
export const RECEIPT_STATES = ['proposed', 'accepted', 'delivered', 'effected', 'rejected', 'unknown', 'unsupported'];
export const TERMINAL_STATES = new Set(['effected', 'rejected', 'unsupported']);
export const MAX_COMMAND_BYTES = 32768;
export const MAX_INSTRUCTION_CHARS = 4000;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVENT_FILE_RE = /^([0-9]+)\.(dispatched|claimed|suspended|resumed|terminal|transfer|verified|reviewed|escalated)\.json$/;
const APPROVAL_REQUIRED_KINDS = new Set(['stop', 'takeover']);
const TARGET_ATTEMPT_KINDS = new Set(['message', 'pause', 'resume', 'stop', 'retry', 'takeover']);
const PAYLOAD_KEYS = {
  propose: new Set(['goal', 'scope', 'acceptance']),
  message: new Set(['instruction']),
  pause: new Set(['reason']),
  resume: new Set(['reason']),
  stop: new Set(['reason']),
  retry: new Set(['reason']),
  takeover: new Set(['reason']),
};
const SECRET_KEY_RE = /(?:token|secret|password|authorization|credential|api[-_]?key)/i;
const COMMAND_LOCK_RETRY_MS = 10;
const DEFAULT_COMMAND_LOCK_TIMEOUT_MS = 15_000;
let tmpCounter = 0;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nowIso(now) {
  try {
    const value = now();
    const d = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  } catch { /* fall through */ }
  return new Date().toISOString();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function sanitizeDetail(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeDetail(item, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).slice(0, 50)) {
      if (SECRET_KEY_RE.test(key)) out[key] = '[redacted]';
      else out[key] = sanitizeDetail(value[key], depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 200);
}

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function normalizeControllerIdentity(identity) {
  if (!isPlainObject(identity)) return { ok: false, reason: 'invalid-identity' };
  const role = typeof identity.role === 'string' ? identity.role : '';
  if (role !== CONTROLLER_ROLE) return { ok: false, reason: 'role-not-controller' };
  const clientId = typeof identity.clientId === 'string' ? identity.clientId.trim() : '';
  const hostId = typeof identity.hostId === 'string' ? identity.hostId.trim() : '';
  if (!clientId || clientId.length > 128 || !hostId || hostId.length > 128) {
    return { ok: false, reason: 'invalid-identity' };
  }
  return { ok: true, identity: { role: CONTROLLER_ROLE, clientId, hostId } };
}

export function commandFingerprint(command) {
  return crypto.createHash('sha256').update(stableStringify({
    kind: command.kind,
    target: command.target,
    payload: command.payload,
    expected: command.expected,
    approvalId: command.approvalId ?? null,
    requestedBy: command.requestedBy,
  })).digest('hex');
}

export function validateControllerCommand(input) {
  if (!isPlainObject(input)) return { ok: false, reason: 'invalid-command' };
  const commandId = typeof input.commandId === 'string' ? input.commandId : '';
  if (!ID_RE.test(commandId)) return { ok: false, reason: 'invalid-command-id' };
  const kind = input.kind;
  if (!COMMAND_KINDS.includes(kind)) return { ok: false, reason: 'invalid-command-kind' };
  if (!isPlainObject(input.target)) return { ok: false, reason: 'invalid-target' };
  const allowedTargetKeys = new Set(['taskId', 'attempt', 'projectId', 'candidateSha']);
  for (const key of Object.keys(input.target)) {
    if (!allowedTargetKeys.has(key)) return { ok: false, reason: 'target-not-allowed' };
  }
  const taskId = input.target.taskId;
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) return { ok: false, reason: 'invalid-target-task' };
  const attempt = input.target.attempt;
  if (attempt !== null && attempt !== undefined && !(Number.isInteger(attempt) && attempt >= 1)) {
    return { ok: false, reason: 'invalid-attempt' };
  }
  if (TARGET_ATTEMPT_KINDS.has(kind) && !Number.isInteger(attempt)) {
    return { ok: false, reason: 'attempt-required' };
  }
  if (input.target.projectId !== undefined && (typeof input.target.projectId !== 'string' || !ID_RE.test(input.target.projectId))) {
    return { ok: false, reason: 'invalid-project-id' };
  }
  if (input.target.candidateSha !== undefined && (typeof input.target.candidateSha !== 'string' || input.target.candidateSha.length > 64)) {
    return { ok: false, reason: 'invalid-candidate-sha' };
  }
  if (!isPlainObject(input.payload)) return { ok: false, reason: 'invalid-payload' };
  const allowed = PAYLOAD_KEYS[kind];
  for (const key of Object.keys(input.payload)) {
    if (!allowed.has(key)) return { ok: false, reason: 'payload-not-allowed' };
  }
  const payload = {};
  for (const key of Object.keys(input.payload)) {
    const value = input.payload[key];
    if (typeof value !== 'string') return { ok: false, reason: 'invalid-payload' };
    const max = key === 'instruction' ? MAX_INSTRUCTION_CHARS : 2000;
    if (value.length > max) return { ok: false, reason: 'payload-too-large' };
    if (key === 'instruction' && !value.trim()) return { ok: false, reason: 'empty-instruction' };
    if (key === 'goal' && !value.trim()) return { ok: false, reason: 'empty-goal' };
    payload[key] = value;
  }
  if (kind === 'message' && !payload.instruction) return { ok: false, reason: 'empty-instruction' };
  if (kind === 'propose' && !payload.goal) return { ok: false, reason: 'empty-goal' };
  if (kind === 'propose' && input.expected && input.expected.revision !== undefined && input.expected.revision !== null) {
    return { ok: false, reason: 'expected-revision-not-applicable' };
  }
  if (!isPlainObject(input.expected)) {
    if (input.expected !== undefined) return { ok: false, reason: 'invalid-expected' };
  }
  const expected = input.expected === undefined ? { attempt: attempt ?? null } : { ...input.expected };
  for (const key of Object.keys(expected)) {
    if (!['attempt', 'revision'].includes(key)) return { ok: false, reason: 'expected-not-allowed' };
  }
  if (expected.attempt !== undefined && expected.attempt !== null && !Number.isInteger(expected.attempt)) {
    return { ok: false, reason: 'invalid-expected-attempt' };
  }
  if (expected.revision !== undefined && expected.revision !== null
    && typeof expected.revision !== 'string' && !(Number.isInteger(expected.revision) && expected.revision >= 0)) {
    return { ok: false, reason: 'invalid-expected-revision' };
  }
  if (typeof expected.revision === 'string' && (expected.revision.length < 1 || expected.revision.length > 128)) {
    return { ok: false, reason: 'invalid-expected-revision' };
  }
  if (Number.isInteger(attempt) && expected.attempt !== attempt) {
    return { ok: false, reason: 'expected-attempt-mismatch' };
  }
  let approvalId = null;
  if (input.approvalId !== undefined && input.approvalId !== null) {
    if (typeof input.approvalId !== 'string' || !ID_RE.test(input.approvalId)) return { ok: false, reason: 'invalid-approval-id' };
    approvalId = input.approvalId;
  }
  const normalized = {
    commandId,
    kind,
    target: {
      taskId,
      attempt: attempt ?? null,
      ...(input.target.projectId ? { projectId: input.target.projectId } : {}),
      ...(input.target.candidateSha ? { candidateSha: input.target.candidateSha } : {}),
    },
    payload,
    expected: {
      attempt: expected.attempt === undefined ? (attempt ?? null) : expected.attempt,
      ...(expected.revision !== undefined ? { revision: expected.revision } : {}),
    },
    approvalId,
  };
  if (bytesOf(normalized) > MAX_COMMAND_BYTES) return { ok: false, reason: 'command-too-large' };
  return { ok: true, command: normalized };
}

function safeName(id) {
  return ID_RE.test(String(id || '')) ? String(id) : null;
}

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return null;
  }
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  tmpCounter += 1;
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${tmpCounter}`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, filePath);
}

async function listDirSafe(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && error.code === 'ESRCH');
  }
}

// Cross-instance/process mutex for one commandId (and its record + receipt). A lock left by a
// provably dead local process is reclaimed; a live/remote holder is never stolen (busy fail-closed).
async function tryReclaimDeadLock(lockDir) {
  let entries;
  try {
    entries = await fs.readdir(lockDir);
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
  if (entries.length !== 1) return false;
  const name = entries[0];
  if (!name.startsWith('owner-') || !name.endsWith('.json')) return false;
  const memberPath = path.join(lockDir, name);
  let owner;
  try {
    owner = JSON.parse(await fs.readFile(memberPath, 'utf8'));
  } catch {
    return false;
  }
  if (!owner || typeof owner !== 'object') return false;
  if (owner.host !== os.hostname()) return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (isPidAlive(owner.pid)) return false;
  try {
    await fs.unlink(memberPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return true;
    return false;
  }
  try { await fs.rmdir(lockDir); } catch { /* only-if-empty */ }
  return true;
}

async function acquireFileLock(locksDir, id, timeoutMs) {
  await fs.mkdir(locksDir, { recursive: true });
  const lockDir = path.join(locksDir, id);
  const ownerPath = path.join(lockDir, `owner-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return { ok: false, reason: 'lock-io-error' };
      if (await tryReclaimDeadLock(lockDir)) continue;
      if (Date.now() >= deadline) return { ok: false, reason: 'command-busy' };
      await new Promise((resolve) => setTimeout(resolve, COMMAND_LOCK_RETRY_MS));
      continue;
    }
    try {
      await fs.writeFile(ownerPath, JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        token: path.basename(ownerPath),
        createdAt: new Date().toISOString(),
      }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return { ok: true, lockDir, ownerPath };
    } catch {
      try { await fs.unlink(ownerPath); } catch { /* absent */ }
      try { await fs.rmdir(lockDir); } catch { /* non-empty */ }
      return { ok: false, reason: 'lock-io-error' };
    }
  }
}

async function releaseFileLock(lock) {
  if (!lock || !lock.ok) return;
  try { await fs.unlink(lock.ownerPath); } catch { /* already gone */ }
  try { await fs.rmdir(lock.lockDir); } catch { /* only-if-empty */ }
}

export async function resolveDeepstackStateDirAsync(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return null;
  const gitPath = path.join(repoRoot, '.git');
  try {
    const st = await fs.lstat(gitPath);
    if (st.isDirectory()) return path.join(gitPath, 'deepstack');
    if (st.isFile()) {
      const content = await fs.readFile(gitPath, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (match) {
        const gitDir = path.resolve(repoRoot, match[1].trim());
        try {
          const commonRel = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
          return path.join(path.resolve(gitDir, commonRel), 'deepstack');
        } catch {
          return path.join(gitDir, 'deepstack');
        }
      }
    }
  } catch { /* fall through */ }
  const fallback = path.join(repoRoot, '.deepstack');
  try {
    const st = await fs.stat(fallback);
    if (st.isDirectory()) return fallback;
  } catch { /* absent */ }
  return null;
}

async function localTaskAttemptAsync(dsDir, taskId) {
  const taskDir = path.join(dsDir, 'envelopes', taskId);
  const entries = await listDirSafe(taskDir);
  const hasTaskJson = entries.some((entry) => entry.isFile() && entry.name === 'task.json');
  if (!hasTaskJson) {
    const session = await readJsonOrNull(path.join(dsDir, 'bridge-session.json'));
    if (session && session.taskId === taskId && Number.isInteger(session.attempt)) {
      return { exists: true, attempt: session.attempt };
    }
    return { exists: false, attempt: null };
  }
  let maxAttempt = 1;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(EVENT_FILE_RE);
    if (!match) continue;
    const ev = await readJsonOrNull(path.join(taskDir, entry.name));
    const attempt = ev && Number.isInteger(ev.attempt) ? ev.attempt : Number(match[1]);
    if (Number.isInteger(attempt)) maxAttempt = Math.max(maxAttempt, attempt);
  }
  return { exists: true, attempt: maxAttempt };
}

export async function listLocalTasksAsync({ dsDir = null, repoRoot = null, limit = 50 } = {}) {
  const root = dsDir || (repoRoot ? await resolveDeepstackStateDirAsync(repoRoot) : null);
  if (!root) return [];
  const envelopesDir = path.join(root, 'envelopes');
  const entries = await listDirSafe(envelopesDir);
  const session = await readJsonOrNull(path.join(root, 'bridge-session.json'));
  const EVENT_CLASS_ORDER = ['dispatched', 'claimed', 'suspended', 'resumed', 'terminal', 'transfer', 'verified', 'reviewed', 'escalated'];
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const taskDir = path.join(envelopesDir, entry.name);
    const taskJsonPath = path.join(taskDir, 'task.json');
    let taskJson = null;
    let mtimeMs = 0;
    try {
      taskJson = await readJsonOrNull(taskJsonPath);
      const st = await fs.stat(taskJsonPath);
      mtimeMs = st.mtimeMs;
    } catch { taskJson = null; }
    if (!taskJson || typeof taskJson !== 'object') continue;
    const files = await listDirSafe(taskDir);
    let maxAttempt = 1;
    let latestClass = null;
    let candidateHead = null;
    let candidateTree = null;
    const ordered = files
      .filter((f) => f.isFile())
      .map((f) => {
        const match = f.name.match(EVENT_FILE_RE);
        return match ? { name: f.name, attemptNo: Number(match[1]), cls: match[2] } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (a.attemptNo - b.attemptNo) || (EVENT_CLASS_ORDER.indexOf(a.cls) - EVENT_CLASS_ORDER.indexOf(b.cls)));
    for (const ev of ordered) {
      const data = await readJsonOrNull(path.join(taskDir, ev.name));
      const attempt = data && Number.isInteger(data.attempt) ? data.attempt : ev.attemptNo;
      if (Number.isInteger(attempt)) maxAttempt = Math.max(maxAttempt, attempt);
      latestClass = ev.cls;
      if (data && typeof data === 'object') {
        if (typeof data.candidateHeadSha === 'string') candidateHead = data.candidateHeadSha;
        if (typeof data.candidateTreeSha === 'string') candidateTree = data.candidateTreeSha;
      }
    }
    out.push({
      taskId: entry.name,
      title: typeof taskJson.title === 'string' ? taskJson.title.slice(0, 160) : null,
      status: latestClass || 'dispatched',
      attempt: maxAttempt,
      candidateHead,
      candidateTree,
      bound: Boolean(session && session.taskId === entry.name),
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      mtimeMs,
    });
  }
  out.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.taskId.localeCompare(b.taskId));
  return out.slice(0, Math.max(1, Math.min(Number.isInteger(limit) ? limit : 50, 100))).map(({ mtimeMs, ...rest }) => rest);
}

export function createLocalControllerProvider({ repoRoot, dsDir = null } = {}) {
  const providerId = 'local';
  const capabilities = {
    propose: { supported: true },
    message: { supported: true },
    pause: { supported: false, reason: 'local-provider-cannot-pause-execution' },
    resume: { supported: false, reason: 'local-provider-cannot-resume-execution' },
    stop: { supported: false, reason: 'local-provider-cannot-terminate-writer' },
    retry: { supported: false, reason: 'local-provider-has-no-scheduler' },
    takeover: { supported: false, reason: 'local-provider-cannot-fence-writer' },
  };
  async function rootDir() {
    const root = dsDir || await resolveDeepstackStateDirAsync(repoRoot);
    if (!root) return null;
    return path.join(root, 'controller');
  }
  return {
    id: providerId,
    kind: 'local',
    async capabilities() { return capabilities; },
    async status() {
      const root = await rootDir();
      return {
        status: root ? 'CONNECTED' : 'DISCONNECTED',
        source: 'local-repository',
        reason: root ? null : 'repository-state-dir-unavailable',
        lastSyncAt: new Date().toISOString(),
      };
    },
    async inspectTarget(target) {
      const root = dsDir || (repoRoot ? await resolveDeepstackStateDirAsync(repoRoot) : null);
      if (!root) return { exists: false, attempt: null, reason: 'repository-state-dir-unavailable' };
      return localTaskAttemptAsync(root, target.taskId);
    },
    async execute(command, { now } = {}) {
      const root = await rootDir();
      if (!root) return { state: 'rejected', reason: 'repository-state-dir-unavailable' };
      const at = nowIso(now || (() => new Date().toISOString()));
      if (command.kind === 'propose') {
        const record = {
          schema: 1,
          proposalId: command.commandId,
          taskId: command.target.taskId,
          projectId: command.target.projectId || null,
          goal: command.payload.goal,
          scope: command.payload.scope || '',
          acceptance: command.payload.acceptance || '',
          requestedBy: command.requestedBy,
          createdAt: at,
          status: 'PROPOSED_NOT_DISPATCHED',
          note: 'A proposal is not a dispatch and grants no Writer lease or authority.',
        };
        const file = path.join(root, 'proposals', `${command.commandId}.json`);
        await writeJsonAtomic(file, record);
        return {
          state: 'accepted',
          reason: 'proposal-recorded-not-dispatched',
          detail: { proposalId: command.commandId, status: record.status, path: 'controller/proposals' },
          updatedAt: at,
        };
      }
      if (command.kind === 'message') {
        const record = {
          schema: 1,
          commandId: command.commandId,
          taskId: command.target.taskId,
          attempt: command.target.attempt,
          instruction: command.payload.instruction,
          requestedBy: command.requestedBy,
          recordedAt: at,
          delivery: 'NOT_CONFIRMED',
          note: 'Recorded locally; no remote delivery is claimed.',
        };
        const file = path.join(root, 'messages', `${command.commandId}.json`);
        await writeJsonAtomic(file, record);
        return {
          state: 'accepted',
          reason: 'message-recorded-local-not-delivered',
          detail: { commandId: command.commandId, delivery: 'NOT_CONFIRMED', path: 'controller/messages' },
          updatedAt: at,
        };
      }
      // Capability gate normally declines unsupported kinds before execute.
      return { state: 'unsupported', reason: `local-provider-unsupported-${command.kind}` };
    },
    async reconcile(commandId) {
      return { state: 'unknown', reason: 'local-provider-no-async-effect', commandId };
    },
  };
}

export function createExternalControllerProvider({ providerId = 'external', transport = null } = {}) {
  const caps = {
    propose: { supported: false, reason: 'external-provider-unavailable' },
    message: { supported: false, reason: 'external-provider-unavailable' },
    pause: { supported: false, reason: 'external-provider-unavailable' },
    resume: { supported: false, reason: 'external-provider-unavailable' },
    stop: { supported: false, reason: 'external-provider-unavailable' },
    retry: { supported: false, reason: 'external-provider-unavailable' },
    takeover: { supported: false, reason: 'external-provider-unavailable' },
  };
  function has(name) {
    return Boolean(transport && typeof transport[name] === 'function');
  }
  return {
    id: providerId,
    kind: 'external',
    // Only a provider backed by an approval authority (say the isolated OPS authority) may
    // authorize stop/takeover; local approval records are requests and never authorization.
    approvalAuthority: transport?.enforcesApprovalAuthority === true,
    async capabilities() {
      if (!has('capabilities')) return caps;
      try {
        const raw = await transport.capabilities();
        if (!isPlainObject(raw)) return caps;
        const out = {};
        for (const kind of COMMAND_KINDS) {
          const entry = raw[kind];
          if (entry === true) out[kind] = { supported: true };
          else if (isPlainObject(entry) && entry.supported === true) {
            out[kind] = { supported: true, ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}) };
          } else {
            out[kind] = {
              supported: false,
              reason: (isPlainObject(entry) && typeof entry.reason === 'string' && entry.reason)
                ? entry.reason
                : 'capability-not-advertised',
            };
          }
        }
        return out;
      } catch {
        return {
          ...caps,
          propose: { supported: false, reason: 'external-capabilities-unavailable' },
        };
      }
    },
    async status() {
      if (!has('status')) {
        return { status: 'DISCONNECTED', source: 'external-provider', reason: 'status-unavailable', lastSyncAt: null };
      }
      try {
        const raw = await transport.status();
        const status = raw && ['CONNECTED', 'DISCONNECTED', 'STALE', 'UNKNOWN'].includes(raw.status) ? raw.status : 'UNKNOWN';
        return {
          status,
          source: typeof raw?.source === 'string' ? raw.source : 'external-provider',
          reason: typeof raw?.reason === 'string' ? raw.reason : null,
          lastSyncAt: typeof raw?.lastSyncAt === 'string' ? raw.lastSyncAt : null,
          ...(raw?.connectionRef ? { connectionRef: String(raw.connectionRef).slice(0, 128) } : {}),
          ...(raw?.environment ? { environment: String(raw.environment).slice(0, 64) } : {}),
        };
      } catch {
        return { status: 'UNKNOWN', source: 'external-provider', reason: 'status-error', lastSyncAt: null };
      }
    },
    async inspectTarget(target) {
      if (!has('inspectTarget')) return { exists: false, attempt: null, reason: 'inspect-unavailable' };
      try {
        const raw = await transport.inspectTarget(cloneJson(target));
        if (!isPlainObject(raw)) return { exists: false, attempt: null, reason: 'inspect-invalid' };
        return {
          exists: raw.exists === true,
          attempt: Number.isInteger(raw.attempt) ? raw.attempt : null,
          ...(typeof raw.revision === 'string' || Number.isInteger(raw.revision) ? { revision: raw.revision } : {}),
          ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
        };
      } catch (error) {
        if (error && (error.code === 'ETIMEDOUT' || error.code === 'TIMEOUT')) {
          return { exists: false, attempt: null, reason: 'inspect-timeout' };
        }
        return { exists: false, attempt: null, reason: 'inspect-error' };
      }
    },
    async execute(command, { now } = {}) {
      if (!has('execute')) return { state: 'unsupported', reason: 'external-execute-unavailable' };
      try {
        const raw = await transport.execute(cloneJson(command));
        if (!isPlainObject(raw)) return { state: 'unknown', reason: 'external-invalid-response' };
        const state = RECEIPT_STATES.includes(raw.state) && raw.state !== 'proposed' ? raw.state : 'unknown';
        return {
          state,
          reason: typeof raw.reason === 'string' ? raw.reason : null,
          detail: sanitizeDetail(raw.detail ?? null),
          terminated: raw.terminated === true,
          writerFenced: raw.writerFenced === true,
          ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
        };
      } catch (error) {
        const code = error && typeof error.code === 'string' ? error.code : '';
        if (code === 'ETIMEDOUT' || code === 'TIMEOUT' || code === 'ABORT_ERR' || error?.name === 'TimeoutError') {
          return { state: 'unknown', reason: 'timeout' };
        }
        return { state: 'unknown', reason: 'transport-error' };
      }
    },
    async remoteData() {
      if (!has('remoteData')) return null;
      try {
        const raw = await transport.remoteData();
        return isPlainObject(raw) ? raw : null;
      } catch {
        return null;
      }
    },
    async reconcile(commandId, command) {
      if (!has('reconcile')) return { state: 'unknown', reason: 'reconcile-unsupported' };
      try {
        const raw = await transport.reconcile(commandId, cloneJson(command || null));
        if (!isPlainObject(raw)) return { state: 'unknown', reason: 'reconcile-invalid-response' };
        const state = RECEIPT_STATES.includes(raw.state) && raw.state !== 'proposed' ? raw.state : 'unknown';
        return {
          state,
          reason: typeof raw.reason === 'string' ? raw.reason : null,
          detail: sanitizeDetail(raw.detail ?? null),
          terminated: raw.terminated === true,
          writerFenced: raw.writerFenced === true,
          ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
        };
      } catch (error) {
        if (error && (error.code === 'ETIMEDOUT' || error.code === 'TIMEOUT')) {
          return { state: 'unknown', reason: 'reconcile-timeout' };
        }
        return { state: 'unknown', reason: 'reconcile-error' };
      }
    },
  };
}

function receiptBase(command, identity, provider, at) {
  return {
    schema: 1,
    commandId: command.commandId,
    kind: command.kind,
    target: command.target,
    payload: command.payload,
    expected: command.expected,
    approvalId: command.approvalId ?? null,
    commandFingerprint: commandFingerprint(command),
    provider: { id: provider.id, kind: provider.kind },
    requestedBy: cloneJson(identity),
    state: 'proposed',
    reason: null,
    detail: null,
    stages: {
      submitted: true, submittedAt: at,
      accepted: false, acceptedAt: null,
      delivered: false, deliveredAt: null,
      effected: false, effectedAt: null,
    },
    history: [{ state: 'proposed', at, reason: null }],
    reconcileAttempts: 0,
    createdAt: at,
    updatedAt: at,
  };
}

function applyStage(stages, state, at) {
  const next = { ...stages };
  if (state === 'accepted') {
    next.accepted = true;
    if (!next.acceptedAt) next.acceptedAt = at;
  }
  if (state === 'delivered') {
    next.accepted = true;
    next.delivered = true;
    if (!next.acceptedAt) next.acceptedAt = at;
    if (!next.deliveredAt) next.deliveredAt = at;
  }
  if (state === 'effected') {
    next.accepted = true;
    next.delivered = true;
    next.effected = true;
    if (!next.acceptedAt) next.acceptedAt = at;
    if (!next.deliveredAt) next.deliveredAt = at;
    if (!next.effectedAt) next.effectedAt = at;
  }
  return next;
}

function pushHistory(receipt, state, at, reason) {
  const last = receipt.history[receipt.history.length - 1];
  if (last && last.state === state && last.reason === (reason ?? null)) return;
  receipt.history.push({ state, at, reason: reason ?? null });
  receipt.state = state;
  receipt.reason = reason ?? null;
  receipt.updatedAt = at;
  if (state === 'accepted' || state === 'delivered' || state === 'effected' || state === 'rejected' || state === 'unsupported') {
    receipt.stages = applyStage(receipt.stages, state, at);
  }
}

export function createControllerSdk({
  provider,
  identity,
  storeDir,
  now = () => new Date().toISOString(),
  lockTimeoutMs = DEFAULT_COMMAND_LOCK_TIMEOUT_MS,
} = {}) {
  if (!provider || typeof provider !== 'object' || typeof provider.execute !== 'function') {
    throw new Error('controller-sdk: provider with execute() is required');
  }
  if (typeof storeDir !== 'string' || !storeDir.trim()) {
    throw new Error('controller-sdk: storeDir is required');
  }
  const root = path.resolve(storeDir);
  const commandsDir = path.join(root, 'commands');
  const approvalsDir = path.join(root, 'approvals');
  const locksDir = path.join(root, 'locks');
  const commandLockTimeoutMs = Number.isFinite(lockTimeoutMs) && lockTimeoutMs >= 0
    ? lockTimeoutMs : DEFAULT_COMMAND_LOCK_TIMEOUT_MS;

  function fileFor(id) {
    const safe = safeName(id);
    if (!safe) return null;
    return path.join(commandsDir, `${safe}.json`);
  }

  async function readCommandRecord(commandId) {
    const file = fileFor(commandId);
    if (!file) return null;
    const record = await readJsonOrNull(file);
    if (!record || !isPlainObject(record) || !isPlainObject(record.receipt)) return null;
    return record;
  }

  async function persistCommandRecord(command, receipt) {
    const file = fileFor(command.commandId);
    await writeJsonAtomic(file, { schema: 1, command, receipt });
  }

  async function readApproval(approvalId) {
    const safe = safeName(approvalId);
    if (!safe) return null;
    return readJsonOrNull(path.join(approvalsDir, `${safe}.json`));
  }

  async function readAllRecords() {
    const entries = await listDirSafe(commandsDir);
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const record = await readJsonOrNull(path.join(commandsDir, entry.name));
      if (record && isPlainObject(record) && isPlainObject(record.receipt) && isPlainObject(record.command)) {
        records.push(record);
      }
    }
    records.sort((a, b) => {
      const at = String(a.receipt.updatedAt || a.receipt.createdAt || '');
      const bt = String(b.receipt.updatedAt || b.receipt.createdAt || '');
      if (at !== bt) return bt.localeCompare(at);
      return String(a.receipt.commandId).localeCompare(String(b.receipt.commandId));
    });
    return records;
  }

  async function capabilities() {
    try {
      const raw = await provider.capabilities?.();
      if (!isPlainObject(raw)) return {};
      const out = {};
      for (const kind of COMMAND_KINDS) {
        const entry = raw[kind];
        if (entry === true || (isPlainObject(entry) && entry.supported === true)) out[kind] = { supported: true, reason: null };
        else out[kind] = { supported: false, reason: isPlainObject(entry) && entry.reason ? String(entry.reason) : 'capability-unavailable' };
      }
      return out;
    } catch {
      return {};
    }
  }

  function identityErrorReceipt(commandId, reason, at) {
    return {
      schema: 1,
      commandId: typeof commandId === 'string' ? commandId : null,
      kind: null,
      state: 'rejected',
      reason,
      provider: { id: provider.id, kind: provider.kind },
      stages: { submittedAt: null, acceptedAt: null, deliveredAt: null, effectedAt: null },
      history: [{ state: 'rejected', at, reason }],
      reconcileAttempts: 0,
      createdAt: at,
      updatedAt: at,
    };
  }

  function replayConflict(commandId, at) {
    const rejected = identityErrorReceipt(commandId, 'idempotency-conflict', at);
    return { ok: false, commandId, receipt: rejected, replayed: false };
  }

  function replayExistingReadOnly(existing, fp, commandId, at) {
    if (existing.receipt.commandFingerprint !== fp) return replayConflict(commandId, at);
    return {
      ok: existing.receipt.state !== 'rejected' && existing.receipt.state !== 'unsupported',
      commandId,
      receipt: existing.receipt,
      replayed: true,
    };
  }

  async function replayExisting(existing, fp, commandId, at) {
    if (existing.receipt.commandFingerprint !== fp) return replayConflict(commandId, at);
    if (existing.receipt.state === 'proposed') {
      // Holder died after the initial record was persisted and before the final receipt was
      // committed: the side effect may or may not have happened. Never re-execute; reconcile.
      const receipt = existing.receipt;
      pushHistory(receipt, 'unknown', at, 'in-flight-interrupted');
      await persistCommandRecord(existing.command, receipt);
      return { ok: true, commandId, receipt, replayed: true, interrupted: true };
    }
    return replayExistingReadOnly(existing, fp, commandId, at);
  }

  async function submit(input = {}) {
    const at = nowIso(now);
    const ident = normalizeControllerIdentity(identity);
    if (!ident.ok) {
      const rejected = identityErrorReceipt(input?.commandId, ident.reason, at);
      return { ok: false, commandId: rejected.commandId, receipt: rejected, replayed: false };
    }
    const validated = validateControllerCommand(input);
    if (!validated.ok) {
      const rejected = identityErrorReceipt(input?.commandId, validated.reason, at);
      return { ok: false, commandId: rejected.commandId, receipt: rejected, replayed: false };
    }
    const command = { ...validated.command, requestedBy: ident.identity };
    const fp = commandFingerprint(command);
    const lock = await acquireFileLock(locksDir, command.commandId, commandLockTimeoutMs);
    if (!lock.ok) {
      const existing = await readCommandRecord(command.commandId);
      if (existing) return replayExistingReadOnly(existing, fp, command.commandId, at);
      const rejected = identityErrorReceipt(command.commandId, lock.reason, at);
      return { ok: false, commandId: command.commandId, receipt: rejected, replayed: false };
    }
    try {
      const existing = await readCommandRecord(command.commandId);
      if (existing) return await replayExisting(existing, fp, command.commandId, at);
    const receipt = receiptBase(command, ident.identity, provider, at);
    const caps = await capabilities();
    const cap = caps[command.kind];
    if (!cap || !cap.supported) {
      pushHistory(receipt, 'unsupported', at, cap?.reason || 'capability-unsupported');
      await persistCommandRecord(command, receipt);
      return { ok: false, commandId: command.commandId, receipt, replayed: false };
    }
    if (APPROVAL_REQUIRED_KINDS.has(command.kind)) {
      if (!command.approvalId) {
        pushHistory(receipt, 'rejected', at, 'approval-required');
        await persistCommandRecord(command, receipt);
        return { ok: false, commandId: command.commandId, receipt, replayed: false };
      }
      // Local approval records are only requests/operation records. A locally declared
      // approvedBy or status:"approved" is never sufficient; the provider must be an authority.
      const localRequest = await readApproval(command.approvalId);
      if (localRequest) {
        const mismatch = localRequest.action !== command.kind
          || String(localRequest.taskId) !== command.target.taskId
          || (localRequest.attempt !== undefined && localRequest.attempt !== null && localRequest.attempt !== command.target.attempt);
        if (mismatch) {
          pushHistory(receipt, 'rejected', at, 'approval-invalid');
          await persistCommandRecord(command, receipt);
          return { ok: false, commandId: command.commandId, receipt, replayed: false };
        }
        if (localRequest.revoked === true) {
          pushHistory(receipt, 'rejected', at, 'approval-revoked');
          await persistCommandRecord(command, receipt);
          return { ok: false, commandId: command.commandId, receipt, replayed: false };
        }
        if (typeof localRequest.expiresAt === 'string' && Date.parse(localRequest.expiresAt) <= Date.parse(at)) {
          pushHistory(receipt, 'rejected', at, 'approval-expired');
          await persistCommandRecord(command, receipt);
          return { ok: false, commandId: command.commandId, receipt, replayed: false };
        }
        if (localRequest.consumedBy && localRequest.consumedBy !== command.commandId) {
          pushHistory(receipt, 'rejected', at, 'approval-consumed');
          await persistCommandRecord(command, receipt);
          return { ok: false, commandId: command.commandId, receipt, replayed: false };
        }
      }
      if (provider.approvalAuthority !== true) {
        pushHistory(receipt, 'rejected', at, 'approval-authority-required');
        await persistCommandRecord(command, receipt);
        return { ok: false, commandId: command.commandId, receipt, replayed: false };
      }
    }
    if (command.kind !== 'propose' && typeof provider.inspectTarget === 'function') {
      let inspected = null;
      try {
        inspected = await provider.inspectTarget(cloneJson(command.target));
      } catch {
        inspected = { exists: false, attempt: null, reason: 'inspect-error' };
      }
      if (!inspected || inspected.exists !== true) {
        pushHistory(receipt, 'rejected', at, inspected?.reason || 'stale-target');
        await persistCommandRecord(command, receipt);
        return { ok: false, commandId: command.commandId, receipt, replayed: false };
      }
      if (inspected.attempt !== command.target.attempt
        || (command.expected.attempt !== null && command.expected.attempt !== inspected.attempt)) {
        pushHistory(receipt, 'rejected', at, 'stale-attempt');
        receipt.detail = { expectedAttempt: command.target.attempt, currentAttempt: inspected.attempt };
        await persistCommandRecord(command, receipt);
        return { ok: false, commandId: command.commandId, receipt, replayed: false };
      }
      const expectedRevision = command.expected.revision;
      if (expectedRevision !== undefined && expectedRevision !== null) {
        const currentRevision = inspected.revision === undefined ? null : inspected.revision;
        if (currentRevision === null || String(currentRevision) !== String(expectedRevision)) {
          pushHistory(receipt, 'rejected', at, 'stale-revision');
          receipt.detail = { expectedRevision, currentRevision };
          await persistCommandRecord(command, receipt);
          return { ok: false, commandId: command.commandId, receipt, replayed: false };
        }
      }
    }
    await persistCommandRecord(command, receipt);
    let result;
    try {
      result = await provider.execute(cloneJson(command), { now });
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : '';
      if (code === 'ETIMEDOUT' || code === 'TIMEOUT' || code === 'ABORT_ERR' || error?.name === 'TimeoutError') {
        result = { state: 'unknown', reason: 'timeout' };
      } else {
        result = { state: 'unknown', reason: 'provider-error' };
      }
    }
    const nowAt = nowIso(now);
    let state = isPlainObject(result) && RECEIPT_STATES.includes(result.state) ? result.state : 'unknown';
    let reason = typeof result?.reason === 'string' ? result.reason : null;
    if (state === 'proposed' || state === 'unknown') {
      state = 'unknown';
      reason = reason || 'outcome-unknown';
    }
    if (state === 'effected' && (command.kind === 'stop' || command.kind === 'takeover')) {
      const terminated = result?.terminated === true;
      const fenced = result?.writerFenced === true;
      if (!terminated || (command.kind === 'takeover' && !fenced)) {
        state = 'unknown';
        reason = 'effect-unverified';
        receipt.detail = {
          reportedState: 'effected',
          terminated,
          writerFenced: fenced,
          required: command.kind === 'takeover' ? ['terminated', 'writerFenced'] : ['terminated'],
        };
      }
    }
    if (!['unknown'].includes(state) && result && typeof result.detail !== 'undefined' && receipt.detail === null) {
      receipt.detail = sanitizeDetail(result.detail);
    }
    pushHistory(receipt, state, result?.updatedAt && typeof result.updatedAt === 'string' ? result.updatedAt : nowAt, reason);
    await persistCommandRecord(command, receipt);
    return {
      ok: state !== 'rejected' && state !== 'unsupported',
      commandId: command.commandId,
      receipt,
      replayed: false,
    };
    } finally {
      await releaseFileLock(lock);
    }
  }

  async function getReceipt(commandId) {
    const record = await readCommandRecord(commandId);
    return record ? record.receipt : null;
  }

  async function listReceipts({ limit = 50, cursor = null } = {}) {
    const capped = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 50, 100));
    const offset = Math.max(0, Number.isInteger(Number(cursor)) ? Number(cursor) : 0);
    const records = await readAllRecords();
    const slice = records.slice(offset, offset + capped);
    const nextOffset = offset + slice.length;
    return {
      schema: 1,
      items: slice.map((record) => record.receipt),
      total: records.length,
      nextCursor: nextOffset < records.length ? String(nextOffset) : null,
    };
  }

  async function listEvents({ limit = 100, cursor = null } = {}) {
    const capped = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 100, 200));
    const offset = Math.max(0, Number.isInteger(Number(cursor)) ? Number(cursor) : 0);
    const records = await readAllRecords();
    const events = [];
    for (const record of records) {
      const history = Array.isArray(record.receipt.history) ? record.receipt.history : [];
      history.forEach((entry, index) => {
        events.push({
          eventId: `${record.receipt.commandId}:${index}`,
          commandId: record.receipt.commandId,
          kind: record.receipt.kind,
          state: entry.state,
          reason: entry.reason ?? null,
          at: entry.at || record.receipt.createdAt || null,
        });
      });
    }
    events.sort((a, b) => {
      const at = String(a.at || '');
      const bt = String(b.at || '');
      if (at !== bt) return at.localeCompare(bt);
      return a.eventId.localeCompare(b.eventId);
    });
    const slice = events.slice(offset, offset + capped);
    const nextOffset = offset + slice.length;
    return {
      schema: 1,
      items: slice,
      total: events.length,
      nextCursor: nextOffset < events.length ? String(nextOffset) : null,
    };
  }

  async function recordApproval(input = {}) {
    const at = nowIso(now);
    const ident = normalizeControllerIdentity(identity);
    if (!ident.ok) return { ok: false, reason: ident.reason, approval: null };
    if (!isPlainObject(input)) return { ok: false, reason: 'invalid-approval', approval: null };
    const approvalId = typeof input.approvalId === 'string' ? input.approvalId : '';
    if (!ID_RE.test(approvalId)) return { ok: false, reason: 'invalid-approval-id', approval: null };
    if (!APPROVAL_REQUIRED_KINDS.has(input.action)) return { ok: false, reason: 'approval-action-invalid', approval: null };
    if (!isPlainObject(input.target) || typeof input.target.taskId !== 'string' || !TASK_ID_RE.test(input.target.taskId)) {
      return { ok: false, reason: 'invalid-target', approval: null };
    }
    if (!isPlainObject(input.target) || !Number.isInteger(input.target.attempt) || input.target.attempt < 1) {
      return { ok: false, reason: 'attempt-required', approval: null };
    }
    const existing = await readApproval(approvalId);
    if (existing) {
      const same = existing.action === input.action
        && existing.taskId === input.target.taskId
        && existing.attempt === input.target.attempt
        && existing.requestedBy?.clientId === ident.identity.clientId
        && existing.requestedBy?.hostId === ident.identity.hostId;
      if (!same) return { ok: false, reason: 'approval-id-conflict', approval: null };
      return { ok: true, approval: existing, replayed: true, authoritative: false };
    }
    // Model/caller supplied approvedBy is an unverified claim, recorded only as context.
    const claimedApprovedBy = typeof input.approvedBy === 'string' && input.approvedBy.trim()
      ? input.approvedBy.trim().slice(0, 128) : null;
    const approval = {
      schema: 1,
      approvalId,
      action: input.action,
      taskId: input.target.taskId,
      attempt: input.target.attempt,
      status: 'requested',
      approvedBy: null,
      claimedApprovedBy,
      authority: null,
      requestedBy: ident.identity,
      scope: typeof input.scope === 'string' ? input.scope.slice(0, 500) : `${input.action}:${input.target.taskId}:${input.target.attempt}`,
      createdAt: at,
    };
    await writeJsonAtomic(path.join(approvalsDir, `${approvalId}.json`), approval);
    return { ok: true, approval, replayed: false, authoritative: false };
  }

  async function listApprovals({ limit = 50 } = {}) {
    const capped = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 50, 100));
    const entries = await listDirSafe(approvalsDir);
    const approvals = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const approval = await readJsonOrNull(path.join(approvalsDir, entry.name));
      if (approval && isPlainObject(approval)) approvals.push(approval);
    }
    approvals.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || String(a.approvalId).localeCompare(String(b.approvalId)));
    return { schema: 1, items: approvals.slice(0, capped), total: approvals.length };
  }

  async function reconcile(commandId) {
    const at = nowIso(now);
    const ident = normalizeControllerIdentity(identity);
    if (!ident.ok) {
      return { ok: false, commandId: typeof commandId === 'string' ? commandId : null, receipt: null, reconciled: false, reason: ident.reason };
    }
    const safe = safeName(commandId);
    if (!safe) {
      return { ok: false, commandId, receipt: null, reconciled: false, reason: 'unknown-command' };
    }
    const lock = await acquireFileLock(locksDir, safe, commandLockTimeoutMs);
    if (!lock.ok) {
      const existing = await readCommandRecord(safe);
      return { ok: false, commandId, receipt: existing ? existing.receipt : null, reconciled: false, reason: lock.reason };
    }
    try {
      const record = await readCommandRecord(commandId);
      if (!record) {
        return { ok: false, commandId, receipt: null, reconciled: false, reason: 'unknown-command' };
      }
      const receipt = record.receipt;
      if (receipt.state === 'proposed') {
        // Interrupted in-flight command from a dead process: move to unknown before reconciling.
        pushHistory(receipt, 'unknown', at, 'in-flight-interrupted');
      } else if (receipt.state !== 'unknown') {
        return { ok: true, commandId, receipt, reconciled: false, reason: 'not-unknown' };
      }
      receipt.reconcileAttempts = (Number.isInteger(receipt.reconcileAttempts) ? receipt.reconcileAttempts : 0) + 1;
      let result = null;
      try {
        result = await (provider.reconcile ? provider.reconcile(commandId, cloneJson(record.command)) : Promise.resolve(null));
      } catch {
        result = { state: 'unknown', reason: 'reconcile-error' };
      }
      let state = isPlainObject(result) && RECEIPT_STATES.includes(result.state) ? result.state : 'unknown';
      let reason = typeof result?.reason === 'string' ? result.reason : null;
      if (state === 'proposed' || state === 'unknown') {
        state = 'unknown';
        reason = reason || 'still-unknown';
        pushHistory(receipt, 'unknown', at, reason);
        receipt.updatedAt = at;
        receipt.history[receipt.history.length - 1].reconcile = true;
        await persistCommandRecord(record.command, receipt);
        return { ok: true, commandId, receipt, reconciled: false, reason };
      }
      if (state === 'effected' && (record.command.kind === 'stop' || record.command.kind === 'takeover')) {
        const terminated = result?.terminated === true;
        const fenced = result?.writerFenced === true;
        if (!terminated || (record.command.kind === 'takeover' && !fenced)) {
          pushHistory(receipt, 'unknown', at, 'effect-unverified');
          await persistCommandRecord(record.command, receipt);
          return { ok: true, commandId, receipt, reconciled: false, reason: 'effect-unverified' };
        }
      }
      if (result && typeof result.detail !== 'undefined') receipt.detail = sanitizeDetail(result.detail);
      pushHistory(receipt, state, at, reason);
      await persistCommandRecord(record.command, receipt);
      return {
        ok: state !== 'rejected' && state !== 'unsupported',
        commandId,
        receipt,
        reconciled: true,
        reason: reason || null,
      };
    } finally {
      await releaseFileLock(lock);
    }
  }

  async function snapshot({ receiptLimit = 20, eventLimit = 30 } = {}) {
    const [caps, providerStatus, receiptsPage, approvalsPage, remoteData] = await Promise.all([
      capabilities(),
      Promise.resolve(provider.status ? provider.status() : { status: 'UNKNOWN', source: provider.kind, lastSyncAt: null }),
      listReceipts({ limit: receiptLimit }),
      listApprovals({ limit: 20 }),
      Promise.resolve(typeof provider.remoteData === 'function' ? provider.remoteData() : null).catch(() => null),
    ]);
    const safeStatus = isPlainObject(providerStatus) ? providerStatus : { status: 'UNKNOWN', lastSyncAt: null };
    return {
      schema: 1,
      provider: {
        id: provider.id || 'unknown',
        kind: provider.kind || 'unknown',
        ...safeStatus,
      },
      identity: normalizeControllerIdentity(identity).ok ? normalizeControllerIdentity(identity).identity : null,
      capabilities: caps,
      receipts: receiptsPage.items,
      receiptsTotal: receiptsPage.total,
      approvals: approvalsPage.items,
      ...(isPlainObject(remoteData) ? { remoteData } : {}),
      capturedAt: nowIso(now),
    };
  }

  return {
    provider: { id: provider.id, kind: provider.kind },
    identity: normalizeControllerIdentity(identity).ok ? normalizeControllerIdentity(identity).identity : null,
    capabilities,
    submit,
    submitCommand: submit,
    getReceipt,
    listReceipts,
    listEvents,
    recordApproval,
    listApprovals,
    reconcile,
    snapshot,
  };
}
