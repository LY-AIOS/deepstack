/**
 * DeepStack minimal native Pi / Pi-Web Extension (D2 thin adapter).
 *
 * Architecture & boundaries (docs/V0.3.12-DESIGN.md):
 * - Modes: Observe (default) & Observe + explicitly configured cooperative guard (`observe-guarded`).
 *   Managed mode remains NOT ADMITTED: PTY `/api/terminal`, subagent extension stripping, and
 *   Pi-Web init fail-open are bypasses that require Layer 4 OS/UID/clone isolation.
 * - Zero sync blocking (no spawnSync / execSync / Atomics.wait / fs.*Sync), zero module-level
 *   mutable state, zero extra LLM requests on preflight, zero auto writer lease / envelope writes
 *   on normal read-only tasks, and zero default prompt injection bloat.
 * - Uses `deepstack` namespace for status/widget/commands to avoid downstream extension conflicts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateModelPolicy } from '../../lib/model-policy.mjs';
import { createAsyncBridge } from './lib/async-bridge.js';
import {
  evaluateToolCallGuardAsync,
  evaluateUserBashPolicy,
  loadProtectedPathsConfigAsync,
} from './lib/path-guard.js';
import {
  createSessionStore,
  formatStatusLine,
  formatWidgetLines,
} from './lib/session-state.js';

const LIVENESS_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');
const STATUS_KEY = 'deepstack';
const WIDGET_KEY = 'deepstack-status';

function parseFlagBoolean(value) {
  return value === '1' || value === 'true';
}

function defaultDeepstackRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../..');
}

async function resolveValidDeepstackRoot(explicitRoot) {
  // Check explicit option first (tests), then module-anchored root before env fallback
  // so hostile DEEPSTACK_ROOT in process.env cannot hijack trusted scripts.
  const candidates = [
    explicitRoot,
    defaultDeepstackRoot(),
    process.env.DEEPSTACK_ROOT,
  ].filter((c) => typeof c === 'string' && c.trim());

  for (const candidate of candidates) {
    const abs = path.resolve(candidate);
    try {
      const st = await fs.stat(path.join(abs, 'scripts', 'governance-batch.mjs'));
      if (st.isFile()) return abs;
    } catch {
      // try next candidate
    }
  }
  return defaultDeepstackRoot();
}

function acquireOptionalLiveness(sessionId, sessionFile) {
  try {
    const registry = globalThis[LIVENESS_SYMBOL];
    if (!registry || typeof registry !== 'object') return null;
    if (registry.version === 1 && typeof registry.register === 'function' && sessionId) {
      return registry.register({
        name: 'deepstack-pi',
        sessionId: String(sessionId),
        ...(typeof sessionFile === 'string' && sessionFile.trim() ? { sessionFile } : {}),
        isActive: () => true,
      });
    }
  } catch {
    // Silent fallback when Session Liveness is absent or incompatible.
  }
  return null;
}

function releaseOptionalLiveness(handle) {
  if (!handle) return;
  try {
    if (typeof handle === 'function') handle();
    else if (typeof handle.release === 'function') handle.release();
    else if (typeof handle.end === 'function') handle.end();
  } catch {
    // ignore cleanup failures on optional host feature
  }
}

function resolveSessionId(ctx) {
  const sid = ctx?.sessionManager?.getSessionId?.();
  return typeof sid === 'string' && sid.trim() ? sid.trim() : 'anon-default';
}

function projectCommandResult(res) {
  if (!res) return { status: 'UNKNOWN', reason: 'missing-result' };
  if (res.reason === 'exit-code-status-mismatch' || (!res.ok && res.status === 'UNKNOWN')) {
    return {
      status: 'UNKNOWN',
      reason: res.reason || `script-exit-${res.exitCode}`,
      exitCode: res.exitCode ?? null,
      ...(res.payload ? { unverifiedPayload: res.payload } : {}),
    };
  }
  return res.payload || { status: res.status, reason: res.reason, exitCode: res.exitCode ?? null };
}
function safeNotify(ctx, message, level = 'info') {
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {
    // ignore UI notification errors in headless modes
  }
}

function syncUi(ctx, state) {
  try {
    if (!ctx?.ui) return;
    if (typeof ctx.ui.setStatus === 'function') {
      ctx.ui.setStatus(STATUS_KEY, formatStatusLine(state));
    }
    if (typeof ctx.ui.setWidget === 'function') {
      ctx.ui.setWidget(WIDGET_KEY, formatWidgetLines(state), { placement: 'aboveEditor' });
    }
  } catch {
    // ignore UI projection errors so core hooks remain fail-safe
  }
}

function clearUi(ctx) {
  try {
    ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
    ctx?.ui?.setWidget?.(WIDGET_KEY, undefined);
  } catch {
    // ignore
  }
}

function readEnvOptions(env = process.env) {
  const cliPaths = [];
  return {
    cliPaths,
    envProtectedPaths: typeof env.DEEPSTACK_PROTECTED_PATHS === 'string' ? env.DEEPSTACK_PROTECTED_PATHS : '',
    userBashEnv: typeof env.DEEPSTACK_USER_BASH_POLICY === 'string' ? env.DEEPSTACK_USER_BASH_POLICY : '',
    readonlyLock: parseFlagBoolean(env.DEEPSTACK_READONLY_LOCK),
  };
}

function parseBatchCommandArgs(rawArgs) {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  let planPath = null;
  let durability = 'strict';
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--durability') {
      const next = tokens[i + 1];
      if (next !== 'strict' && next !== 'relaxed') {
        return { ok: false, error: '--durability must be strict|relaxed' };
      }
      durability = next;
      i += 1;
    } else if (tok === '--plan') {
      const next = tokens[i + 1];
      if (!next) return { ok: false, error: '--plan requires a file path' };
      planPath = next;
      i += 1;
    } else if (!tok.startsWith('-') && !planPath) {
      planPath = tok;
    } else {
      return { ok: false, error: `unknown option: ${tok}` };
    }
  }
  if (!planPath) {
    return { ok: false, error: 'Usage: /deepstack-batch [--plan] <plan.json> [--durability strict|relaxed]' };
  }
  return { ok: true, planPath, durability };
}

export function createDeepStackExtension(options = {}) {
  const envFallback = options.env || process.env;
  const fallbackRoot = path.resolve(options.deepstackRoot || envFallback.DEEPSTACK_ROOT || defaultDeepstackRoot());
  let bridgePromise = null;
  let activeBridge = null;
  const store = createSessionStore();

  async function getBridge() {
    if (activeBridge) return activeBridge;
    if (!bridgePromise) {
      bridgePromise = resolveValidDeepstackRoot(options.deepstackRoot).then((root) => {
        activeBridge = createAsyncBridge({
          deepstackRoot: root,
          defaultTimeoutMs: options.timeoutMs ?? 15_000,
          maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
          sourceEnv: envFallback,
        });
        return activeBridge;
      });
    }
    return bridgePromise;
  }

  async function initSessionState(ctx, lifecycle = 'session_start') {
    const bridge = await getBridge();
    const sessionId = resolveSessionId(ctx);
    const sessionFile = ctx?.sessionManager?.getSessionFile?.() || null;
    const cwd = ctx?.cwd || fallbackRoot;

    const gitInfo = await bridge.resolveGitContextAsync(cwd);
    const state = store.getOrCreate({
      sessionId,
      sessionFile,
      cwd,
      repoRoot: gitInfo.repoRoot,
      gitCommonDir: gitInfo.gitCommonDir,
      isGitRepo: gitInfo.isGitRepo,
    });

    const envOpts = readEnvOptions(envFallback);
    const guardConfig = await loadProtectedPathsConfigAsync({
      repoRoot: gitInfo.repoRoot || cwd,
      cliPaths: envOpts.cliPaths,
      envValue: envOpts.envProtectedPaths,
      userBashEnv: envOpts.userBashEnv,
      isGitRepo: gitInfo.isGitRepo,
      runGitAsync: bridge.runGitAsync,
    });

    state.sessionFile = sessionFile;
    state.hostMode = ctx?.mode || 'unknown';
    state.modelLabel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : 'unknown';
    state.lifecycle = lifecycle;
    state.guardConfig = {
      protectedPathsCount: guardConfig.protectedPaths.length,
      userBashPolicy: guardConfig.userBashPolicy,
      explicitConfigured: guardConfig.explicitConfigured || envOpts.readonlyLock,
      configError: guardConfig.configError,
    };
    state.mode = (guardConfig.explicitConfigured || envOpts.readonlyLock) ? 'observe-guarded' : 'observe';
    state.degraded = Boolean(guardConfig.configError);
    state.degradeReason = guardConfig.configError ? guardConfig.configError.message : null;

    syncUi(ctx, state);
    return state;
  }

  async function getOrInitState(ctx, lifecycle = 'active') {
    const sessionId = resolveSessionId(ctx);
    const cwd = ctx?.cwd || fallbackRoot;
    const existing = store.findBySessionId(sessionId);
    const matched = existing.find((entry) => entry.cwd === cwd);
    if (matched) return matched;
    return initSessionState(ctx, lifecycle);
  }

  function register(pi) {
    pi.on('session_start', async (event, ctx) => {
      await initSessionState(ctx, `session_start:${event?.reason || 'startup'}`);
    });

    pi.on('model_select', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'model_select');
      if (event?.model) {
        state.modelLabel = `${event.model.provider}/${event.model.id}`;
      }
      syncUi(ctx, state);
    });

    pi.on('before_agent_start', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'before_agent_start');
      const prompt = event?.messageType === 'user'
        ? event.prompt
        : event?.messageType === 'custom'
          ? (typeof event.message?.content === 'string' ? event.message.content : '')
          : '';
      // Pure CPU in-process preflight: 0 extra LLM calls, 0 writes, 0 prompt bloat.
      const preflight = evaluateModelPolicy(prompt || 'read-only check', {
        independentReview: 'unknown',
      });
      state.preflight = preflight;
      state.lastAborted = false;
      state.lifecycle = 'running';
      syncUi(ctx, state);
    });

    pi.on('tool_call', async (event, ctx) => {
      const bridge = await getBridge();
      const state = await getOrInitState(ctx, 'tool_call');
      const envOpts = readEnvOptions(envFallback);
      try {
        const verdict = await evaluateToolCallGuardAsync({
          toolName: event?.toolName,
          input: event?.input,
          cwd: ctx?.cwd || state.cwd,
          repoRoot: state.repoRoot,
          isGitRepo: state.isGitRepo,
          cliPaths: envOpts.cliPaths,
          envValue: envOpts.envProtectedPaths,
          readonlyLock: envOpts.readonlyLock,
          runGitAsync: bridge.runGitAsync,
        });

        state.guardStats.lastDecision = {
          toolName: event?.toolName || 'unknown',
          parentToolCallId: event?.parentToolCallId || null,
          coverage: verdict.coverage,
          blocked: Boolean(verdict.block),
          code: verdict.code || null,
        };

        if (verdict.block) {
          state.guardStats.blocked += 1;
          if (verdict.code === 'invalid-hook-config' || verdict.code === 'workspace-unavailable') {
            state.degraded = true;
            state.degradeReason = verdict.code;
          }
          syncUi(ctx, state);
          return { block: true, reason: verdict.reason };
        }

        if (verdict.coverage?.startsWith('unknown-')) {
          state.guardStats.unknownCoverage += 1;
        } else {
          state.guardStats.allowed += 1;
        }
        syncUi(ctx, state);
        return undefined;
      } catch (error) {
        // Fail-closed on unexpected guard error for any tool call.
        state.degraded = true;
        state.degradeReason = 'guard-exception';
        state.guardStats.blocked += 1;
        syncUi(ctx, state);
        return {
          block: true,
          reason: `[DeepStack] Fail-closed guard error: ${error.message}`,
        };
      }
    });

    pi.on('tool_execution_end', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'tool_execution_end');
      state.guardStats.lastExecution = {
        toolCallId: event?.toolCallId || null,
        toolName: event?.toolName || null,
        isError: Boolean(event?.isError),
      };
    });

    pi.on('user_bash', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'user_bash');
      const envOpts = readEnvOptions(envFallback);
      const verdict = evaluateUserBashPolicy({
        command: event?.command,
        excludeFromContext: event?.excludeFromContext,
        policy: state.guardConfig.userBashPolicy,
        readonlyLock: envOpts.readonlyLock,
      });
      if (verdict.block) {
        state.guardStats.userBashBlocked += 1;
        syncUi(ctx, state);
        return { result: verdict.result };
      }
      state.guardStats.userBashObserved += 1;
      syncUi(ctx, state);
      return undefined;
    });

    pi.on('agent_end', async (_event, ctx) => {
      const state = await getOrInitState(ctx, 'agent_end_pending');
      // Never mark agent_end as final task completion or trigger evidence recording.
      state.lifecycle = 'agent_end_pending';
      syncUi(ctx, state);
    });

    pi.on('agent_before_settle', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'settling');
      state.lifecycle = event?.continue ? 'continuing' : 'settling';
      syncUi(ctx, state);
    });

    pi.on('agent_settled', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'settled');
      // R12-02: agent_settled is NOT delivery success and NEVER auto-records verify/review.
      const aborted = event?.aborted === true;
      state.lastAborted = aborted;
      state.lifecycle = aborted ? 'aborted' : 'settled';
      syncUi(ctx, state);
    });

    pi.on('session_before_fork', async (_event, ctx) => {
      const state = await getOrInitState(ctx, 'before_fork');
      state.forkObserved = true;
      // Parent session stays isolated in its own Map key; child gets a new sessionId on session_start.
    });

    pi.on('session_before_switch', async (_event, ctx) => {
      const bridge = await getBridge();
      const sessionId = resolveSessionId(ctx);
      await bridge.drainActiveChildren(500, sessionId);
      store.deleteBySessionId(sessionId);
      clearUi(ctx);
    });

    pi.on('session_shutdown', async (_event, ctx) => {
      const bridge = await getBridge();
      const sessionId = resolveSessionId(ctx);
      await bridge.drainActiveChildren(500, sessionId);
      store.deleteBySessionId(sessionId);
      clearUi(ctx);
    });

    pi.registerCommand('deepstack-status', {
      description: 'Read-only DeepStack status, writer lease, staged index, and optional task verification',
      handler: async (args, ctx) => {
        const bridge = await getBridge();
        const state = await getOrInitState(ctx, 'command:status');
        const targetRepo = state.repoRoot || state.cwd;
        const taskId = String(args || '').trim() || null;
        const liveness = acquireOptionalLiveness(state.sessionId, state.sessionFile);
        try {
          const [writer, staged, envelope] = await Promise.all([
            bridge.queryWriterStatus(targetRepo, { sessionId: state.sessionId }),
            bridge.queryStagedInspect(targetRepo, { sessionId: state.sessionId }),
            taskId
              ? bridge.queryEnvelopeVerify(targetRepo, taskId, { verifyGitObjects: true, sessionId: state.sessionId })
              : Promise.resolve(null),
          ]);

          const writerOut = projectCommandResult(writer);
          const stagedOut = projectCommandResult(staged);
          const envelopeOut = envelope ? projectCommandResult(envelope) : null;

          state.readonlySnapshot = {
            writerStatus: writerOut.status,
            stagedStatus: stagedOut.status,
            lastBatchStatus: state.readonlySnapshot.lastBatchStatus,
          };
          syncUi(ctx, state);

          const summary = {
            mode: state.mode,
            managedAdmitted: false,
            identityTrust: state.identityTrust,
            sessionId: state.sessionId,
            repoRoot: state.repoRoot,
            preflightTier: state.preflight?.riskTier || null,
            writer: writerOut,
            staged: stagedOut,
            ...(envelopeOut ? { envelope: envelopeOut } : {}),
          };
          safeNotify(ctx, `[DeepStack] ${JSON.stringify(summary)}`, 'info');
        } finally {
          releaseOptionalLiveness(liveness);
        }
      },
    });

    pi.registerCommand('deepstack-batch', {
      description: 'Execute an authorized governance-batch JSON plan file asynchronously',
      handler: async (args, ctx) => {
        const bridge = await getBridge();
        const state = await getOrInitState(ctx, 'command:batch');
        const parsedArgs = parseBatchCommandArgs(args);
        if (!parsedArgs.ok) {
          safeNotify(ctx, `[DeepStack] ${parsedArgs.error}`, 'error');
          return;
        }

        const resolvedPlan = path.isAbsolute(parsedArgs.planPath)
          ? parsedArgs.planPath
          : path.resolve(state.cwd, parsedArgs.planPath);

        let plan;
        try {
          plan = JSON.parse(await fs.readFile(resolvedPlan, 'utf8'));
        } catch (error) {
          safeNotify(ctx, `[DeepStack] Cannot load batch plan: ${error.message}`, 'error');
          return;
        }

        const liveness = acquireOptionalLiveness(state.sessionId, state.sessionFile);
        try {
          const res = await bridge.runGovernanceBatch(state.repoRoot || state.cwd, plan, {
            durability: parsedArgs.durability,
            sessionId: state.sessionId,
          });
          // Preserve all evidence/verdict fields verbatim unless exit-code mismatch forces UNKNOWN (R12-02).
          const batchOut = projectCommandResult(res);
          state.readonlySnapshot.lastBatchStatus = batchOut.status;
          syncUi(ctx, state);
          safeNotify(
            ctx,
            `[DeepStack batch] ${JSON.stringify(batchOut)}`,
            res.ok ? 'info' : 'warning',
          );
        } finally {
          releaseOptionalLiveness(liveness);
        }
      },
    });

    pi.registerCommand('deepstack-rollback-check', {
      description: 'R12-05 rollback preflight: pause bridge, drain children, inspect writer lease without deleting locks',
      handler: async (_args, ctx) => {
        const bridge = await getBridge();
        const state = await getOrInitState(ctx, 'command:rollback-check');
        bridge.setDraining(true);
        const drain = await bridge.drainActiveChildren(1500, null, { all: true });
        // Temporary read-only bridge to inspect lock status after draining without mutating state.
        const reader = createAsyncBridge({
          deepstackRoot: bridge.deepstackRoot,
          sourceEnv: envFallback,
        });
        const writer = await reader.queryWriterStatus(state.repoRoot || state.cwd);
        const writerOut = projectCommandResult(writer);
        const held = writerOut.status === 'LOCKED';
        const safeToUninstall = drain.drained && !held && writerOut.status !== 'UNKNOWN';
        const report = {
          draining: bridge.isDraining(),
          drained: drain.drained,
          remainingChildren: drain.remaining,
          writerStatus: writerOut,
          safeToUninstall,
          guidance: safeToUninstall
            ? 'No active children or held writer lease. Safe to disable or run install.mjs --uninstall.'
            : 'Pending lock/UNKNOWN writer state or active child detected. Inspect before uninstalling; never auto-delete locks.',
        };
        safeNotify(ctx, `[DeepStack rollback-check] ${JSON.stringify(report)}`, safeToUninstall ? 'info' : 'warning');
      },
    });
  }

  return {
    register,
    getBridge,
    store,
  };
}

export default function deepstackPiExtension(pi) {
  const instance = createDeepStackExtension();
  instance.register(pi);
}
