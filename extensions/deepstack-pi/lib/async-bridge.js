/**
 * Async subprocess governance bridge for DeepStack's Pi Extension.
 *
 * Guarantees (D2-D, D2-R1, R12-07, R12-10, R12-11, R12-12):
 * - Zero spawnSync, zero exec/execSync, zero Atomics.wait, zero fs.*Sync, zero module globals.
 * - Fixed, trusted entrypoints under deepstackRoot with strict argument allowlists and shell:false.
 * - Minimal allowlisted child env; never reads global DEEPSTACK_WRITER_TOKEN or PI_WEB_PASSWORD.
 * - Cross-platform process-group termination + descendant stdio hang detection + per-session drain fences.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
let flagSchemaMod = null;
try {
  flagSchemaMod = await import(new URL('../../../lib/flag-schema.mjs', import.meta.url).href);
} catch {
  flagSchemaMod = null;
}
const ENVELOPE_OPS = flagSchemaMod?.ENVELOPE_OPS || {};
const FORBIDDEN_PLAN_FLAGS = flagSchemaMod?.FORBIDDEN_PLAN_FLAGS || [];
const LEASE_OPS = flagSchemaMod?.LEASE_OPS || {};

const ALLOWED_INHERITED_ENV_KEYS = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT', 'TMPDIR',
  'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'NODE_EXTRA_CA_CERTS',
];

const ALLOWED_SCRIPTS = Object.freeze({
  writerLease: 'scripts/writer-lease.mjs',
  taskEnvelope: 'scripts/task-envelope.mjs',
  stagedCheck: 'scripts/staged-check.mjs',
  governanceBatch: 'scripts/governance-batch.mjs',
});

const ALLOWED_GIT_SUBCOMMANDS = new Set(['rev-parse', 'check-attr', 'hash-object', 'ls-tree']);
const ALLOWED_PLAN_KEYS = new Set(['taskId', 'steps']);
const ALLOWED_STEP_KEYS = new Set(['op', 'flags']);
export const READONLY_BATCH_OPS = new Set(['envelope-verify', 'envelope-show']);
export const MAX_PLAN_BYTES = 64 * 1024;
const MAX_PLAN_STEPS = 64;
const EVENT_FILE_RE = /^([0-9]+)\.(dispatched|claimed|suspended|resumed|terminal|transfer|verified|reviewed|escalated)\.json$/;

function makeSpawnResult({
  ok = false,
  status = 'UNKNOWN',
  reason = null,
  error = undefined,
  errorCode = null,
  exitCode = null,
  signal = undefined,
  stdout = '',
  stderr = '',
  truncated = false,
  timedOut = false,
  aborted = false,
  terminationUnverified = false,
} = {}) {
  return {
    ok,
    status,
    ...(reason ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(errorCode ? { errorCode } : {}),
    exitCode,
    ...(signal !== undefined ? { signal } : {}),
    stdout,
    stderr,
    truncated,
    timedOut,
    aborted,
    ...(terminationUnverified ? { terminationUnverified: true } : {}),
  };
}

function makeScriptResult({
  ok = false,
  status = 'UNKNOWN',
  reason = undefined,
  error = undefined,
  exitCode = null,
  payload = null,
  stdoutPreview = undefined,
  stderr = '',
  truncated = false,
  timedOut = false,
  aborted = false,
  terminationUnverified = false,
} = {}) {
  return {
    ok,
    status,
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
    exitCode,
    payload,
    ...(stdoutPreview !== undefined ? { stdoutPreview } : {}),
    stderr,
    truncated,
    timedOut,
    aborted,
    ...(terminationUnverified ? { terminationUnverified: true } : {}),
  };
}

export function buildMinimalChildEnv(extraEnv = {}, sourceEnv = process.env) {
  const env = {};
  for (const key of ALLOWED_INHERITED_ENV_KEYS) {
    if (typeof sourceEnv[key] === 'string' && sourceEnv[key].length > 0) {
      env[key] = sourceEnv[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value !== 'string' || !value) continue;
      if (/^GIT_/i.test(key) && key !== 'GIT_TERMINAL_PROMPT') continue;
      if (key === 'PI_WEB_PASSWORD') continue;
      env[key] = value;
    }
  }
  return env;
}

function checkScalarFlag(schema, raw, ctxLabel) {
  if (schema.type === 'string[]') {
    return (raw.length > 0 && raw.every((item) => typeof item === 'string')) ? null : `${ctxLabel} must be non-empty string[]`;
  }
  if (raw.length !== 1) return `${ctxLabel} does not accept array`;
  const val = raw[0];
  if (schema.switch) return (val === true || val === 'true') ? null : `${ctxLabel} switch must be true`;
  if (schema.type === 'number') {
    const n = typeof val === 'number' ? val : (typeof val === 'string' ? Number(val) : Number.NaN);
    return Number.isSafeInteger(n) ? null : `${ctxLabel} must be safe integer`;
  }
  if (schema.type === 'boolean') {
    return [true, false, 'true', 'false'].includes(val) ? null : `${ctxLabel} must be boolean`;
  }
  return typeof val === 'string' ? null : `${ctxLabel} must be string`;
}

export function validateBatchPlan(plan) {
  if (!flagSchemaMod) return { ok: false, error: 'core-flag-schema-missing' };
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { ok: false, error: 'plan must be a JSON object' };
  const badTopKey = Object.keys(plan).find((k) => !ALLOWED_PLAN_KEYS.has(k));
  if (badTopKey) return { ok: false, error: `disallowed top-level plan field: ${badTopKey}` };
  try {
    if (Buffer.byteLength(JSON.stringify(plan), 'utf8') > MAX_PLAN_BYTES) {
      return { ok: false, error: `plan exceeds ${MAX_PLAN_BYTES} byte limit` };
    }
  } catch (error) {
    return { ok: false, error: `plan cannot be serialized: ${error.message}` };
  }
  if (plan.taskId !== undefined && (typeof plan.taskId !== 'string' || !plan.taskId.trim())) {
    return { ok: false, error: 'plan.taskId must be a non-empty string when declared' };
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) return { ok: false, error: 'plan.steps must be a non-empty array' };
  if (plan.steps.length > MAX_PLAN_STEPS) return { ok: false, error: `plan.steps exceeds limit (${MAX_PLAN_STEPS})` };

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step)) return { ok: false, error: `step[${i}] must be an object` };
    const badStepKey = Object.keys(step).find((k) => !ALLOWED_STEP_KEYS.has(k));
    if (badStepKey) return { ok: false, error: `step[${i}] disallowed field: ${badStepKey}` };
    const op = step.op;
    if (typeof op !== 'string') return { ok: false, error: `step[${i}] missing op` };
    const table = Object.hasOwn(ENVELOPE_OPS, op) ? ENVELOPE_OPS[op] : (Object.hasOwn(LEASE_OPS, op) ? LEASE_OPS[op] : null);
    if (!table) return { ok: false, error: `step[${i}] disallowed or unknown op: ${op}` };
    const flags = step.flags === undefined ? {} : step.flags;
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return { ok: false, error: `step[${i}] flags must be an object` };
    for (const [name, value] of Object.entries(flags)) {
      if (FORBIDDEN_PLAN_FLAGS.includes(name.toLowerCase().replace(/[-_]/g, ''))) {
        return { ok: false, error: `step[${i}] forbidden flag: --${name}` };
      }
      const schema = Object.hasOwn(table.flags, name) ? table.flags[name] : null;
      if (!schema) return { ok: false, error: `step[${i}] unknown flag for ${op}: --${name}` };
      const err = checkScalarFlag(schema, Array.isArray(value) ? value : [value], `step[${i}] --${name}`);
      if (err) return { ok: false, error: err };
    }
  }
  return { ok: true };
}

export function isReadOnlyBatchPlan(plan) {
  return Boolean(
    plan
    && Array.isArray(plan.steps)
    && plan.steps.length > 0
    && plan.steps.every((step) => step && typeof step.op === 'string' && READONLY_BATCH_OPS.has(step.op)),
  );
}

export function inspectBatchPlanClaims(plan, currentSessionId = null) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  let mutating = false;
  let hasReviewStep = false;
  let selfSessionReview = false;
  const declaredReviewerSessionIds = [];

  for (const step of steps) {
    if (!step || typeof step.op !== 'string') continue;
    if (!READONLY_BATCH_OPS.has(step.op)) mutating = true;
    if (step.op === 'envelope-record-review') {
      hasReviewStep = true;
      const revSid = step.flags?.['reviewer-session-id'];
      const execSid = step.flags?.['executor-session-id'];
      if (typeof revSid === 'string' && revSid.trim()) {
        declaredReviewerSessionIds.push(revSid.trim());
        if (currentSessionId && revSid.trim() === currentSessionId) selfSessionReview = true;
        if (typeof execSid === 'string' && revSid.trim() === execSid.trim()) selfSessionReview = true;
      }
    }
  }
  return { mutating, hasReviewStep, selfSessionReview, declaredReviewerSessionIds };
}

function validateGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  let idx = 0;
  if (args[0] === '-C') {
    if (typeof args[1] !== 'string' || !args[1]) return false;
    idx = 2;
  }
  const subcommand = args[idx];
  if (typeof subcommand !== 'string' || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return false;
  }
  for (const arg of args) {
    if (typeof arg !== 'string') return false;
    if (arg === '-c' || arg.startsWith('--git-dir') || arg.startsWith('--work-tree') || arg.startsWith('--upload-pack')) {
      return false;
    }
  }
  return true;
}

export function classifyGitFailure(res) {
  if (!res) return 'git-query-failed';
  if (res.reason === 'executable-not-found') return 'git-not-found';
  if (res.timedOut || res.reason === 'timeout' || res.reason === 'timeout-unverified-stop') return 'git-timeout';
  if (res.aborted || res.reason === 'aborted' || res.reason === 'aborted-unverified-stop') return 'git-aborted';
  if (res.reason === 'bridge-draining' || res.reason === 'session-draining') return 'bridge-draining';
  if (res.reason === 'descendant-stdio-open' || res.reason === 'termination-unverified') return 'git-termination-unverified';
  if (res.reason === 'spawn-error') {
    if (res.errorCode === 'EACCES' || res.errorCode === 'EPERM') return 'git-permission-denied';
    if (res.errorCode === 'ENOENT' || res.errorCode === 'ENOTDIR') return 'workspace-unavailable';
    return 'git-spawn-error';
  }
  const stderr = String(res.stderr || '');
  if (/dubious ownership|permission denied|unable to read|operation not permitted|eacces|eperm/i.test(stderr)) {
    return 'git-permission-denied';
  }
  if (/cannot change to|no such file or directory|not a directory/i.test(stderr)) {
    return 'workspace-unavailable';
  }
  if (res.exitCode === 128 && /not a git repository/i.test(stderr)) {
    if (/not a git repository:\s+\S/i.test(stderr)) return 'git-invalid-repo';
    return 'not-a-git-repo';
  }
  if (/bad config|not a valid|corrupt|unable to parse|fatal:/i.test(stderr)) {
    return 'git-invalid-repo';
  }
  return 'git-query-failed';
}

function killProcessTreeAsync(child, signalName = 'SIGTERM') {
  if (!child || !Number.isInteger(child.pid)) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.unref?.();
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try {
    process.kill(-child.pid, signalName);
  } catch {
    try { child.kill(signalName); } catch { /* already gone */ }
  }
}

