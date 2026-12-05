/**
 * Async subprocess governance bridge for DeepStack's Pi Extension.
 *
 * Guarantees (D2-D, D1-E, R12-01..05):
 * - Zero spawnSync, zero exec/execSync, zero Atomics.wait, zero module-global mutable state.
 * - Fixed, trusted entrypoints under deepstackRoot with strict argument allowlists and shell:false.
 * - Minimal allowlisted child env; never reads global DEEPSTACK_WRITER_TOKEN or writes tokens to
 *   argv/prompts/logs. Optional per-call `writerToken` only passes to that child's `env`.
 * - Bounded stdout/stderr, explicit timeout + AbortSignal cancellation, clean child termination,
 *   and draining control for R12-05 rollback.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ENVELOPE_OPS,
  FORBIDDEN_PLAN_FLAGS,
  LEASE_OPS,
} from '../../../lib/flag-schema.mjs';

const ALLOWED_INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'PATHEXT',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'NODE_EXTRA_CA_CERTS',
];

const ALLOWED_SCRIPTS = Object.freeze({
  writerLease: 'scripts/writer-lease.mjs',
  taskEnvelope: 'scripts/task-envelope.mjs',
  stagedCheck: 'scripts/staged-check.mjs',
  projectDoctor: 'scripts/project-doctor.mjs',
  qualityGate: 'scripts/quality-gate.mjs',
  governanceBatch: 'scripts/governance-batch.mjs',
});

const ALLOWED_GIT_SUBCOMMANDS = new Set(['rev-parse', 'check-attr', 'hash-object']);
const MAX_PLAN_STEPS = 64;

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

export function validateBatchPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, error: 'plan must be a JSON object' };
  }
  if (plan.taskId !== undefined && (typeof plan.taskId !== 'string' || !plan.taskId.trim())) {
    return { ok: false, error: 'plan.taskId must be a non-empty string when declared' };
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    return { ok: false, error: 'plan.steps must be a non-empty array' };
  }
  if (plan.steps.length > MAX_PLAN_STEPS) {
    return { ok: false, error: `plan.steps exceeds limit (${MAX_PLAN_STEPS})` };
  }

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      return { ok: false, error: `step[${i}] must be an object` };
    }
    const op = step.op;
    if (typeof op !== 'string') {
      return { ok: false, error: `step[${i}] missing op` };
    }
    const table = Object.hasOwn(ENVELOPE_OPS, op)
      ? ENVELOPE_OPS[op]
      : Object.hasOwn(LEASE_OPS, op)
        ? LEASE_OPS[op]
        : null;
    if (!table) {
      return { ok: false, error: `step[${i}] disallowed or unknown op: ${op}` };
    }
    const flags = step.flags === undefined ? {} : step.flags;
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
      return { ok: false, error: `step[${i}] flags must be an object` };
    }
    for (const [name, value] of Object.entries(flags)) {
      const normalized = name.toLowerCase().replace(/[-_]/g, '');
      if (FORBIDDEN_PLAN_FLAGS.includes(normalized)) {
        return { ok: false, error: `step[${i}] forbidden flag: --${name}` };
      }
      const schema = Object.hasOwn(table.flags, name) ? table.flags[name] : null;
      if (!schema) {
        return { ok: false, error: `step[${i}] unknown flag for ${op}: --${name}` };
      }
      const raw = Array.isArray(value) ? value : [value];
      if (schema.type === 'string[]') {
        if (raw.length === 0 || raw.some((item) => typeof item !== 'string')) {
          return { ok: false, error: `step[${i}] invalid string[] value for --${name}` };
        }
        continue;
      }
      if (raw.length !== 1) {
        return { ok: false, error: `step[${i}] flag --${name} does not accept array` };
      }
      const single = raw[0];
      if (schema.switch) {
        if (single !== true && single !== 'true') {
          return { ok: false, error: `step[${i}] switch --${name} must be true` };
        }
      } else if (schema.type === 'number') {
        const num = typeof single === 'number' ? single : (typeof single === 'string' ? Number(single) : Number.NaN);
        if (!Number.isSafeInteger(num)) {
          return { ok: false, error: `step[${i}] flag --${name} must be a safe integer` };
        }
      } else if (schema.type === 'boolean') {
        if (single !== true && single !== false && single !== 'true' && single !== 'false') {
          return { ok: false, error: `step[${i}] flag --${name} must be boolean` };
        }
      } else if (typeof single !== 'string') {
        return { ok: false, error: `step[${i}] flag --${name} must be string` };
      }
    }
  }
  return { ok: true };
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
      return {
        ok: false,
        status: 'BLOCKED',
        reason: 'bridge-draining',
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        status: 'UNKNOWN',
        reason: 'aborted',
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: true,
      };
    }

    const env = buildMinimalChildEnv(extraEnv, sourceEnv);

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(executable, args, {
          cwd: cwd || resolvedRoot,
          env,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        resolve({
          ok: false,
          status: 'UNKNOWN',
          reason: error.code === 'ENOENT' ? 'executable-not-found' : 'spawn-error',
          error: error.message,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
          aborted: false,
        });
        return;
      }

      activeChildren.set(child, { sessionId: sessionId || null });
      const stdoutChunks = [];
      const stderrChunks = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let spawnErr = null;
      let settled = false;
      let killTimer = null;
      let forceKillTimer = null;

      const terminateChild = () => {
        if (settled) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 300);
          forceKillTimer.unref?.();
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

      const cleanup = () => {
        activeChildren.delete(child);
        if (killTimer) clearTimeout(killTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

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

      child.on('close', (code, termSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');

        if (spawnErr) {
          resolve({
            ok: false,
            status: 'UNKNOWN',
            reason: spawnErr.code === 'ENOENT' ? 'executable-not-found' : 'spawn-error',
            error: spawnErr.message,
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            truncated,
            timedOut,
            aborted,
          });
          return;
        }
        if (timedOut) {
          resolve({
            ok: false,
            status: 'UNKNOWN',
            reason: 'timeout',
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            truncated,
            timedOut: true,
            aborted: false,
          });
          return;
        }
        if (aborted) {
          resolve({
            ok: false,
            status: 'UNKNOWN',
            reason: 'aborted',
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            truncated,
            timedOut: false,
            aborted: true,
          });
          return;
        }
        if (truncated) {
          resolve({
            ok: false,
            status: 'UNKNOWN',
            reason: 'output-truncated',
            exitCode: code,
            signal: termSignal,
            stdout,
            stderr,
            truncated: true,
            timedOut: false,
            aborted: false,
          });
          return;
        }

        resolve({
          ok: true,
          status: 'EXITED',
          exitCode: code,
          signal: termSignal,
          stdout,
          stderr,
          truncated: false,
          timedOut: false,
          aborted: false,
        });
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
  } = {}) {
    const scriptCheck = await resolveScriptPath(scriptKey);
    if (!scriptCheck.ok) {
      return {
        ok: false,
        status: 'UNKNOWN',
        reason: scriptCheck.reason,
        exitCode: null,
        payload: null,
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }

    const res = await spawnBounded(nodePath, [scriptCheck.abs, ...args], {
      cwd: cwd || resolvedRoot,
      extraEnv,
      timeoutMs,
      signal,
      sessionId,
    });

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        reason: res.reason,
        error: res.error,
        exitCode: res.exitCode,
        payload: null,
        stderr: res.stderr.slice(0, 2000),
        truncated: res.truncated,
        timedOut: res.timedOut,
        aborted: res.aborted,
      };
    }

    let payload;
    try {
      payload = JSON.parse(res.stdout);
    } catch {
      return {
        ok: false,
        status: 'UNKNOWN',
        reason: 'malformed-json-output',
        exitCode: res.exitCode,
        payload: null,
        stdoutPreview: res.stdout.slice(0, 500),
        stderr: res.stderr.slice(0, 2000),
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ok: false,
        status: 'UNKNOWN',
        reason: 'invalid-json-shape',
        exitCode: res.exitCode,
        payload: null,
        stderr: res.stderr.slice(0, 2000),
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }

    // Fail closed if payload claims a passing/unlocked status while exit code is non-zero,
    // or if exit code is usage/crash (2 or unexpected) even when partial output exists.
    const status = typeof payload.status === 'string' ? payload.status : 'UNKNOWN';
    if (res.exitCode === 0 && acceptZeroStatuses.has(status)) {
      return {
        ok: true,
        status,
        exitCode: res.exitCode,
        payload,
        stderr: res.stderr.slice(0, 2000),
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }

    if (acceptZeroStatuses.has(status) && res.exitCode !== 0) {
      return {
        ok: false,
        status: 'UNKNOWN',
        reason: 'exit-code-status-mismatch',
        exitCode: res.exitCode,
        payload,
        stderr: res.stderr.slice(0, 2000),
        truncated: false,
        timedOut: false,
        aborted: false,
      };
    }

    return {
      ok: false,
      status: ['FAIL', 'BLOCKED', 'UNKNOWN'].includes(status) ? status : 'UNKNOWN',
      reason: payload.reason || `script-exit-${res.exitCode}`,
      exitCode: res.exitCode,
      payload,
      stderr: res.stderr.slice(0, 2000),
      truncated: false,
      timedOut: false,
      aborted: false,
    };
  }

  async function runGitAsync(args, { cwd, timeoutMs = defaultTimeoutMs, signal, sessionId = null } = {}) {
    if (!validateGitArgs(args)) {
      return {
        ok: false,
        status: 'BLOCKED',
        reason: 'disallowed-git-args',
        exitCode: null,
        stdout: '',
        stderr: '',
      };
    }
    const res = await spawnBounded(gitExecutable, args, { cwd, timeoutMs, signal, sessionId });
    if (!res.ok) return res;
    return {
      ok: res.exitCode === 0,
      status: res.exitCode === 0 ? 'PASS' : 'FAIL',
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  async function resolveGitContextAsync(cwd, opts = {}) {
    if (!cwd) return { isGitRepo: false, repoRoot: null, gitCommonDir: null };
    const top = await runGitAsync(['rev-parse', '--path-format=absolute', '--show-toplevel'], { cwd, ...opts });
    if (!top.ok) return { isGitRepo: false, repoRoot: null, gitCommonDir: null };
    const common = await runGitAsync(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, ...opts });
    if (!common.ok) return { isGitRepo: false, repoRoot: null, gitCommonDir: null };
    return {
      isGitRepo: true,
      repoRoot: top.stdout.trim() || null,
      gitCommonDir: common.stdout.trim() || null,
    };
  }

  async function queryWriterStatus(repo, opts = {}) {
    if (!repo || typeof repo !== 'string') {
      return { ok: false, status: 'FAIL', reason: 'repo-required', payload: null };
    }
    return runDeepStackJsonScript('writerLease', ['status', path.resolve(repo)], {
      ...opts,
      acceptZeroStatuses: new Set(['UNLOCKED', 'LOCKED']),
    });
  }

  async function queryEnvelopeShow(repo, taskId, opts = {}) {
    if (!repo || !taskId) {
      return { ok: false, status: 'FAIL', reason: 'repo-and-task-id-required', payload: null };
    }
    return runDeepStackJsonScript('taskEnvelope', ['show', path.resolve(repo), '--task-id', String(taskId)], opts);
  }

  async function queryEnvelopeVerify(repo, taskId, { expectedTree, verifyGitObjects = true, ...opts } = {}) {
    if (!repo || !taskId) {
      return { ok: false, status: 'FAIL', reason: 'repo-and-task-id-required', payload: null };
    }
    const args = ['verify', path.resolve(repo), '--task-id', String(taskId)];
    if (expectedTree) args.push('--expected-tree', String(expectedTree));
    if (verifyGitObjects) args.push('--verify-git-objects');
    return runDeepStackJsonScript('taskEnvelope', args, opts);
  }

  async function queryStagedInspect(repo, opts = {}) {
    if (!repo) return { ok: false, status: 'FAIL', reason: 'repo-required', payload: null };
    return runDeepStackJsonScript('stagedCheck', ['inspect', path.resolve(repo), '--compact'], opts);
  }

  async function queryProjectDoctor(repo, opts = {}) {
    if (!repo) return { ok: false, status: 'FAIL', reason: 'repo-required', payload: null };
    return runDeepStackJsonScript('projectDoctor', [path.resolve(repo), '--compact'], {
      ...opts,
      acceptZeroStatuses: new Set(['OK', 'PASS', 'READY']),
    });
  }

  async function queryQualityGatePlan(repo, opts = {}) {
    if (!repo) return { ok: false, status: 'FAIL', reason: 'repo-required', payload: null };
    return runDeepStackJsonScript('qualityGate', ['plan', path.resolve(repo)], opts);
  }

  async function runGovernanceBatch(repo, plan, {
    durability = 'strict',
    writerToken = null,
    timeoutMs = defaultTimeoutMs,
    signal,
    sessionId = null,
  } = {}) {
    if (!repo || typeof repo !== 'string') {
      return { ok: false, status: 'FAIL', reason: 'repo-required', payload: null };
    }
    if (durability !== 'strict' && durability !== 'relaxed') {
      return { ok: false, status: 'FAIL', reason: 'invalid-durability', payload: null };
    }
    const planCheck = validateBatchPlan(plan);
    if (!planCheck.ok) {
      return { ok: false, status: 'FAIL', reason: 'invalid-plan', error: planCheck.error, payload: null };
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

  async function drainActiveChildren(timeoutMs = 1500, sessionId = null, opts = {}) {
    const deadline = Date.now() + timeoutMs;
    while (matchingChildren(sessionId, opts).length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const pending = matchingChildren(sessionId, opts);
    if (pending.length > 0) {
      for (const child of pending) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      await new Promise((r) => setTimeout(r, 150));
      for (const child of matchingChildren(sessionId, opts)) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    const remaining = matchingChildren(sessionId, opts).length;
    return {
      remaining,
      drained: remaining === 0,
    };
  }

  return {
    deepstackRoot: resolvedRoot,
    runGitAsync,
    resolveGitContextAsync,
    queryWriterStatus,
    queryEnvelopeShow,
    queryEnvelopeVerify,
    queryStagedInspect,
    queryProjectDoctor,
    queryQualityGatePlan,
    runGovernanceBatch,
    setDraining,
    isDraining,
    activeCount,
    drainActiveChildren,
  };
}