export function createAsyncBridge({
  deepstackRoot,
  defaultTimeoutMs = 15_000,
  maxOutputBytes = 256 * 1024,
  nodePath = process.execPath,
  gitExecutable = 'git',
  sourceEnv = process.env,
} = {}) {
  if (!deepstackRoot || typeof deepstackRoot !== 'string') {
    throw new Error('createAsyncBridge requires deepstackRoot');
  }
  const resolvedRoot = path.resolve(deepstackRoot);
  const activeChildren = new Map();
  const drainingSessions = new Set();
  const unverifiedTerminations = [];
  let draining = false;

  async function spawnBounded(executable, args, {
    cwd,
    extraEnv = {},
    timeoutMs = defaultTimeoutMs,
    signal = undefined,
    maxBytes = maxOutputBytes,
    sessionId = null,
  } = {}) {
    if (draining) {
      return makeSpawnResult({ status: 'BLOCKED', reason: 'bridge-draining' });
    }
    if (sessionId && drainingSessions.has(sessionId)) {
      return makeSpawnResult({ status: 'BLOCKED', reason: 'session-draining' });
    }
    if (signal?.aborted) {
      return makeSpawnResult({ status: 'UNKNOWN', reason: 'aborted', aborted: true });
    }

    const env = buildMinimalChildEnv(extraEnv, sourceEnv);

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(executable, args, {
          cwd: cwd || resolvedRoot,
          env,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolve(makeSpawnResult({
          status: 'UNKNOWN',
          reason: error.code === 'ENOENT' ? 'executable-not-found' : 'spawn-error',
          error: error.message,
          errorCode: error.code || null,
        }));
        return;
      }

      activeChildren.set(child, { sessionId: sessionId || null });
      const stdoutChunks = [];
      const stderrChunks = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let descendantStdioHang = false;
      let spawnErr = null;
      let settled = false;
      let killTimer = null;
      let forceKillTimer = null;
      let settleGraceTimer = null;
      let postExitTimer = null;

      const destroyStreams = () => {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
      };

      const cleanup = () => {
        activeChildren.delete(child);
        if (killTimer) clearTimeout(killTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (settleGraceTimer) clearTimeout(settleGraceTimer);
        if (postExitTimer) clearTimeout(postExitTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const settleWith = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const terminateChild = () => {
        if (settled) return;
        killProcessTreeAsync(child, 'SIGTERM');
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            if (!settled) killProcessTreeAsync(child, 'SIGKILL');
          }, 200);
          forceKillTimer.unref?.();
        }
        if (!settleGraceTimer) {
          settleGraceTimer = setTimeout(() => {
            if (settled) return;
            unverifiedTerminations.push({ sessionId: sessionId || null, pid: child.pid ?? null });
            destroyStreams();
            const reason = timedOut
              ? 'timeout-unverified-stop'
              : aborted
                ? 'aborted-unverified-stop'
                : descendantStdioHang
                  ? 'descendant-stdio-open'
                  : 'termination-unverified';
            settleWith(makeSpawnResult({
              status: 'UNKNOWN',
              reason,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              truncated,
              timedOut,
              aborted,
              terminationUnverified: true,
            }));
          }, 500);
          settleGraceTimer.unref?.();
        }
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        killTimer = setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, timeoutMs);
        killTimer.unref?.();
      }

      const handleChunk = (bucket, chunk) => {
        if (truncated) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (totalBytes + buf.length > maxBytes) {
          const remaining = Math.max(0, maxBytes - totalBytes);
          if (remaining > 0) bucket.push(buf.subarray(0, remaining));
          totalBytes = maxBytes;
          truncated = true;
          terminateChild();
          return;
        }
        totalBytes += buf.length;
        bucket.push(buf);
      };

      child.stdout?.on('data', (chunk) => handleChunk(stdoutChunks, chunk));
      child.stderr?.on('data', (chunk) => handleChunk(stderrChunks, chunk));

      child.on('error', (error) => {
        spawnErr = error;
      });

      // If the direct child exited but a grandchild inherited stdout/stderr, pipes keep `close`
      // blocked indefinitely: tear down the process group and report honestly instead of hanging.
      child.on('exit', () => {
        if (settled || postExitTimer) return;
        postExitTimer = setTimeout(() => {
          if (settled) return;
          descendantStdioHang = true;
          killProcessTreeAsync(child, 'SIGKILL');
          if (settleGraceTimer) clearTimeout(settleGraceTimer);
          settleGraceTimer = setTimeout(() => {
            if (settled) return;
            unverifiedTerminations.push({ sessionId: sessionId || null, pid: child.pid ?? null });
            destroyStreams();
            settleWith(makeSpawnResult({
              status: 'UNKNOWN',
              reason: 'descendant-stdio-open',
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              truncated,
              timedOut,
              aborted,
              terminationUnverified: true,
            }));
          }, 150);
          settleGraceTimer.unref?.();
        }, 250);
        postExitTimer.unref?.();
      });

      child.on('close', (code, termSignal) => {
        if (settled) return;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');

        if (spawnErr) {
          settleWith(makeSpawnResult({
            status: 'UNKNOWN',
            reason: spawnErr.code === 'ENOENT' ? 'executable-not-found' : 'spawn-error',
            error: spawnErr.message,
            errorCode: spawnErr.code || null,
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            truncated,
            timedOut,
            aborted,
          }));
          return;
        }
        if (timedOut) {
          settleWith(makeSpawnResult({
            status: 'UNKNOWN', reason: 'timeout', exitCode: code, signal: termSignal,
            stdout, stderr, truncated, timedOut: true,
          }));
          return;
        }
        if (aborted) {
          settleWith(makeSpawnResult({
            status: 'UNKNOWN', reason: 'aborted', exitCode: code, signal: termSignal,
            stdout, stderr, truncated, aborted: true,
          }));
          return;
        }
        if (descendantStdioHang) {
          settleWith(makeSpawnResult({
            status: 'UNKNOWN', reason: 'descendant-stdio-open', exitCode: code, signal: termSignal,
            stdout, stderr, truncated, terminationUnverified: true,
          }));
          return;
        }
        if (truncated) {
          settleWith(makeSpawnResult({
            status: 'UNKNOWN', reason: 'output-truncated', exitCode: code, signal: termSignal,
            stdout, stderr, truncated: true,
          }));
          return;
        }

        settleWith(makeSpawnResult({
          ok: true, status: 'EXITED', exitCode: code, signal: termSignal, stdout, stderr,
        }));
      });
    });
  }

  async function resolveScriptPath(scriptKey) {
    const rel = ALLOWED_SCRIPTS[scriptKey];
    if (!rel) return { ok: false, reason: 'disallowed-script' };
    const abs = path.join(resolvedRoot, rel);
    try {
      const st = await fs.stat(abs);
      if (!st.isFile()) return { ok: false, reason: 'script-not-file' };
    } catch {
      return { ok: false, reason: 'script-missing' };
    }
    return { ok: true, abs };
  }

  async function runDeepStackJsonScript(scriptKey, args, {
    cwd,
    extraEnv = {},
    timeoutMs = defaultTimeoutMs,
    signal,
    sessionId = null,
    acceptZeroStatuses = new Set(['PASS']),
    preserveStatusesOnNonZero = null,
  } = {}) {
    const scriptCheck = await resolveScriptPath(scriptKey);
    if (!scriptCheck.ok) {
      return makeScriptResult({ reason: scriptCheck.reason });
    }

    const res = await spawnBounded(nodePath, [scriptCheck.abs, ...args], {
      cwd: cwd || resolvedRoot,
      extraEnv,
      timeoutMs,
      signal,
      sessionId,
    });

    if (!res.ok) {
      return makeScriptResult({
        status: res.status,
        reason: res.reason,
        error: res.error,
        exitCode: res.exitCode,
        stderr: res.stderr.slice(0, 2000),
        truncated: res.truncated,
        timedOut: res.timedOut,
        aborted: res.aborted,
        terminationUnverified: res.terminationUnverified,
      });
    }

    let payload;
    try {
      payload = JSON.parse(res.stdout);
    } catch {
      return makeScriptResult({
        reason: 'malformed-json-output',
        exitCode: res.exitCode,
        stdoutPreview: res.stdout.slice(0, 500),
        stderr: res.stderr.slice(0, 2000),
      });
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return makeScriptResult({
        reason: 'invalid-json-shape',
        exitCode: res.exitCode,
        stderr: res.stderr.slice(0, 2000),
      });
    }

    const status = typeof payload.status === 'string' ? payload.status : 'UNKNOWN';
    if (res.exitCode === 0 && acceptZeroStatuses.has(status)) {
      return makeScriptResult({
        ok: true,
        status,
        exitCode: res.exitCode,
        payload,
        stderr: res.stderr.slice(0, 2000),
      });
    }

    if (preserveStatusesOnNonZero && res.exitCode === 1 && preserveStatusesOnNonZero.has(status)) {
      return makeScriptResult({
        ok: false,
        status,
        reason: payload.reason || `script-exit-${res.exitCode}`,
        exitCode: res.exitCode,
        payload,
        stderr: res.stderr.slice(0, 2000),
      });
    }

    if (acceptZeroStatuses.has(status) && res.exitCode !== 0) {
      return makeScriptResult({
        status: 'UNKNOWN',
        reason: 'exit-code-status-mismatch',
        exitCode: res.exitCode,
        payload,
        stderr: res.stderr.slice(0, 2000),
      });
    }

    return makeScriptResult({
      ok: false,
      status: ['FAIL', 'BLOCKED', 'UNKNOWN'].includes(status) ? status : 'UNKNOWN',
      reason: payload.reason || `script-exit-${res.exitCode}`,
      exitCode: res.exitCode,
      payload,
      stderr: res.stderr.slice(0, 2000),
    });
  }

  async function runGitAsync(args, { cwd, timeoutMs = defaultTimeoutMs, signal, sessionId = null } = {}) {
    if (!validateGitArgs(args)) {
      return {
        ok: false,
        status: 'BLOCKED',
        reason: 'disallowed-git-args',
        gitErrorKind: 'disallowed-git-args',
        exitCode: null,
        stdout: '',
        stderr: '',
      };
    }
    const res = await spawnBounded(gitExecutable, args, { cwd, timeoutMs, signal, sessionId });
    if (!res.ok) {
      return {
        ...res,
        gitErrorKind: classifyGitFailure(res),
      };
    }
    if (res.exitCode !== 0) {
      const failure = {
        ok: false,
        status: 'FAIL',
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
      };
      return {
        ...failure,
        gitErrorKind: classifyGitFailure(failure),
      };
    }
    return {
      ok: true,
      status: 'PASS',
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  async function resolveGitContextAsync(cwd, opts = {}) {
    if (!cwd) {
      return {
        gitStatus: 'UNKNOWN',
        gitErrorKind: 'workspace-unavailable',
        isGitRepo: null,
        repoRoot: null,
        gitCommonDir: null,
      };
    }
    let st;
    try {
      st = await fs.stat(cwd);
    } catch (error) {
      const kind = (error.code === 'EACCES' || error.code === 'EPERM')
        ? 'git-permission-denied'
        : 'workspace-unavailable';
      return { gitStatus: 'UNKNOWN', gitErrorKind: kind, isGitRepo: null, repoRoot: null, gitCommonDir: null };
    }
    if (!st.isDirectory()) {
      return {
        gitStatus: 'UNKNOWN',
        gitErrorKind: 'workspace-unavailable',
        isGitRepo: null,
        repoRoot: null,
        gitCommonDir: null,
      };
    }

    const top = await runGitAsync(['rev-parse', '--path-format=absolute', '--show-toplevel'], { cwd, ...opts });
    if (!top.ok) {
      if (top.gitErrorKind === 'not-a-git-repo') {
        try {
          await fs.lstat(path.join(cwd, '.git'));
          return { gitStatus: 'UNKNOWN', gitErrorKind: 'git-invalid-repo', isGitRepo: null, repoRoot: null, gitCommonDir: null };
        } catch {
          return { gitStatus: 'NOT_GIT', gitErrorKind: null, isGitRepo: false, repoRoot: null, gitCommonDir: null };
        }
      }
      return {
        gitStatus: 'UNKNOWN',
        gitErrorKind: top.gitErrorKind || 'git-query-failed',
        isGitRepo: null,
        repoRoot: null,
        gitCommonDir: null,
      };
    }
    const common = await runGitAsync(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, ...opts });
    if (!common.ok) {
      if (common.gitErrorKind === 'not-a-git-repo') {
        return { gitStatus: 'NOT_GIT', gitErrorKind: null, isGitRepo: false, repoRoot: null, gitCommonDir: null };
      }
      return {
        gitStatus: 'UNKNOWN',
        gitErrorKind: common.gitErrorKind || 'git-query-failed',
        isGitRepo: null,
        repoRoot: null,
        gitCommonDir: null,
      };
    }
    return {
      gitStatus: 'GIT_REPO',
      gitErrorKind: null,
      isGitRepo: true,
      repoRoot: top.stdout.trim() || null,
      gitCommonDir: common.stdout.trim() || null,
    };
  }

  async function queryWriterStatus(repo, opts = {}) {
    if (!repo || typeof repo !== 'string') {
      return makeScriptResult({ status: 'FAIL', reason: 'repo-required' });
    }
    return runDeepStackJsonScript('writerLease', ['status', path.resolve(repo)], {
      ...opts,
      acceptZeroStatuses: new Set(['UNLOCKED', 'LOCKED']),
      preserveStatusesOnNonZero: new Set(['EMPTY', 'CORRUPT']),
    });
  }

  async function queryEnvelopeVerify(repo, taskId, { expectedTree, verifyGitObjects = true, ...opts } = {}) {
    if (!repo || !taskId) {
      return makeScriptResult({ status: 'FAIL', reason: 'repo-and-task-id-required' });
    }
    const args = ['verify', path.resolve(repo), '--task-id', String(taskId)];
    if (expectedTree) args.push('--expected-tree', String(expectedTree));
    if (verifyGitObjects) args.push('--verify-git-objects');
    return runDeepStackJsonScript('taskEnvelope', args, opts);
  }

  async function queryStagedInspect(repo, opts = {}) {
    if (!repo) return makeScriptResult({ status: 'FAIL', reason: 'repo-required' });
    return runDeepStackJsonScript('stagedCheck', ['inspect', path.resolve(repo), '--compact'], opts);
  }

  async function runGovernanceBatch(repo, plan, {
    durability = 'strict',
    writerToken = null,
    timeoutMs = defaultTimeoutMs,
    signal,
    sessionId = null,
  } = {}) {
    if (!repo || typeof repo !== 'string') {
      return makeScriptResult({ status: 'FAIL', reason: 'repo-required' });
    }
    if (durability !== 'strict' && durability !== 'relaxed') {
      return makeScriptResult({ status: 'FAIL', reason: 'invalid-durability' });
    }
    const planCheck = validateBatchPlan(plan);
    if (!planCheck.ok) {
      return makeScriptResult({ status: 'FAIL', reason: 'invalid-plan', error: planCheck.error });
    }

    const args = [path.resolve(repo), '--durability', durability, '--plan-json', JSON.stringify(plan)];
    const extraEnv = writerToken && typeof writerToken === 'string'
      ? { DEEPSTACK_WRITER_TOKEN: writerToken }
      : {};

    return runDeepStackJsonScript('governanceBatch', args, {
      cwd: path.resolve(repo),
      extraEnv,
      timeoutMs,
      signal,
      sessionId,
      acceptZeroStatuses: new Set(['PASS']),
    });
  }

  function setDraining(value) {
    draining = Boolean(value);
  }

  function isDraining() {
    return draining;
  }

  function matchingChildren(sessionId = null, { all = false } = {}) {
    if (all) return [...activeChildren.keys()];
    if (!sessionId) return [];
    const matched = [];
    for (const [child, meta] of activeChildren.entries()) {
      if (meta?.sessionId === sessionId) matched.push(child);
    }
    return matched;
  }

  function activeCount(sessionId = null, opts = {}) {
    return matchingChildren(sessionId, opts).length;
  }

  function unverifiedCount() {
    return unverifiedTerminations.length;
  }

  async function drainActiveChildren(timeoutMs = 1500, sessionId = null, { all = false, keepFenced = false } = {}) {
    if (all) draining = true;
    else if (sessionId) drainingSessions.add(sessionId);

    try {
      const deadline = Date.now() + timeoutMs;
      while (matchingChildren(sessionId, { all }).length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const pending = matchingChildren(sessionId, { all });
      if (pending.length > 0) {
        for (const child of pending) killProcessTreeAsync(child, 'SIGTERM');
        await new Promise((r) => setTimeout(r, 150));
        for (const child of matchingChildren(sessionId, { all })) killProcessTreeAsync(child, 'SIGKILL');
        await new Promise((r) => setTimeout(r, 150));
      }
      const remaining = matchingChildren(sessionId, { all }).length;
      const unverified = all
        ? unverifiedTerminations.length
        : unverifiedTerminations.filter((item) => item.sessionId === sessionId).length;
      const drained = remaining === 0 && unverified === 0;
      return {
        remaining,
        unverified,
        drained,
        status: drained ? 'PASS' : 'UNKNOWN',
      };
    } finally {
      if (!keepFenced && !all && sessionId) drainingSessions.delete(sessionId);
    }
  }

  function forSession(sessionId, signal) {
    return {
      runGitAsync: (args, opts = {}) => runGitAsync(args, { ...opts, sessionId, signal: opts.signal ?? signal }),
      resolveGitContextAsync: (cwd, opts = {}) =>
        resolveGitContextAsync(cwd, { ...opts, sessionId, signal: opts.signal ?? signal }),
    };
  }

  return {
    deepstackRoot: resolvedRoot,
    nodePath,
    gitExecutable,
    sourceEnv,
    runGitAsync,
    resolveGitContextAsync,
    queryWriterStatus,
    queryEnvelopeVerify,
    queryStagedInspect,
    runGovernanceBatch,
    setDraining,
    isDraining,
    activeCount,
    unverifiedCount,
    drainActiveChildren,
    forSession,
  };
}

async function inspectEnvelopesPendingAsync(gitCommonDir) {
  const envelopesDir = path.join(gitCommonDir, 'deepstack', 'envelopes');
  let taskEntries;
  try {
    taskEntries = await fs.readdir(envelopesDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { pendingTaskLocks: [], pendingTasks: [], inspectError: null };
    }
    return { pendingTaskLocks: [], pendingTasks: [], inspectError: error.message };
  }

  const pendingTaskLocks = [];
  const pendingTasks = [];
  let inspectError = null;

  for (const entry of taskEntries) {
    if (!entry.isDirectory()) continue;
    const taskId = entry.name;
    const taskDir = path.join(envelopesDir, taskId);
    try {
      await fs.lstat(path.join(taskDir, '.tx.lock'));
      pendingTaskLocks.push(taskId);
    } catch (error) {
      if (error.code !== 'ENOENT') inspectError = error.message;
    }

    let files;
    try {
      files = await fs.readdir(taskDir);
    } catch (error) {
      inspectError = error.message;
      pendingTasks.push(taskId);
      continue;
    }

    let maxAttempt = -1;
    const classesAtMax = new Set();
    let corruptEvent = false;
    for (const fileName of files) {
      const match = fileName.match(EVENT_FILE_RE);
      if (!match) continue;
      const attempt = Number.parseInt(match[1], 10);
      const cls = match[2];
      try {
        JSON.parse(await fs.readFile(path.join(taskDir, fileName), 'utf8'));
      } catch {
        corruptEvent = true;
      }
      if (attempt > maxAttempt) {
        maxAttempt = attempt;
        classesAtMax.clear();
        classesAtMax.add(cls);
      } else if (attempt === maxAttempt) {
        classesAtMax.add(cls);
      }
    }

    if (corruptEvent || maxAttempt < 0 || (!classesAtMax.has('terminal') && !classesAtMax.has('escalated'))) {
      pendingTasks.push(taskId);
    }
  }

  return { pendingTaskLocks, pendingTasks, inspectError };
}

/**
 * Shared R12-07 rollback safety preflight for both `/deepstack-rollback-check` and `install.mjs --uninstall`.
 * Requires explicit execution-stop confirmation, zero undrained children, zero active other sessions,
 * verified UNLOCKED writer with 0 activeOps, and zero pending task locks / unfinished envelopes.
 */
export async function inspectRollbackReadinessAsync({
  repo,
  bridge,
  drainResult = null,
  otherActiveSessions = [],
  unverifiedDrainCount = 0,
  executionStopped = false,
} = {}) {
  const reader = bridge?.isDraining?.()
    ? createAsyncBridge({
      deepstackRoot: bridge.deepstackRoot,
      nodePath: bridge.nodePath,
      gitExecutable: bridge.gitExecutable,
      sourceEnv: bridge.sourceEnv,
    })
    : bridge;

  const [writer, gitCtx] = await Promise.all([
    repo ? reader.queryWriterStatus(repo) : Promise.resolve({ ok: false, status: 'FAIL', reason: 'repo-required' }),
    repo ? reader.resolveGitContextAsync(repo) : Promise.resolve({ gitStatus: 'UNKNOWN', gitErrorKind: 'repo-required' }),
  ]);

  let envelopes = { pendingTaskLocks: [], pendingTasks: [], inspectError: null };
  if (gitCtx.gitStatus === 'GIT_REPO' && gitCtx.gitCommonDir) {
    envelopes = await inspectEnvelopesPendingAsync(gitCtx.gitCommonDir);
  }

  const blockers = [];
  if (!executionStopped) blockers.push('execution-not-stopped');
  if (drainResult && (!drainResult.drained || drainResult.remaining > 0 || (drainResult.unverified ?? 0) > 0)) {
    blockers.push('undrained-subprocesses');
  }
  if (unverifiedDrainCount > 0) blockers.push('prior-unverified-drain');
  if (otherActiveSessions.length > 0) blockers.push('other-sessions-active');

  const writerStatus = writer.payload || { status: writer.status, reason: writer.reason };
  if (!writer.ok) {
    if (writer.status === 'EMPTY') blockers.push('writer-lease-empty');
    else if (writer.status === 'CORRUPT') blockers.push('writer-lease-corrupt');
    else blockers.push('writer-status-unverified');
  } else {
    if (writer.payload?.status !== 'UNLOCKED') blockers.push('writer-locked');
    if (writer.payload?.held !== false) blockers.push('writer-held');
    if ((writer.payload?.activeOps ?? 0) > 0) blockers.push('writer-active-ops');
  }

  if (gitCtx.gitStatus === 'UNKNOWN') blockers.push(`git-status-unknown:${gitCtx.gitErrorKind || 'unconfirmable'}`);
  if (envelopes.inspectError) blockers.push('envelopes-inspect-failed');
  if (envelopes.pendingTaskLocks.length > 0) blockers.push('pending-task-locks');
  if (envelopes.pendingTasks.length > 0) blockers.push('pending-tasks');

  const safeToUninstall = blockers.length === 0;
  return {
    safeToUninstall,
    blockers,
    writerStatus,
    gitStatus: gitCtx.gitStatus,
    pendingTaskLocks: envelopes.pendingTaskLocks,
    pendingTasks: envelopes.pendingTasks,
    otherActiveSessions,
    drainResult,
    locksUntouched: true,
  };
}
