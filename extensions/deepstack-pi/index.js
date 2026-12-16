/**
 * DeepStack minimal native Pi / Pi-Web Extension (D2 thin adapter + D2-R1 hardening).
 *
 * Architecture & boundaries (docs/V0.3.12-DESIGN.md):
 * - Modes: Observe (default) & Observe + explicitly configured cooperative guard (`observe-guarded`).
 *   Managed mode remains NOT ADMITTED: PTY `/api/terminal`, subagent extension stripping, and
 *   Pi-Web init fail-open are bypasses that require Layer 4 OS/UID/clone isolation.
 * - Zero sync blocking (no spawnSync / execSync / Atomics.wait / fs.*Sync), zero module globals,
 *   zero extra LLM requests on preflight, zero auto writer lease / envelope writes on read-only tasks.
 * - Uses `deepstack` namespace for status/widget/commands to avoid downstream extension conflicts.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCoreModulesAsync } from './lib/core-loader.js';
import {
  summarizeAssistantMessage,
  summarizeAssistantStepsFromEvent,
  resolveAdvisorV2Mode,
  summarizeAdvisorV2ForSnapshot,
} from './lib/advisor-hooks.js';
import {
  collectWorkbenchRuntimeSnapshotAsync,
  loadWorkbenchPrefsAsync,
  saveWorkbenchPrefsAsync,
  verifyAdvisorBindingAsync,
} from './lib/workbench-state.js';
import {
  createAsyncBridge,
  inspectBatchPlanClaims,
  inspectRollbackReadinessAsync,
  isReadOnlyBatchPlan,
  MAX_PLAN_BYTES,
  validateBatchPlan,
} from './lib/async-bridge.js';
import {
  evaluateToolCallGuardAsync,
  evaluateUserBashPolicy,
  loadProtectedPathsConfigAsync,
  resolvePathCandidatesAsync,
} from './lib/path-guard.js';
import {
  createSessionStore,
  formatStatusLine,
  formatWidgetLines,
} from './lib/session-state.js';

const LIVENESS_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');
const STATUS_KEY = 'deepstack';
const WIDGET_KEY = 'deepstack-status';
const VALID_BATCH_STATUSES = new Set(['PASS', 'FAIL', 'BLOCKED', 'UNKNOWN']);
const PURE_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseFlagBoolean(value) {
  return value === '1' || value === 'true';
}

function defaultDeepstackRoot() {
  return path.resolve(EXT_DIR, '../..');
}

async function resolveValidDeepstackRoot(explicitRoot, envFallback = process.env) {
  // Check explicit option first (tests), then module-anchored root before env fallback
  // so hostile DEEPSTACK_ROOT in process.env cannot hijack trusted scripts.
  const candidates = [
    explicitRoot,
    defaultDeepstackRoot(),
    envFallback.DEEPSTACK_ROOT,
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

async function readJsonSafeAsync(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function verifyBuildIdentityAsync(deepstackRoot, options = {}, envFallback = process.env) {
  const [extPkg, corePkg] = await Promise.all([
    readJsonSafeAsync(path.join(EXT_DIR, 'package.json')),
    readJsonSafeAsync(path.join(deepstackRoot, 'package.json')),
  ]);
  const extVersion = typeof extPkg?.version === 'string' ? extPkg.version : null;
  const coreVersion = typeof corePkg?.version === 'string' ? corePkg.version : null;

  try {
    const st = await fs.stat(path.join(deepstackRoot, 'scripts', 'governance-batch.mjs'));
    if (!st.isFile()) {
      return { ok: false, reason: 'core-scripts-missing', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
  } catch {
    return { ok: false, reason: 'core-scripts-missing', extVersion, coreVersion, immutable: false, manifestSha256: null };
  }

  if (!extVersion || !coreVersion) {
    return { ok: false, reason: 'manifest-version-missing', extVersion, coreVersion, immutable: false, manifestSha256: null };
  }
  if (extVersion !== coreVersion) {
    return { ok: false, reason: `version-mismatch:${extVersion}!=${coreVersion}`, extVersion, coreVersion, immutable: false, manifestSha256: null };
  }
  if (options.expectedVersion && extVersion !== options.expectedVersion) {
    return { ok: false, reason: `expected-version-drift:${extVersion}!=${options.expectedVersion}`, extVersion, coreVersion, immutable: false, manifestSha256: null };
  }
  if (options.expectedEntrySha256) {
    try {
      const actualSha = crypto.createHash('sha256')
        .update(await fs.readFile(path.join(EXT_DIR, 'index.js')))
        .digest('hex');
      if (actualSha !== options.expectedEntrySha256) {
        return { ok: false, reason: 'entry-sha256-drift', extVersion, coreVersion, immutable: false, manifestSha256: null };
      }
    } catch {
      return { ok: false, reason: 'entry-unreadable', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
  }

  const manifestPath = options.expectedManifestPath || envFallback.DEEPSTACK_EXPECTED_MANIFEST_PATH || null;
  const expectedManifestSha = options.expectedManifestSha256 || envFallback.DEEPSTACK_EXPECTED_MANIFEST_SHA256 || null;
  const requireImmutable = Boolean(
    options.requireImmutable
    || parseFlagBoolean(envFallback.DEEPSTACK_MANAGED_EXPERIMENTAL)
    || options.managedExperimental,
  );

  if (manifestPath || expectedManifestSha || requireImmutable || options.installMode === 'pinned') {
    if (requireImmutable && typeof envFallback.NODE_OPTIONS === 'string' && envFallback.NODE_OPTIONS.trim()) {
      return { ok: false, reason: 'unsafe-node-options-in-managed-mode', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
    try {
      const [loadedRootReal, targetRootReal] = await Promise.all([
        fs.realpath(defaultDeepstackRoot()),
        fs.realpath(deepstackRoot),
      ]);
      if (loadedRootReal !== targetRootReal) {
        return { ok: false, reason: 'loaded-module-root-mismatch', extVersion, coreVersion, immutable: false, manifestSha256: null };
      }
    } catch {
      return { ok: false, reason: 'loaded-module-root-unresolvable', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
    if (!manifestPath) {
      return { ok: false, reason: 'build-manifest-path-missing', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
    const expectedManifest = await readJsonSafeAsync(manifestPath);
    if (!expectedManifest) {
      return { ok: false, reason: 'build-manifest-unreadable', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
    const core = await loadCoreModulesAsync(deepstackRoot);
    if (!core.buildManifest) {
      return { ok: false, reason: 'core-lib-missing', extVersion, coreVersion, immutable: false, manifestSha256: null };
    }
    const fullCheck = await core.buildManifest.verifyBuildManifestAsync(deepstackRoot, expectedManifest, {
      expectedManifestSha256: expectedManifestSha || undefined,
      loaderDir: options.loaderDir || envFallback.DEEPSTACK_LOADER_DIR || undefined,
      loaderEntryPath: options.loaderEntryPath || envFallback.DEEPSTACK_LOADER_ENTRY || undefined,
      expectedManifestPath: manifestPath,
      runtimeExecutablePath: requireImmutable ? (options.nodePath || process.execPath) : undefined,
      requireImmutable,
      currentUid: options.currentUid,
      checkWritable: options.checkWritable,
    });
    if (!fullCheck.ok) {
      return {
        ok: false,
        reason: fullCheck.reason,
        extVersion,
        coreVersion,
        immutable: fullCheck.immutable,
        manifestSha256: fullCheck.manifestSha256,
      };
    }
    return {
      ok: true,
      reason: null,
      extVersion,
      coreVersion,
      immutable: fullCheck.immutable,
      manifestSha256: fullCheck.manifestSha256,
      fileCount: fullCheck.fileCount,
    };
  }

  return { ok: true, reason: null, extVersion, coreVersion, immutable: false, manifestSha256: null };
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

function validateBatchCommandOutput(res, state = null) {
  const raw = projectCommandResult(res);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !VALID_BATCH_STATUSES.has(raw.status)) {
    return { status: 'UNKNOWN', reason: 'invalid-batch-result-shape', exitCode: res?.exitCode ?? null };
  }
  if (raw.steps !== undefined && !Array.isArray(raw.steps)) {
    return { status: 'UNKNOWN', reason: 'invalid-batch-result-shape', exitCode: res?.exitCode ?? null };
  }
  const authorityAuthorized = Boolean(state?.managedAdmitted && state?.identityTrust === 'authority-authorized');
  return {
    ...raw,
    authorizationBoundary: {
      source: authorityAuthorized ? 'managed-authority-grant' : 'explicit-user-command',
      identityTrust: authorityAuthorized ? 'authority-authorized' : 'caller-declared',
      authorityKind: authorityAuthorized ? (state.managedAuthorityKind || null) : null,
      coordinatorAttested: false,
      reviewerAttested: false,
      formalWriteAuthorized: false,
      formalIntegrationAuthorized: false,
    },
  };
}

function safeNotify(ctx, message, level = 'info') {
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {
    // ignore UI notification errors in headless modes
  }
}

function syncUi(ctx, state, store) {
  try {
    if (!ctx?.ui || !state || !store?.isCurrent(state)) return;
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
  return {
    envProtectedPaths: typeof env.DEEPSTACK_PROTECTED_PATHS === 'string' ? env.DEEPSTACK_PROTECTED_PATHS : '',
    userBashEnv: typeof env.DEEPSTACK_USER_BASH_POLICY === 'string' ? env.DEEPSTACK_USER_BASH_POLICY : '',
    readonlyLock: parseFlagBoolean(env.DEEPSTACK_READONLY_LOCK),
    managedExperimental: parseFlagBoolean(env.DEEPSTACK_MANAGED_EXPERIMENTAL),
    trustConfigPath: typeof env.DEEPSTACK_TRUST_CONFIG === 'string' ? env.DEEPSTACK_TRUST_CONFIG : '',
    grantPath: typeof env.DEEPSTACK_AUTH_GRANT === 'string' ? env.DEEPSTACK_AUTH_GRANT : '',
    revocationPath: typeof env.DEEPSTACK_REVOCATION_SNAPSHOT === 'string' ? env.DEEPSTACK_REVOCATION_SNAPSHOT : '',
  };
}

function parseBatchCommandArgs(rawArgs) {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  let planPath = null;
  let durability = 'strict';
  let allowExternalPlan = false;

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
    } else if (tok === '--allow-external-plan') {
      allowExternalPlan = true;
    } else if (!tok.startsWith('-') && !planPath) {
      planPath = tok;
    } else {
      return { ok: false, error: `unknown option: ${tok}` };
    }
  }
  if (!planPath) {
    return {
      ok: false,
      error: 'Usage: /deepstack-batch [--plan] <plan.json> [--durability strict|relaxed] [--allow-external-plan]',
    };
  }
  return { ok: true, planPath, durability, allowExternalPlan };
}

export function createDeepStackExtension(options = {}) {
  const envFallback = options.env || process.env;
  const fallbackRoot = path.resolve(options.deepstackRoot || envFallback.DEEPSTACK_ROOT || defaultDeepstackRoot());
  let bridgePromise = null;
  let activeBridge = null;
  let unverifiedDrainCount = 0;
  let cachedExtVersion = options.version || null;
  let cachedWebBase = null;
  const managedWatermarksByTrust = new Map();
  const store = createSessionStore();

  async function resolveExtMetaAsync() {
    if (cachedExtVersion && cachedWebBase) {
      return { version: cachedExtVersion, webBase: cachedWebBase };
    }
    const [extPkg, parentPkg] = await Promise.all([
      readJsonSafeAsync(path.join(EXT_DIR, 'package.json')),
      readJsonSafeAsync(path.resolve(EXT_DIR, '../..', 'package.json')),
    ]);
    if (!cachedExtVersion) {
      cachedExtVersion = typeof extPkg?.version === 'string' && extPkg.version.trim()
        ? extPkg.version.trim()
        : '0.3.14';
    }
    // The package may be published under a scope ("@ly-aios/deepstack") while the extension
    // still belongs to the same root package; only the scope is a registry detail.
    const rootPkgName = String(parentPkg?.name ?? '').replace(/^@[^/]+\//, '');
    const isRootPackage = rootPkgName === 'deepstack'
      && Array.isArray(parentPkg?.pi?.extensions)
      && parentPkg.pi.extensions.includes('./extensions/deepstack-pi/index.js');
    const overrideWebBase = typeof options.webBase === 'string'
      && /^\.\/[A-Za-z0-9._/-]+$/.test(options.webBase)
      && !options.webBase.split('/').includes('..')
      ? options.webBase.replace(/\/+$/, '')
      : null;
    cachedWebBase = overrideWebBase || (isRootPackage ? './extensions/deepstack-pi/web' : './web');
    return { version: cachedExtVersion, webBase: cachedWebBase };
  }

  function getWatermarksForTrust(trustConfigPath) {
    const key = trustConfigPath ? path.resolve(trustConfigPath) : '__default__';
    let wm = managedWatermarksByTrust.get(key);
    if (!wm) {
      wm = { lastRevocationEpoch: 0, lastGrantGeneration: 0 };
      managedWatermarksByTrust.set(key, wm);
    }
    return wm;
  }

  async function getBridge() {
    if (activeBridge) return activeBridge;
    if (!bridgePromise) {
      bridgePromise = resolveValidDeepstackRoot(options.deepstackRoot, envFallback).then((root) => {
        activeBridge = createAsyncBridge({
          deepstackRoot: root,
          defaultTimeoutMs: options.timeoutMs ?? 15_000,
          maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
          nodePath: options.nodePath || process.execPath,
          gitExecutable: options.gitExecutable || 'git',
          sourceEnv: envFallback,
        });
        return activeBridge;
      });
    }
    return bridgePromise;
  }

  async function refreshSessionContextAsync(ctx, state, bridge, { allowRebind = true, useCachedBuild = false } = {}) {
    if (!state || state.closed || !store.isCurrent(state)) return state;
    const sessionBridge = bridge.forSession(state.sessionId, state.abortController.signal);
    const effectiveCwd = ctx?.cwd || state.cwd || fallbackRoot;
    const envOpts = readEnvOptions(envFallback);
    const shouldVerifyFullBuild = !useCachedBuild || !state.buildIdentity?.manifestSha256 || !state.buildIdentity?.ok;
    const [gitInfo, buildIdentity] = await Promise.all([
      sessionBridge.resolveGitContextAsync(effectiveCwd),
      shouldVerifyFullBuild
        ? verifyBuildIdentityAsync(bridge.deepstackRoot, options, envFallback)
        : Promise.resolve(state.buildIdentity),
    ]);

    if (!store.isCurrent(state)) return state;
    if (
      allowRebind
      && (effectiveCwd !== state.cwd
        || gitInfo.repoRoot !== state.repoRoot
        || gitInfo.gitCommonDir !== state.gitCommonDir
        || gitInfo.isGitRepo !== state.isGitRepo
        || gitInfo.gitStatus !== state.gitStatus)
    ) {
      store.rebind(state, gitInfo, effectiveCwd);
    }

    const guardConfig = await loadProtectedPathsConfigAsync({
      repoRoot: gitInfo.repoRoot || effectiveCwd,
      envValue: envOpts.envProtectedPaths,
      userBashEnv: envOpts.userBashEnv,
      isGitRepo: gitInfo.isGitRepo,
      gitStatus: gitInfo.gitStatus,
      gitErrorKind: gitInfo.gitErrorKind,
      runGitAsync: sessionBridge.runGitAsync,
      gitOpts: { sessionId: state.sessionId, signal: state.abortController.signal },
    });

    if (!store.isCurrent(state)) return state;
    state.buildIdentity = buildIdentity;
    state.sessionFile = ctx?.sessionManager?.getSessionFile?.() || state.sessionFile || null;
    state.modelLabel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : state.modelLabel;
    state.guardConfig = {
      protectedPathsCount: guardConfig.protectedPaths.length,
      userBashPolicy: guardConfig.userBashPolicy,
      explicitConfigured: guardConfig.explicitConfigured || envOpts.readonlyLock,
      configState: guardConfig.configState,
      configError: guardConfig.configError,
    };

    const wantsManaged = Boolean(options.managedExperimental || envOpts.managedExperimental);
    const core = await loadCoreModulesAsync(bridge.deepstackRoot);
    state.workbenchViewModule = core?.workbenchView || state.workbenchViewModule || null;
    if (wantsManaged) {
      const trustConfigPath = options.trustConfigPath || envOpts.trustConfigPath;
      const grantPath = options.grantPath || envOpts.grantPath;
      const revocationPath = options.revocationPath || envOpts.revocationPath;
      const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
      const auth = (buildIdentity.ok && core.managedAuth)
        ? await core.managedAuth.verifyManagedAuthorizationAsync({
            trustConfigPath,
            grantPath,
            revocationPath,
            workspace: gitInfo.repoRoot || effectiveCwd,
            gitCommonDir: gitInfo.gitCommonDir,
            buildManifestSha256: buildIdentity.manifestSha256,
            buildImmutable: buildIdentity.immutable,
            sessionId: state.sessionId,
            nowMs,
            watermarks: getWatermarksForTrust(trustConfigPath),
            currentUid: options.currentUid,
            checkWritable: options.checkWritable,
          })
        : { ok: false, identityTrust: 'caller-declared', authorityKind: null, reason: buildIdentity.reason, grant: null };

      if (!store.isCurrent(state)) return state;
      state.managedAdmitted = Boolean(buildIdentity.ok && auth.ok);
      state.identityTrust = state.managedAdmitted ? auth.identityTrust : 'caller-declared';
      state.managedAuthorityKind = state.managedAdmitted ? auth.authorityKind : null;
      state.managedAuthReason = state.managedAdmitted ? null : (auth.reason || buildIdentity.reason || 'managed-auth-denied');
      state.managedGrant = state.managedAdmitted ? auth.grant : null;
      // Observable for the external control plane: this is the signed revocation epoch
      // this process actually validated. Cross-restart anti-replay still depends on the
      // control plane persisting a floor in trustConfig (see docs/PI-EXTENSION.md §7).
      state.managedRevocationEpoch = state.managedAdmitted && Number.isInteger(auth.revocationEpoch)
        ? auth.revocationEpoch
        : null;
      state.mode = state.managedAdmitted
        ? 'managed-experimental'
        : ((guardConfig.explicitConfigured || envOpts.readonlyLock) ? 'observe-guarded' : 'observe');
    } else {
      state.managedAdmitted = false;
      state.identityTrust = 'caller-declared';
      state.managedAuthorityKind = null;
      state.managedAuthReason = null;
      state.managedGrant = null;
      state.managedRevocationEpoch = null;
      state.mode = (guardConfig.explicitConfigured || envOpts.readonlyLock) ? 'observe-guarded' : 'observe';
    }

    state.degraded = Boolean(guardConfig.configError)
      || !buildIdentity.ok
      || gitInfo.gitStatus === 'UNKNOWN'
      || (wantsManaged && !state.managedAdmitted);
    state.degradeReason = !buildIdentity.ok
      ? buildIdentity.reason
      : (wantsManaged && !state.managedAdmitted)
        ? state.managedAuthReason
        : guardConfig.configError
          ? guardConfig.configError.message
          : gitInfo.gitStatus === 'UNKNOWN'
            ? (gitInfo.gitErrorKind || 'git-status-unknown')
            : null;

    if (!bridge.isDraining() && gitInfo.repoRoot) {
      const callOpts = { sessionId: state.sessionId, signal: state.abortController.signal, timeoutMs: 3000 };
      const [writerRes, stagedRes] = gitInfo.isGitRepo
        ? await Promise.all([
            bridge.queryWriterStatus(gitInfo.repoRoot, callOpts).catch(() => null),
            bridge.queryStagedInspect(gitInfo.repoRoot, callOpts).catch(() => null),
          ])
        : [null, null];
      if (!store.isCurrent(state)) return state;
      const writerOut = writerRes ? projectCommandResult(writerRes) : null;
      const stagedOut = stagedRes ? projectCommandResult(stagedRes) : null;
      const wbSnap = await collectWorkbenchRuntimeSnapshotAsync({
        repoRoot: gitInfo.repoRoot,
        deepstackRoot: bridge.deepstackRoot,
        writerOut,
        stagedOut,
        guardConfig: state.guardConfig,
        gitStatus: gitInfo.gitStatus,
      });
      if (!store.isCurrent(state)) return state;
      state.readonlySnapshot = {
        ...state.readonlySnapshot,
        ...wbSnap,
        lastBatchStatus: state.readonlySnapshot?.lastBatchStatus ?? null,
      };
      const savedPrefs = await loadWorkbenchPrefsAsync(wbSnap.dsDir);
      if (savedPrefs && store.isCurrent(state)) {
        state.workbenchPrefs = {
          ...(state.workbenchPrefs || {}),
          advisorMode: state.workbenchPrefs?.advisorMode || savedPrefs.advisorMode,
          searchRewriteEnabled: state.workbenchPrefs?.searchRewriteEnabled ?? savedPrefs.searchRewriteEnabled,
          ...(savedPrefs.locale ? { locale: savedPrefs.locale } : {}),
          ...(savedPrefs.viewMode ? { viewMode: savedPrefs.viewMode } : {}),
          ...(savedPrefs.controlProvider ? { controlProvider: savedPrefs.controlProvider } : {}),
          ...(savedPrefs.connectors ? { connectors: savedPrefs.connectors } : {}),
        };
      }
    }
    return state;
  }

  async function initSessionState(ctx, lifecycle = 'session_start', { allowReopen = false } = {}) {
    const bridge = await getBridge();
    const sessionId = resolveSessionId(ctx);
    if (allowReopen) {
      store.clearClosed(sessionId);
    } else if (store.isClosed(sessionId)) {
      return null;
    }
    const existing = store.get(sessionId);
    if (existing) {
      existing.closed = true;
      try { existing.abortController?.abort(); } catch { /* ignore */ }
      const drain = await bridge.drainActiveChildren(500, sessionId);
      if (!drain.drained) unverifiedDrainCount += drain.unverified || drain.remaining || 1;
    }

    const cwd = ctx?.cwd || fallbackRoot;
    const state = store.createOrReplace({
      sessionId,
      sessionFile: ctx?.sessionManager?.getSessionFile?.() || null,
      cwd,
      isGitRepo: false,
      gitStatus: 'NOT_GIT',
    });
    await refreshSessionContextAsync(ctx, state, bridge, { allowRebind: true });
    state.lifecycle = lifecycle;
    syncUi(ctx, state, store);
    return state;
  }

  async function getOrInitState(ctx, lifecycle = 'active') {
    const sessionId = resolveSessionId(ctx);
    if (store.isClosed(sessionId)) return null;
    const existing = store.get(sessionId);
    if (existing && !existing.closed) return existing;
    return initSessionState(ctx, lifecycle, { allowReopen: false });
  }

  async function closeSessionAsync(ctx) {
    const bridge = await getBridge();
    const sessionId = resolveSessionId(ctx);
    const existing = store.get(sessionId);
    if (existing) {
      existing.closed = true;
      try { existing.abortController?.abort(); } catch { /* ignore */ }
    }
    const drain = await bridge.drainActiveChildren(500, sessionId);
    if (!drain.drained) {
      unverifiedDrainCount += drain.unverified || drain.remaining || 1;
      safeNotify(
        ctx,
        `[DeepStack] Session ${sessionId} drain incomplete (remaining=${drain.remaining}, unverified=${drain.unverified}); marking UNKNOWN.`,
        'warning',
      );
    }
    store.markClosed(sessionId);
    clearUi(ctx);
  }

  function isSessionInvalidated(state) {
    return !state || state.closed || !store.isCurrent(state) || state.abortController.signal.aborted;
  }

  function checkManagedToolPermission(grant, rawToolName, toolLower) {
    if (!toolLower) {
      return {
        ok: false,
        reason: '[DeepStack] Blocked unnamed/empty tool invocation in managed mode.',
      };
    }
    const allowedOps = Array.isArray(grant?.allowedOps) ? grant.allowedOps : [];
    const role = grant?.role;
    if (PURE_READ_TOOLS.has(toolLower)) {
      if (allowedOps.includes('read') || allowedOps.includes(toolLower)) return { ok: true };
      return { ok: false, reason: `[DeepStack] Blocked ${rawToolName}: role '${role}' lacks 'read' op in grant allowedOps.` };
    }
    if (WRITE_TOOLS.has(toolLower)) {
      if (role === 'reviewer') {
        return { ok: false, reason: `[DeepStack] Blocked ${rawToolName}: reviewer role is strictly read-only.` };
      }
      if (allowedOps.includes('write') || allowedOps.includes(toolLower)) return { ok: true };
      return { ok: false, reason: `[DeepStack] Blocked ${rawToolName}: role '${role}' lacks 'write' op in grant allowedOps.` };
    }
    if (SHELL_TOOLS.has(toolLower)) {
      if (role === 'reviewer') {
        return { ok: false, reason: `[DeepStack] Blocked ${rawToolName}: reviewer role cannot execute shell tools.` };
      }
      if (allowedOps.includes(toolLower) || (toolLower === 'bash' && allowedOps.includes('exec'))) {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `[DeepStack] Blocked ${rawToolName}: role '${role}' lacks explicit shell op ('${toolLower}'${toolLower === 'bash' ? "|'exec'" : ''}) in grant allowedOps.`,
      };
    }
    // MCP, custom tools, subagents, nested unknown tools: fail closed unless explicitly allowed by exact name or tool:<name>.
    const exactRaw = String(rawToolName || '').trim();
    if (
      allowedOps.includes(toolLower)
      || (exactRaw && allowedOps.includes(exactRaw))
      || allowedOps.includes(`tool:${toolLower}`)
      || (exactRaw && allowedOps.includes(`tool:${exactRaw}`))
    ) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `[DeepStack] Blocked unmanaged/custom tool '${exactRaw || toolLower}': explicit op allowlist required in managed mode.`,
    };
  }

  function advisorBindingFromSnapshot(state) {
    const snap = state.readonlySnapshot || {};
    const sessionAttempt = Number.isInteger(snap.bridgeSession?.attempt) ? snap.bridgeSession.attempt : null;
    const envelopeAttempt = Number.isInteger(snap.attempt) ? snap.attempt : null;
    const mismatch = sessionAttempt !== null && envelopeAttempt !== null && sessionAttempt !== envelopeAttempt;
    return {
      taskId: snap.bridgeSession?.taskId || snap.taskId || null,
      attempt: sessionAttempt ?? envelopeAttempt,
      sessionId: snap.bridgeSession?.sessionRef || null,
      mismatch,
      dsDir: snap.dsDir || null,
    };
  }

  async function syncAdvisorV2StateAsync(state, bridge) {
    const core = await loadCoreModulesAsync(bridge.deepstackRoot);
    const v2 = core?.advisorV2;
    if (!v2) return null;
    const effectiveConfig = core.effectiveConfig && state.repoRoot
      ? await core.effectiveConfig.loadEffectiveConfigAsync({ repoRoot: state.repoRoot })
      : null;
    const mode = resolveAdvisorV2Mode({ prefsMode: state.workbenchPrefs?.advisorMode, effectiveConfig });
    const nativeAdvisorAvailable = options.nativeAdvisorAvailable === true || envFallback.DEEPSTACK_NATIVE_ADVISOR === '1';
    const owner = v2.selectAdvisorOwner({ mode, nativeAdvisorAvailable }).owner;
    const binding = advisorBindingFromSnapshot(state);
    if (!state.advisorV2) {
      let loaded = null;
      let loadError = null;
      if (binding.dsDir) {
        const res = await v2.loadAdvisorV2StateAsync(binding.dsDir);
        if (!res.ok) loadError = res.reason || 'advisor-v2-state-unreadable';
        else if (res.state && res.state.sessionId === state.sessionId) loaded = res.state;
      }
      if (loadError) {
        // Fail closed: never overwrite a corrupt/unknown state file with a fresh budget ledger.
        state.advisorV2LoadError = loadError;
        state.advisorV2 = null;
        return null;
      }
      state.advisorV2LoadError = null;
      state.advisorV2 = loaded || v2.createAdvisorV2State({
        mode, nativeAdvisorAvailable, sessionId: state.sessionId, taskId: binding.taskId, attemptId: binding.attempt,
      });
    }
    state.advisorV2.mode = mode;
    state.advisorV2.owner = owner;
    return { v2, core, binding };
  }

  async function persistAdvisorV2Async(state, core) {
    const binding = advisorBindingFromSnapshot(state);
    if (!binding.dsDir || !state.advisorV2 || !core?.advisorV2) return;
    await core.advisorV2.saveAdvisorV2StateAsync(binding.dsDir, state.advisorV2);
  }

  function advisorDigest(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
  }

  function noControllerState(reason = 'no-control-provider-configured') {
    return {
      configured: false,
      provider: { id: 'none', kind: 'none', status: 'DISCONNECTED', reason, lastSyncAt: null },
      identity: null,
      capabilities: null,
      receipts: [],
      approvals: [],
    };
  }

  async function refreshControllerStateAsync(state, extra = {}) {
    if (!state) return;
    const bridge = await getBridge();
    const core = await loadCoreModulesAsync(bridge.deepstackRoot);
    state.workbenchViewModule = core.workbenchView || null;
    const sdkModule = core.controllerSdk;
    if (!sdkModule) {
      state.controllerState = noControllerState('controller-sdk-unavailable');
      state.controllerSdk = null;
      return;
    }
    const prefs = state.workbenchPrefs || {};
    const providerOption = extra.controllerProvider !== undefined ? extra.controllerProvider : options.controllerProvider;
    let provider = null;
    let providerId = 'none';
    if (providerOption) {
      providerId = options.controllerProviderId || 'external';
      provider = typeof providerOption.execute === 'function'
        ? providerOption
        : sdkModule.createExternalControllerProvider({ providerId, transport: providerOption });
    } else if (prefs.controlProvider === 'local') {
      provider = sdkModule.createLocalControllerProvider({ repoRoot: state.repoRoot || state.cwd });
    }
    if (!provider) {
      state.controllerState = noControllerState();
      state.controllerSdk = null;
      return;
    }
    const identity = {
      role: 'Controller',
      clientId: `pi-web:${state.sessionId || 'local'}`,
      hostId: 'pi-web',
    };
    const dsDir = state.readonlySnapshot?.dsDir || null;
    if (!dsDir) {
      state.controllerSdk = null;
      state.controllerState = {
        configured: true,
        provider: { id: provider.id, kind: provider.kind, status: 'DISCONNECTED', reason: 'repository-state-dir-unavailable', lastSyncAt: null },
        identity,
        capabilities: null,
        receipts: [],
        approvals: [],
      };
      return;
    }
    try {
      const sdk = sdkModule.createControllerSdk({
        provider,
        identity,
        storeDir: path.join(dsDir, 'controller'),
        ...(typeof options.now === 'function' ? { now: options.now } : {}),
      });
      const snap = await sdk.snapshot({ receiptLimit: 20 });
      if (!store.isCurrent(state)) return;
      state.controllerSdk = sdk;
      state.controllerState = {
        configured: true,
        ...snap,
        ...(extra.remoteData ? { remoteData: extra.remoteData } : {}),
      };
    } catch {
      state.controllerSdk = null;
      state.controllerState = {
        configured: true,
        provider: { id: provider.id, kind: provider.kind, status: 'UNKNOWN', reason: 'controller-snapshot-error', lastSyncAt: null },
        identity,
        capabilities: null,
        receipts: [],
        approvals: [],
      };
    }
  }

  async function pollAdvisorRequestOutcomeAsync(core, dsDir, requestId, state, timeoutMs) {
    const registry = core?.advisorRequestRegistry;
    if (!registry || typeof registry.readAdvisorRegistryAsync !== 'function') {
      return { found: false, reason: 'advisor-registry-unavailable' };
    }
    const limit = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.min(Math.floor(timeoutMs), 300000) : 30000;
    const deadline = Date.now() + limit;
    for (;;) {
      if (state && !store.isCurrent(state)) return { found: false, reason: 'advisor-session-superseded' };
      if (state && state.advisorV2?.pending?.requestId !== requestId) {
        return { found: false, reason: 'advisor-session-superseded' };
      }
      const read = await registry.readAdvisorRegistryAsync(dsDir).catch(() => null);
      if (read?.ok && read.registry) {
        const item = (read.registry.requests || []).find((r) => r && (r.id === requestId || r.requestId === requestId));
        if (item && item.status !== 'PENDING_ADVISOR') return { found: true, item };
      }
      if (Date.now() >= deadline) return { found: false, reason: 'timeout' };
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
    }
  }

  async function awaitAdvisorV2OutcomeAsync(adv, state, requestId, now) {
    const v2 = adv.v2;
    if (!state.advisorV2?.pending || state.advisorV2.pending.requestId !== requestId) return null;
    const timeoutMs = state.advisorV2.policy?.timeoutMs ?? 30000;
    const poll = await pollAdvisorRequestOutcomeAsync(adv.core, adv.binding.dsDir, requestId, state, timeoutMs);
    if (!poll.found) {
      if (poll.reason === 'advisor-session-superseded') return null;
      const cancelled = v2.cancelAdvisorV2Pending(state.advisorV2, {
        reason: poll.reason === 'timeout' ? 'timeout' : 'cancelled',
        now,
      });
      state.advisorV2 = cancelled.state;
      return { accepted: false, status: cancelled.state.lastOutcome?.status || 'TIMEOUT', reason: poll.reason };
    }
    const item = poll.item;
    if (item.status === 'ANSWERED') {
      const result = v2.recordAdvisorV2Result(state.advisorV2, {
        requestId,
        outcome: 'ANSWERED',
        concerns: Array.isArray(item.risks) ? item.risks : [],
        recommendation: typeof item.recommendation === 'string' ? item.recommendation : '',
        usage: 'UNKNOWN',
        now,
      });
      state.advisorV2 = result.state;
      return result;
    }
    const result = v2.recordAdvisorV2Result(state.advisorV2, {
      requestId,
      outcome: 'ERROR',
      recommendation: typeof item.failureReason === 'string'
        ? item.failureReason
        : `advisor-request-${String(item.status || 'not-answered').toLowerCase()}`,
      usage: 'UNKNOWN',
      now,
    });
    state.advisorV2 = result.state;
    return result;
  }

  async function dispatchAdvisorV2ConsultAsync(adv, state, decision, question, now) {
    const binding = adv.binding;
    if (binding.mismatch) return { ok: false, reason: 'advisor-binding-mismatch' };
    if (!binding.taskId || !Number.isInteger(binding.attempt) || !binding.sessionId) return { ok: false, reason: 'advisor-binding-unbound' };
    if (!binding.dsDir) return { ok: false, reason: 'advisor-registry-unavailable' };
    const registry = adv.core?.advisorRequestRegistry;
    if (!registry || typeof registry.registerAdvisorRequestAsync !== 'function') {
      return { ok: false, reason: 'advisor-registry-unavailable' };
    }
    const bounded = adv.v2.buildAdvisorV2RequestPayload({
      taskId: binding.taskId,
      attempt: binding.attempt,
      trigger: decision.kind,
      question,
      evidence: {
        sessionId: binding.sessionId,
        step: decision.request.step,
        fingerprint: decision.request.fingerprint,
        lastAssistantExcerpt: state.lastAssistantExcerpt || null,
        gitStatus: state.gitStatus || null,
        preflightTier: state.preflight?.riskTier || null,
      },
      policy: state.advisorV2.policy,
    });
    const item = {
      id: decision.requestId,
      requestId: decision.requestId,
      requestFingerprint: decision.request.fingerprint,
      kind: 'advisor_consult',
      executionKind: `advisor-v2-${decision.kind}`,
      status: 'PENDING_ADVISOR',
      readOnly: true,
      taskId: binding.taskId,
      attempt: binding.attempt,
      sessionId: binding.sessionId,
      requestedBy: { clientId: state.sessionId, hostId: 'pi', role: 'Worker' },
      question: bounded.request.payload?.question || question,
      evidence: bounded.request.payload?.evidence || null,
      boundedBytes: bounded.request.boundedBytes,
      truncated: bounded.request.truncated,
      createdAt: now,
    };
    const registration = await registry.registerAdvisorRequestAsync(binding.dsDir, {
      item,
      verify: () => verifyAdvisorBindingAsync(state.repoRoot, {
        taskId: binding.taskId, attempt: binding.attempt, sessionId: binding.sessionId,
      }),
    }).catch(() => null);
    if (!registration || registration.ok !== true) {
      return { ok: false, reason: (registration && registration.reason) || 'advisor-registration-failed' };
    }
    return { ok: true, requestId: decision.requestId };
  }

  async function recordAdvisorStepAsync(adv, state, step, now) {
    const recorded = adv.v2.recordAdvisorV2AssistantMessage(state.advisorV2, { ...step, now });
    state.advisorV2 = recorded.state;
    if (!recorded.stepRecorded) return false;
    state.lastAssistantExcerpt = step.textPreview || null;
    if (state.advisorV2.mode === 'bounded-auto' && state.advisorV2.owner === 'extension') {
      const decision = adv.v2.evaluateAdvisorV2AfterStep(state.advisorV2, { finalDeliveryRequested: false, now });
      state.advisorV2 = decision.state;
      if (decision.action === 'consult') {
        const dispatched = await dispatchAdvisorV2ConsultAsync(
          adv, state, decision,
          `Automatic ${decision.kind} advisor review at step ${decision.request.step}.`, now,
        );
        if (!dispatched.ok) {
          const cancelled = adv.v2.cancelAdvisorV2Pending(state.advisorV2, { reason: 'cancelled', now });
          state.advisorV2 = cancelled.state;
          state.advisorV2.lastOutcome = { ...(state.advisorV2.lastOutcome || {}), status: 'ERROR', failureReason: dispatched.reason };
        }
      }
    }
    return true;
  }

  function syncAdvisorToolExposure(pi, state) {
    try {
      if (!pi || typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
      const active = pi.getActiveTools();
      if (!Array.isArray(active)) return;
      const owner = state?.advisorV2?.owner || 'none';
      // Native owner: the host's native advisor tool is authoritative; never remove or replace it.
      if (owner === 'native') return;
      const shouldExpose = owner === 'extension' && state.advisorV2.mode === 'manual';
      const hasTool = active.includes('advisor_consult');
      if (shouldExpose && !hasTool) pi.setActiveTools([...active, 'advisor_consult']);
      else if (!shouldExpose && hasTool) pi.setActiveTools(active.filter((name) => name !== 'advisor_consult'));
    } catch {
      // Tool exposure is best-effort; consult policy still fails closed inside the tool handler.
    }
  }

  function register(pi) {
    pi.on('session_start', async (event, ctx) => {
      await initSessionState(ctx, `session_start:${event?.reason || 'startup'}`, { allowReopen: true });
    });

    pi.on('model_select', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'model_select');
      if (!state) return;
      if (event?.model) {
        state.modelLabel = `${event.model.provider}/${event.model.id}`;
      }
      syncUi(ctx, state, store);
    });

    pi.on('before_agent_start', async (event, ctx) => {
      const bridge = await getBridge();
      const state = await getOrInitState(ctx, 'before_agent_start');
      if (!state) return undefined;
      await refreshSessionContextAsync(ctx, state, bridge);
      if (!store.isCurrent(state)) return undefined;

      const prompt = event?.messageType === 'user'
        ? event.prompt
        : event?.messageType === 'custom'
          ? (typeof event.message?.content === 'string' ? event.message.content : '')
          : '';
      // Pure CPU in-process preflight: 0 extra LLM calls, 0 writes, 0 prompt bloat.
      const core = await loadCoreModulesAsync(bridge.deepstackRoot);
      state.preflight = core.modelPolicy
        ? core.modelPolicy.evaluateModelPolicy(prompt || 'read-only check', { independentReview: 'unknown' })
        : { riskTier: 'UNKNOWN', route: 'unknown' };
      state.lastAborted = false;
      state.lifecycle = 'running';
      try {
        const adv = await syncAdvisorV2StateAsync(state, bridge);
        if (adv && store.isCurrent(state)) {
          // New user message = new advisor turn: resets step accounting and invalidates pending advice.
          if (event?.messageType === 'user') {
            const binding = adv.binding;
            const turn = adv.v2.beginAdvisorV2Turn(state.advisorV2, {
              sessionId: state.sessionId,
              taskId: binding.mismatch ? null : binding.taskId,
              attemptId: binding.mismatch ? null : binding.attempt,
              userMessageId: event?.messageId || event?.id || null,
            });
            state.advisorV2 = turn.state;
            await persistAdvisorV2Async(state, adv.core);
          }
          // On-demand mode exposes the advisor tool; proactive/off/native/corrupt modes remove it.
          syncAdvisorToolExposure(pi, state);
        } else if (store.isCurrent(state)) {
          // Corrupt/unavailable state fails closed for the extension tool, but a host-owned
          // native advisor tool must still be preserved.
          const nativeAdvisor = options.nativeAdvisorAvailable === true || envFallback.DEEPSTACK_NATIVE_ADVISOR === '1';
          syncAdvisorToolExposure(pi, { advisorV2: { owner: nativeAdvisor ? 'native' : 'none', mode: 'off' } });
        }
      } catch {
        // Advisor bookkeeping must never break agent start.
      }
      syncUi(ctx, state, store);
      return undefined;
    });

    pi.on('tool_call', async (event, ctx) => {
      const sessionId = resolveSessionId(ctx);
      if (store.isClosed(sessionId)) {
        return {
          block: true,
          reason: `[DeepStack] Blocked late tool_call: session ${sessionId} is closed or invalidated.`,
        };
      }
      const bridge = await getBridge();
      const state = await getOrInitState(ctx, 'tool_call');
      const envOpts = readEnvOptions(envFallback);
      const toolLower = String(event?.toolName || '').trim().toLowerCase();
      const isWrite = WRITE_TOOLS.has(toolLower);
      const wantsManaged = Boolean(options.managedExperimental || envOpts.managedExperimental);

      try {
        if (isSessionInvalidated(state)) {
          return {
            block: true,
            reason: `[DeepStack] Blocked tool_call: session ${sessionId} was invalidated.`,
          };
        }

        // In Managed mode EVERY tool invocation (read, write, shell, MCP, custom, subagent, nested)
        // undergoes lightweight hot build/auth/revocation + strict allowedOps checks.
        if (isWrite || wantsManaged) {
          await refreshSessionContextAsync(ctx, state, bridge, { useCachedBuild: wantsManaged });
          if (isSessionInvalidated(state)) {
            return {
              block: true,
              reason: `[DeepStack] Blocked tool_call: session ${sessionId} invalidated during authorization check.`,
            };
          }
          if (!state.buildIdentity?.ok) {
            state.guardStats.blocked += 1;
            syncUi(ctx, state, store);
            return {
              block: true,
              reason: `[DeepStack] Blocked tool: extension/core build identity mismatch (${state.buildIdentity?.reason || 'drift'}).`,
            };
          }
          if (wantsManaged) {
            if (!state.managedAdmitted) {
              state.guardStats.blocked += 1;
              syncUi(ctx, state, store);
              return {
                block: true,
                reason: `[DeepStack] Blocked in managed mode: authorization failed (${state.managedAuthReason || 'denied'}).`,
              };
            }
            const opPerm = checkManagedToolPermission(state.managedGrant, event?.toolName, toolLower);
            if (!opPerm.ok) {
              state.guardStats.blocked += 1;
              state.guardStats.lastDecision = {
                toolName: event?.toolName || 'unknown',
                parentToolCallId: event?.parentToolCallId || null,
                coverage: 'managed-op-denied',
                blocked: true,
                code: 'managed-op-denied',
              };
              syncUi(ctx, state, store);
              return {
                block: true,
                reason: opPerm.reason,
              };
            }
          }
        }

        const sessionBridge = bridge.forSession(state.sessionId, state.abortController.signal);
        const verdict = await evaluateToolCallGuardAsync({
          toolName: event?.toolName,
          input: event?.input,
          cwd: ctx?.cwd || state.cwd,
          repoRoot: state.repoRoot,
          isGitRepo: state.isGitRepo,
          gitStatus: state.gitStatus,
          gitErrorKind: state.gitErrorKind,
          envValue: envOpts.envProtectedPaths,
          readonlyLock: envOpts.readonlyLock,
          runGitAsync: sessionBridge.runGitAsync,
          gitOpts: { sessionId: state.sessionId, signal: state.abortController.signal },
        });
        if (isSessionInvalidated(state)) {
          return {
            block: true,
            reason: `[DeepStack] Blocked tool_call: session ${sessionId} invalidated during guard evaluation.`,
          };
        }

        state.guardStats.lastDecision = {
          toolName: event?.toolName || 'unknown',
          parentToolCallId: event?.parentToolCallId || null,
          coverage: verdict.coverage,
          blocked: Boolean(verdict.block),
          code: verdict.code || null,
        };

        if (verdict.block) {
          state.guardStats.blocked += 1;
          if (['invalid-hook-config', 'workspace-unavailable', 'git-status-unknown'].includes(verdict.code)) {
            state.degraded = true;
            state.degradeReason = verdict.code;
          }
          syncUi(ctx, state, store);
          return { block: true, reason: verdict.reason };
        }

        if (verdict.coverage?.startsWith('unknown-')) {
          state.guardStats.unknownCoverage += 1;
        } else {
          state.guardStats.allowed += 1;
        }
        if (toolLower === 'bash' && state.workbenchPrefs?.searchRewriteEnabled === true && typeof event?.input?.command === 'string') {
          const core = await loadCoreModulesAsync(bridge.deepstackRoot);
          if (core.searchRewrite?.rewriteSearchCommand) {
            // R2-05: wire tool availability so the rewrite signal stays honest on
            // hosts without rg/fd. Cached on state (mirrors the searchStats lazy-init
            // pattern; no module globals), fail-closed to false on any probe error.
            state.searchToolAvailability = state.searchToolAvailability || {};
            const probeTool = (bin) => {
              if (!state.searchToolAvailability[bin]) {
                state.searchToolAvailability[bin] = new Promise((resolve) => {
                  try {
                    const child = spawn(bin, ['--version'], { shell: false, stdio: 'ignore', timeout: 3000 });
                    child.on('error', () => resolve(false));
                    child.on('close', (code) => resolve(code === 0));
                  } catch {
                    resolve(false);
                  }
                });
              }
              return state.searchToolAvailability[bin];
            };
            const [hasRg, hasFd] = await Promise.all([probeTool('rg'), probeTool('fd')]);
            const rw = core.searchRewrite.rewriteSearchCommand(event.input.command, { enabled: true, hasRg, hasFd });
            state.searchStats = state.searchStats || { inspected: 0, rewrites: 0 };
            state.searchStats.inspected += 1;
            if (rw.rewritten) state.searchStats.rewrites += 1;
          }
        }
        syncUi(ctx, state, store);
        return undefined;
      } catch (error) {
        state.degraded = true;
        state.degradeReason = 'guard-exception';
        state.guardStats.blocked += 1;
        syncUi(ctx, state, store);
        return {
          block: true,
          reason: `[DeepStack] Fail-closed guard error: ${error.message}`,
        };
      }
    });

    pi.on('user_bash', async (event, ctx) => {
      // P2-1: hosts surface a thrown handler differently (Pi RPC returns an extension
      // error; interactive mode catches and skips local execution). Do not depend on
      // host-specific behavior: always return an explicit fail-closed result instead.
      let state = null;
      try {
        const sessionId = resolveSessionId(ctx);
        if (store.isClosed(sessionId)) {
          return {
            result: {
              output: `[DeepStack] user_bash blocked: session ${sessionId} is closed or invalidated.`,
              exitCode: 126,
              cancelled: false,
              truncated: false,
            },
          };
        }
        const bridge = await getBridge();
        state = await getOrInitState(ctx, 'user_bash');
        const envOpts = readEnvOptions(envFallback);
        const wantsManaged = Boolean(options.managedExperimental || envOpts.managedExperimental);
        await refreshSessionContextAsync(ctx, state, bridge, { useCachedBuild: wantsManaged });
        if (isSessionInvalidated(state)) {
          return {
            result: {
              output: `[DeepStack] user_bash blocked: session ${sessionId} was invalidated during authorization check.`,
              exitCode: 126,
              cancelled: false,
              truncated: false,
            },
          };
        }
        if (!state.buildIdentity?.ok) {
          state.guardStats.userBashBlocked += 1;
          state.guardStats.blocked += 1;
          syncUi(ctx, state, store);
          return {
            result: {
              output: `[DeepStack] user_bash blocked: build identity mismatch (${state.buildIdentity?.reason || 'drift'}).`,
              exitCode: 126,
              cancelled: false,
              truncated: false,
            },
          };
        }
        if (wantsManaged) {
          if (!state.managedAdmitted) {
            state.guardStats.userBashBlocked += 1;
            state.guardStats.blocked += 1;
            syncUi(ctx, state, store);
            return {
              result: {
                output: `[DeepStack] user_bash blocked in managed mode: authorization failed (${state.managedAuthReason || 'denied'}).`,
                exitCode: 126,
                cancelled: false,
                truncated: false,
              },
            };
          }
          const allowedOps = state.managedGrant?.allowedOps || [];
          if (state.managedGrant?.role === 'reviewer' || (!allowedOps.includes('user_bash') && !allowedOps.includes('bash'))) {
            state.guardStats.userBashBlocked += 1;
            state.guardStats.blocked += 1;
            syncUi(ctx, state, store);
            return {
              result: {
                output: `[DeepStack] user_bash blocked: role '${state.managedGrant?.role}' lacks user_bash/bash permission in grant.`,
                exitCode: 126,
                cancelled: false,
                truncated: false,
              },
            };
          }
        }
        const verdict = evaluateUserBashPolicy({
          command: event?.command,
          excludeFromContext: event?.excludeFromContext,
          policy: state.guardConfig.userBashPolicy,
          readonlyLock: envOpts.readonlyLock,
          configError: state.guardConfig.configError,
        });
        if (verdict.block) {
          state.guardStats.userBashBlocked += 1;
          syncUi(ctx, state, store);
          return { result: verdict.result };
        }
        state.guardStats.userBashObserved += 1;
        syncUi(ctx, state, store);
        return undefined;
      } catch (error) {
        if (state) {
          try {
            state.degraded = true;
            state.degradeReason = 'user-bash-exception';
            state.guardStats.userBashBlocked += 1;
            state.guardStats.blocked += 1;
            syncUi(ctx, state, store);
          } catch {
            // UI/state bookkeeping must never turn a fail-closed block into execution.
          }
        }
        return {
          result: {
            output: `[DeepStack] Fail-closed user_bash error: ${error?.message || 'unknown error'}`,
            exitCode: 126,
            cancelled: false,
            truncated: false,
          },
        };
      }
    });

    pi.on('message_end', async (event, ctx) => {
      // Real Pi runs with tool loops emit multiple completed assistant messages per agent_end;
      // each completed assistant message is one step (never tool results or streaming fragments).
      const step = summarizeAssistantMessage(event?.message);
      if (!step) return;
      const state = await getOrInitState(ctx, 'message_end');
      if (!state) return;
      try {
        const bridge = await getBridge();
        const adv = await syncAdvisorV2StateAsync(state, bridge);
        if (adv && store.isCurrent(state)) {
          const now = new Date().toISOString();
          if (await recordAdvisorStepAsync(adv, state, step, now)) {
            await persistAdvisorV2Async(state, adv.core);
            syncUi(ctx, state, store);
          }
        }
      } catch {
        // Advisor bookkeeping must never break message_end.
      }
    });

    pi.on('agent_end', async (_event, ctx) => {
      const state = await getOrInitState(ctx, 'agent_end_pending');
      if (!state) return;
      state.lifecycle = 'agent_end_pending';
      try {
        // Fallback for hosts/tests that deliver completed assistant messages only in agent_end.
        // Duplicate messages already recorded by message_end are skipped by their stable id.
        const bridge = await getBridge();
        const adv = await syncAdvisorV2StateAsync(state, bridge);
        const steps = adv ? summarizeAssistantStepsFromEvent(_event) : [];
        if (adv && steps.length > 0 && store.isCurrent(state)) {
          const now = new Date().toISOString();
          let changed = false;
          for (const step of steps) {
            if (await recordAdvisorStepAsync(adv, state, step, now)) changed = true;
          }
          if (changed) await persistAdvisorV2Async(state, adv.core);
        }
      } catch {
        // Advisor bookkeeping must never break agent_end.
      }
      syncUi(ctx, state, store);
    });

    pi.on('agent_before_settle', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'settling');
      if (!state) return undefined;
      state.lifecycle = event?.continue ? 'continuing' : 'settling';
      let continuation = null;
      try {
        const bridge = await getBridge();
        const adv = await syncAdvisorV2StateAsync(state, bridge);
        if (adv && adv.core && state.advisorV2 && store.isCurrent(state)) {
          const now = new Date().toISOString();
          const v2 = adv.v2;
          const st = state.advisorV2;
          const binding = adv.binding;
          // Pause settlement while an earlier periodic/manual consult is still pending.
          if (st.pending && st.owner === 'extension' && st.mode !== 'off') {
            await awaitAdvisorV2OutcomeAsync(adv, state, st.pending.requestId, now);
          }
          // Final review before delivery (bounded-auto only, after a new substantive step).
          const completed = event?.outcome === undefined || event?.outcome === 'completed';
          const cur = state.advisorV2;
          const hasNewStep = cur.lastReviewedStep === null || cur.stepsThisTurn > cur.lastReviewedStep;
          if (completed && cur.mode === 'bounded-auto' && cur.owner === 'extension'
            && cur.stepsThisTurn > 0 && hasNewStep && cur.finalGate?.status !== 'CLEARED') {
            const decision = v2.evaluateAdvisorV2AfterStep(cur, { finalDeliveryRequested: true, now });
            state.advisorV2 = decision.state;
            if (decision.action === 'consult') {
              const dispatched = await dispatchAdvisorV2ConsultAsync(
                adv, state, decision,
                `Final delivery advisor review at step ${decision.request.step}.`, now,
              );
              if (!dispatched.ok) {
                const cancelled = v2.cancelAdvisorV2Pending(state.advisorV2, { reason: 'cancelled', now });
                state.advisorV2 = cancelled.state;
                state.advisorV2.lastOutcome = { ...(state.advisorV2.lastOutcome || {}), status: 'ERROR', failureReason: dispatched.reason };
              } else {
                const result = await awaitAdvisorV2OutcomeAsync(adv, state, decision.requestId, now);
                const after = state.advisorV2;
                if (result?.status === 'CONCERNS'
                  && after.correctionRounds <= after.policy.maxCorrectionRounds
                  && after.noProgressStreak < after.policy.maxNoProgressReviews) {
                  const concerns = (after.lastOutcome?.concerns || []).slice(0, 4).map((c) => String(c).slice(0, 300));
                  continuation = {
                    continue: true,
                    entries: [{
                      type: 'custom_message',
                      customType: 'deepstack-advisor',
                      content: `[DeepStack Advisor] Material concerns before final delivery: ${concerns.join('; ') || 'see state'}. Address them with a bounded correction, then finish.`,
                      display: true,
                    }],
                  };
                }
              }
            }
          }
          await persistAdvisorV2Async(state, adv.core);
        }
      } catch {
        // Advisor bookkeeping must never break settlement.
      }
      syncUi(ctx, state, store);
      return continuation || undefined;
    });


    pi.on('agent_settled', async (event, ctx) => {
      const state = await getOrInitState(ctx, 'settled');
      if (!state) return;
      // R12-02: agent_settled is NOT delivery success and NEVER auto-records verify/review.
      const aborted = event?.aborted === true;
      state.lastAborted = aborted;
      state.lifecycle = aborted ? 'aborted' : 'settled';
      syncUi(ctx, state, store);
    });

    pi.on('session_before_switch', async (_event, ctx) => {
      await closeSessionAsync(ctx);
    });

    pi.on('session_shutdown', async (_event, ctx) => {
      await closeSessionAsync(ctx);
    });

    pi.registerCommand('deepstack-status', {
      description: '只读查看 DeepStack 状态、写入租约、暂存区检查与可选任务校验',
      handler: async (args, ctx) => {
        const sessionId = resolveSessionId(ctx);
        if (store.isClosed(sessionId)) {
          safeNotify(ctx, `[DeepStack] Refusing status update on closed session ${sessionId}.`, 'warning');
          return;
        }
        const bridge = await getBridge();
        const state = await getOrInitState(ctx, 'command:status');
        if (!state) return;
        await refreshSessionContextAsync(ctx, state, bridge);
        const targetRepo = state.repoRoot || state.cwd;
        const taskId = String(args || '').trim() || null;
        const callOpts = { sessionId: state.sessionId, signal: state.abortController.signal };
        const liveness = acquireOptionalLiveness(state.sessionId, state.sessionFile);
        try {
          const [writer, staged, envelope] = await Promise.all([
            bridge.queryWriterStatus(targetRepo, callOpts),
            bridge.queryStagedInspect(targetRepo, callOpts),
            taskId
              ? bridge.queryEnvelopeVerify(targetRepo, taskId, { verifyGitObjects: true, ...callOpts })
              : Promise.resolve(null),
          ]);
          if (!store.isCurrent(state)) return;

          const writerOut = projectCommandResult(writer);
          const stagedOut = projectCommandResult(staged);
          const envelopeOut = envelope ? projectCommandResult(envelope) : null;

          state.readonlySnapshot = {
            writerStatus: writerOut.status,
            stagedStatus: stagedOut.status,
            lastBatchStatus: state.readonlySnapshot.lastBatchStatus,
          };
          syncUi(ctx, state, store);

          const summary = {
            mode: state.mode,
            managedAdmitted: state.managedAdmitted,
            managedAuthorityKind: state.managedAuthorityKind,
            managedAuthReason: state.managedAuthReason,
            managedRevocationEpoch: state.managedRevocationEpoch,
            identityTrust: state.identityTrust,
            sessionId: state.sessionId,
            repoRoot: state.repoRoot,
            gitStatus: state.gitStatus,
            buildIdentity: state.buildIdentity,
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
      description: '异步执行已授权的治理批处理 JSON 计划文件',
      handler: async (args, ctx) => {
        const sessionId = resolveSessionId(ctx);
        if (store.isClosed(sessionId)) {
          safeNotify(ctx, `[DeepStack] BLOCKED batch plan: session ${sessionId} is closed or invalidated.`, 'error');
          return;
        }
        const bridge = await getBridge();
        const state = await getOrInitState(ctx, 'command:batch');
        const envOpts = readEnvOptions(envFallback);
        const wantsManaged = Boolean(options.managedExperimental || envOpts.managedExperimental);
        await refreshSessionContextAsync(ctx, state, bridge, { useCachedBuild: wantsManaged });
        if (isSessionInvalidated(state)) return;

        if (!state.buildIdentity?.ok) {
          safeNotify(ctx, `[DeepStack] Refusing batch: build identity mismatch (${state.buildIdentity?.reason}).`, 'error');
          return;
        }

        const parsedArgs = parseBatchCommandArgs(args);
        if (!parsedArgs.ok) {
          safeNotify(ctx, `[DeepStack] ${parsedArgs.error}`, 'error');
          return;
        }

        const baseRoot = state.repoRoot || state.cwd;
        const resolvedPlan = path.isAbsolute(parsedArgs.planPath)
          ? parsedArgs.planPath
          : path.resolve(state.cwd, parsedArgs.planPath);

        let planStat;
        try {
          planStat = await fs.lstat(resolvedPlan);
        } catch (error) {
          safeNotify(ctx, `[DeepStack] Cannot load batch plan: ${error.message}`, 'error');
          return;
        }
        if (planStat.isSymbolicLink() || !planStat.isFile()) {
          safeNotify(ctx, '[DeepStack] Refusing batch plan: path must be a regular non-symlink file.', 'error');
          return;
        }
        if (planStat.size > MAX_PLAN_BYTES) {
          safeNotify(ctx, `[DeepStack] Refusing batch plan: size ${planStat.size} exceeds ${MAX_PLAN_BYTES} bytes.`, 'error');
          return;
        }
        if (!parsedArgs.allowExternalPlan) {
          const pathCheck = await resolvePathCandidatesAsync(baseRoot, state.cwd, resolvedPlan);
          if (pathCheck.outsideRepo) {
            safeNotify(ctx, '[DeepStack] Refusing batch plan outside repository (pass --allow-external-plan to override).', 'error');
            return;
          }
        }

        let plan;
        try {
          plan = JSON.parse(await fs.readFile(resolvedPlan, 'utf8'));
        } catch (error) {
          safeNotify(ctx, `[DeepStack] Cannot parse batch plan JSON: ${error.message}`, 'error');
          return;
        }

        const planCheck = validateBatchPlan(plan);
        if (!planCheck.ok) {
          safeNotify(ctx, `[DeepStack] Invalid batch plan: ${planCheck.error}`, 'error');
          return;
        }

        const claims = inspectBatchPlanClaims(plan, state.sessionId);
        if (wantsManaged) {
          if (!state.managedAdmitted) {
            state.readonlySnapshot.lastBatchStatus = 'BLOCKED';
            syncUi(ctx, state, store);
            safeNotify(ctx, `[DeepStack] BLOCKED batch plan: managed authorization failed (${state.managedAuthReason || 'denied'}).`, 'error');
            return;
          }
          const coreBatch = await loadCoreModulesAsync(bridge.deepstackRoot);
          const batchAuthz = coreBatch.managedAuth
            ? coreBatch.managedAuth.authorizeBatchPlanForGrant(plan, state.managedGrant)
            : { ok: false, reason: 'core-managed-auth-missing' };
          if (!batchAuthz.ok) {
            state.readonlySnapshot.lastBatchStatus = 'BLOCKED';
            syncUi(ctx, state, store);
            safeNotify(ctx, `[DeepStack] BLOCKED batch plan (${batchAuthz.reason}) for grant role '${state.managedGrant?.role}'.`, 'error');
            return;
          }
        }
        if (envOpts.readonlyLock && !isReadOnlyBatchPlan(plan)) {
          state.readonlySnapshot.lastBatchStatus = 'BLOCKED';
          syncUi(ctx, state, store);
          safeNotify(ctx, '[DeepStack] BLOCKED mutating batch plan: DEEPSTACK_READONLY_LOCK is active.', 'error');
          return;
        }
        if (claims.selfSessionReview) {
          state.readonlySnapshot.lastBatchStatus = 'BLOCKED';
          syncUi(ctx, state, store);
          safeNotify(ctx, '[DeepStack] BLOCKED batch plan: self-session review is unsupported.', 'error');
          return;
        }
        if (isSessionInvalidated(state)) return;

        const liveness = acquireOptionalLiveness(state.sessionId, state.sessionFile);
        try {
          const res = await bridge.runGovernanceBatch(baseRoot, plan, {
            durability: parsedArgs.durability,
            sessionId: state.sessionId,
            signal: state.abortController.signal,
          });
          if (!store.isCurrent(state)) return;

          const batchOut = validateBatchCommandOutput(res, state);
          state.readonlySnapshot.lastBatchStatus = batchOut.status;
          syncUi(ctx, state, store);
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
      description: 'R12-05/R12-07 回滚预检：暂停桥接、排空子任务并检查会话、租约与任务',
      handler: async (_args, ctx) => {
        const bridge = await getBridge();
        const sessionId = resolveSessionId(ctx);
        const state = store.isClosed(sessionId) ? null : await getOrInitState(ctx, 'command:rollback-check');
        if (state && !bridge.isDraining()) {
          await refreshSessionContextAsync(ctx, state, bridge);
        }

        bridge.setDraining(true);
        const drain = await bridge.drainActiveChildren(1500, null, { all: true });
        if (!drain.drained) unverifiedDrainCount += drain.unverified || drain.remaining || 1;
        if (state && !store.isCurrent(state)) return;

        const otherActiveSessions = store.activeSessionIds().filter((id) => id !== sessionId);
        const readiness = await inspectRollbackReadinessAsync({
          repo: state?.repoRoot || state?.cwd || ctx?.cwd || fallbackRoot,
          bridge,
          drainResult: drain,
          otherActiveSessions,
          unverifiedDrainCount,
          executionStopped: true,
        });
        if (state && !store.isCurrent(state)) return;

        const report = {
          draining: bridge.isDraining(),
          drained: drain.drained,
          remainingChildren: drain.remaining,
          unverifiedChildren: drain.unverified,
          ...readiness,
          guidance: readiness.safeToUninstall
            ? 'No active children, pending tasks/locks, other sessions, or held lease. Safe to disable or run install.mjs --uninstall --repo <repo>.'
            : `Unsafe to rollback (${readiness.blockers.join(', ')}). Resolve pending state before uninstalling; never auto-delete locks.`,
        };
        safeNotify(
          ctx,
          `[DeepStack rollback-check] ${JSON.stringify(report)}`,
          readiness.safeToUninstall ? 'info' : 'warning',
        );
      },
    });

    if (typeof pi.registerTool === 'function') {
      pi.registerTool({
        name: 'deepstack_status',
        description: '只读返回 DeepStack 治理、租约、恢复与性能状态快照。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
          const sessionId = resolveSessionId(ctx);
          const state = store.isClosed(sessionId) ? null : await getOrInitState(ctx, 'tool:deepstack_status');
          const { version: resolvedVersion } = await resolveExtMetaAsync();
          const snap = buildWorkbenchProps(state, { ...options, version: resolvedVersion });
          return {
            content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }],
            details: snap,
          };
        },
      });
      const syncWebBase = !EXT_DIR.includes(`${path.sep}.pi${path.sep}`)
        && !EXT_DIR.includes(`${path.sep}agent${path.sep}extensions${path.sep}`)
        && EXT_DIR.endsWith(`${path.sep}extensions${path.sep}deepstack-pi`)
        ? './extensions/deepstack-pi/web'
        : './web';
      pi.events?.emit?.('pi-web/v1/tool-card', {
        tool: 'deepstack_status',
        entry: `${syncWebBase}/tool-card.js`,
      });
    }

    if (typeof pi.registerTool === 'function') {
      // Registration happens during extension loading, where host action APIs (getActiveTools,
      // getAllTools, setActiveTools) are not initialized yet. Tool exposure is toggled later in
      // before_agent_start; a host already owning advisor_consult keeps it (native preferred).
      try {
        pi.registerTool({
          name: 'advisor_consult',
          description: '只读、有界地向技术顾问咨询当前工作与风险（仅在按需 manual 模式暴露）。',
          parameters: {
            type: 'object',
            properties: { question: { type: 'string', description: '可选问题；省略则使用当前会话上下文。' } },
            additionalProperties: false,
          },
          async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            const sessionId = resolveSessionId(ctx);
            const state = store.isClosed(sessionId) ? null : await getOrInitState(ctx, 'tool:advisor_consult');
            const fail = (reason) => ({
              content: [{ type: 'text', text: JSON.stringify({ ok: false, reason }) }],
              details: { ok: false, reason },
            });
            if (!state) return fail('session-closed');
            try {
              const bridge = await getBridge();
              const adv = await syncAdvisorV2StateAsync(state, bridge);
              if (!adv || !adv.core || !state.advisorV2) return fail('advisor-unavailable');
              // Proactive/off/native modes never expose or honor the on-demand tool.
              if (state.advisorV2.owner !== 'extension' || state.advisorV2.mode !== 'manual') {
                return fail('advisor-tool-unavailable');
              }
              const question = typeof params?.question === 'string' && params.question.trim()
                ? params.question.trim().slice(0, 500)
                : 'Review the current work, evidence, and risks before proceeding.';
              const now = new Date().toISOString();
              const decision = adv.v2.requestAdvisorV2ManualConsult(state.advisorV2, {
                questionDigest: advisorDigest(question),
                now,
              });
              state.advisorV2 = decision.state;
              if (decision.action !== 'consult') {
                await persistAdvisorV2Async(state, adv.core);
                return fail(decision.reason || decision.action || 'advisor-unavailable');
              }
              const dispatched = await dispatchAdvisorV2ConsultAsync(adv, state, decision, question, now);
              if (!dispatched.ok) {
                const cancelled = adv.v2.cancelAdvisorV2Pending(state.advisorV2, { reason: 'cancelled', now });
                state.advisorV2 = cancelled.state;
                state.advisorV2.lastOutcome = { ...(state.advisorV2.lastOutcome || {}), status: 'ERROR', failureReason: dispatched.reason };
              } else {
                await awaitAdvisorV2OutcomeAsync(adv, state, decision.requestId, now);
              }
              await persistAdvisorV2Async(state, adv.core);
              syncUi(ctx, state, store);
              const outcome = state.advisorV2.lastOutcome || {};
              const payload = {
                ok: dispatched.ok,
                status: outcome.status || 'UNKNOWN',
                concerns: outcome.concerns || [],
                recommendation: outcome.recommendation || '',
                usage: outcome.usage || 'UNKNOWN',
                authority: 'advisory-only',
                gate: state.advisorV2.finalGate?.status || 'OPEN',
                ...(dispatched.ok ? {} : { reason: dispatched.reason }),
              };
              return { content: [{ type: 'text', text: JSON.stringify(payload) }], details: payload };
            } catch {
              return fail('advisor-tool-error');
            }
          },
        });
      } catch {
        // A host that already owns advisor_consult keeps its native tool (native preferred).
      }
    }

    const VALID_WORKBENCH_TABS = new Set([
      'overview', 'tasks', 'collaboration', 'quality', 'insights', 'settings',
      'verification', 'recovery', 'performance', 'advisor', 'remote',
    ]);

    pi.registerCommand('deepstack', {
      description: '打开 DeepStack 工程工作台（Pi-Web 右侧面板或 TUI 回退）',
      handler: async (args, ctx) => {
        const sessionId = resolveSessionId(ctx);
        const state = store.isClosed(sessionId) ? null : await getOrInitState(ctx, 'command:deepstack');
        if (!state) {
          safeNotify(ctx, '[DeepStack] Session is closed.', 'warning');
          return;
        }
        const bridge = await getBridge();
        if (!bridge.isDraining()) {
          await refreshSessionContextAsync(ctx, state, bridge);
        }
        await refreshControllerStateAsync(state);
        const { version: resolvedVersion, webBase } = await resolveExtMetaAsync();
        const argTab = typeof args === 'string' ? args.trim().toLowerCase() : '';
        if (VALID_WORKBENCH_TABS.has(argTab)) {
          state.workbenchPrefs = state.workbenchPrefs || {};
          state.workbenchPrefs.initialTab = argTab;
        }
        if (ctx?.mode !== 'tui' || typeof ctx?.ui?.custom !== 'function') {
          safeNotify(ctx, `[DeepStack] ${JSON.stringify(buildWorkbenchProps(state, { ...options, version: resolvedVersion }))}`, 'info');
          return;
        }
        // One UI per session. The custom() promise is what clears this token, and Pi Web
        // never settles it when the panel is torn down by navigation, so close explicitly.
        const previousUi = state.workbenchUi;
        if (previousUi) {
          state.workbenchUi = null;
          try { previousUi.close?.(); } catch { /* ignore */ }
        }
        const ui = { close: null };
        state.workbenchUi = ui;
        try {
          await ctx.ui.custom((tui, _theme, _kb, done) => {
            const redraw = () => tui?.requestRender?.();
            ui.close = () => done();
            pi.events?.emit?.('pi-web/v1/claim-ui', {
              entry: `${webBase}/workbench.js`,
              placement: 'panel',
              props: () => buildWorkbenchProps(state, { ...options, version: resolvedVersion }),
              onMessage: (message) => {
                if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
                  state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                  redraw();
                  return;
                }
                const dsDir = state.readonlySnapshot?.dsDir || null;
                const uiLocale = state.workbenchPrefs?.locale === 'en' ? 'en' : 'zh';
                const rejectUiMessage = (note) => {
                  state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                  if (note) safeNotify(ctx, note, 'warning');
                  redraw();
                };
                if (message.type === 'refresh') {
                  getBridge().then(async (b) => {
                    await refreshSessionContextAsync(ctx, state, b);
                    await refreshControllerStateAsync(state);
                    redraw();
                  }).catch(() => {});
                } else if (message.type === 'set-locale') {
                  if (message.locale === 'zh' || message.locale === 'en') {
                    state.workbenchPrefs = state.workbenchPrefs || {};
                    state.workbenchPrefs.locale = message.locale;
                    void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                    redraw();
                  } else {
                    state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                    redraw();
                  }
                } else if (message.type === 'set-view-mode') {
                  if (message.viewMode === 'local' || message.viewMode === 'remote') {
                    state.workbenchPrefs = state.workbenchPrefs || {};
                    state.workbenchPrefs.viewMode = message.viewMode;
                    void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                    redraw();
                  } else {
                    rejectUiMessage(`[DeepStack] Rejected invalid view mode.`);
                  }
                } else if (message.type === 'set-connectors') {
                  const raw = message.connectors && typeof message.connectors === 'object' ? message.connectors : null;
                  const keys = raw ? Object.keys(raw) : [];
                  if (raw && keys.every((key) => key === 'github' || key === 'ops')
                    && keys.every((key) => typeof raw[key] === 'boolean')) {
                    state.workbenchPrefs = state.workbenchPrefs || {};
                    state.workbenchPrefs.connectors = {
                      github: raw.github === true,
                      ops: raw.ops === true,
                    };
                    void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                    redraw();
                  } else {
                    rejectUiMessage('[DeepStack] Rejected invalid connector settings.');
                  }
                } else if (message.type === 'controller-set-provider') {
                  if (message.provider === 'none' || message.provider === 'local') {
                    state.workbenchPrefs = state.workbenchPrefs || {};
                    state.workbenchPrefs.controlProvider = message.provider;
                    void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                    refreshControllerStateAsync(state).then(redraw).catch(redraw);
                  } else {
                    rejectUiMessage('[DeepStack] Rejected unsupported control provider.');
                  }
                } else if (message.type === 'controller-test-connection') {
                  refreshControllerStateAsync(state).then(redraw).catch(redraw);
                } else if (message.type === 'controller-command') {
                  const validKinds = ['propose', 'message', 'pause', 'resume', 'stop', 'retry', 'takeover'];
                  const commandId = typeof message.commandId === 'string' ? message.commandId : '';
                  const valid = validKinds.includes(message.kind)
                    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(commandId)
                    && message.target && typeof message.target === 'object' && !Array.isArray(message.target)
                    && message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload);
                  if (!valid) {
                    rejectUiMessage('[DeepStack] Rejected invalid controller command message.');
                  } else if (!state.controllerSdk || state.controllerState?.provider?.status !== 'CONNECTED') {
                    rejectUiMessage('[DeepStack] Controller provider is not configured or not connected.');
                  } else if ((message.kind === 'stop' || message.kind === 'takeover') && message.confirmed !== true) {
                    rejectUiMessage('[DeepStack] Stop/takeover requires explicit confirmation.');
                  } else {
                    (async () => {
                      const sdk = state.controllerSdk;
                      let approvalId = null;
                      if (message.kind === 'stop' || message.kind === 'takeover') {
                        const approval = await sdk.recordApproval({
                          approvalId: `apr-${commandId}`.slice(0, 128),
                          action: message.kind,
                          target: { taskId: message.target?.taskId, attempt: message.target?.attempt },
                          approvedBy: typeof message.approvedBy === 'string' && message.approvedBy.trim()
                            ? message.approvedBy.trim().slice(0, 128)
                            : `ui:${state.sessionId || 'local'}`,
                          scope: `ui-confirmed-${message.kind}`,
                        });
                        if (approval.ok) approvalId = approval.approval.approvalId;
                      }
                      await sdk.submit({
                        commandId,
                        kind: message.kind,
                        target: message.target,
                        payload: message.payload,
                        ...(message.expected !== undefined ? { expected: message.expected } : {}),
                        ...(approvalId ? { approvalId } : {}),
                      });
                      await refreshControllerStateAsync(state);
                      redraw();
                    })().catch(async () => {
                      state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                      await refreshControllerStateAsync(state).catch(() => {});
                      redraw();
                    });
                  }
                } else if (message.type === 'controller-reconcile') {
                  const commandId = typeof message.commandId === 'string' ? message.commandId : '';
                  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(commandId)) {
                    rejectUiMessage('[DeepStack] Rejected invalid reconcile request.');
                  } else if (!state.controllerSdk) {
                    rejectUiMessage('[DeepStack] Controller provider is not configured.');
                  } else {
                    (async () => {
                      await state.controllerSdk.reconcile(commandId);
                      await refreshControllerStateAsync(state);
                      redraw();
                    })().catch(async () => {
                      state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                      redraw();
                    });
                  }
                } else if (message.type === 'advisor-cancel') {
                  getBridge().then(async (b) => {
                    const core = await loadCoreModulesAsync(b.deepstackRoot);
                    if (core?.advisorV2 && state.advisorV2) {
                      const cancelled = core.advisorV2.cancelAdvisorV2Pending(state.advisorV2, {
                        reason: 'cancelled-by-ui',
                        now: new Date().toISOString(),
                      });
                      state.advisorV2 = cancelled.state;
                      if (cancelled.cancelled) await persistAdvisorV2Async(state, core);
                      redraw();
                    } else {
                      rejectUiMessage('[DeepStack] No pending advisor review to cancel.');
                    }
                  }).catch(() => rejectUiMessage('[DeepStack] Advisor cancel failed.'));
                } else if (message.type === 'set-advisor-mode') {
                  if (['off', 'manual', 'bounded-auto'].includes(message.mode)) {
                    state.workbenchPrefs = state.workbenchPrefs || {};
                    state.workbenchPrefs.advisorMode = message.mode;
                    void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                    redraw();
                  } else {
                    state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                    redraw();
                  }
                } else if (message.type === 'toggle-search-rewrite') {
                  state.workbenchPrefs = state.workbenchPrefs || {};
                  state.workbenchPrefs.searchRewriteEnabled = !state.workbenchPrefs.searchRewriteEnabled;
                  void saveWorkbenchPrefsAsync(dsDir, state.workbenchPrefs);
                  redraw();
                } else if (message.type === 'advisor-consult' && typeof message.question === 'string' && message.question.trim()) {
                  state.workbenchPrefs = state.workbenchPrefs || {};
                  const mode = state.workbenchPrefs.advisorMode || state.advisorV2?.mode || 'off';
                  const q = message.question.trim().slice(0, 500);
                  const snapNow = state.readonlySnapshot || {};
                  const boundTaskId = snapNow.bridgeSession?.taskId || snapNow.taskId || null;
                  const sessionAttempt = Number.isInteger(snapNow.bridgeSession?.attempt) ? snapNow.bridgeSession.attempt : null;
                  const envelopeAttempt = Number.isInteger(snapNow.attempt) ? snapNow.attempt : null;
                  const bindingMismatch = sessionAttempt !== null && envelopeAttempt !== null && sessionAttempt !== envelopeAttempt;
                  const boundAttempt = sessionAttempt ?? envelopeAttempt;
                  const boundSessionId = snapNow.bridgeSession?.sessionRef || null;
                  const pushLocalHistory = (entry) => {
                    state.workbenchPrefs.advisorHistory = [
                      ...(Array.isArray(state.workbenchPrefs.advisorHistory) ? state.workbenchPrefs.advisorHistory : []),
                      entry,
                    ];
                  };
                  if (mode === 'off') {
                    pushLocalHistory({
                      id: `adv-${Date.now()}`,
                      question: q,
                      executionKind: 'ui-queued-request',
                      status: 'REJECTED',
                      readOnly: true,
                      recommendation: uiLocale === 'zh' ? '技术顾问模式已关闭。' : 'Advisor is OFF.',
                    });
                    redraw();
                  } else if (!boundTaskId || !Number.isInteger(boundAttempt) || !boundSessionId || bindingMismatch) {
                    // Every advisor request must bind task, attempt and session consistently; an
                    // unbound or cross-attempt ask is rejected instead of registering a request
                    // nobody can answer within the contract.
                    pushLocalHistory({
                      id: `adv-${Date.now()}`,
                      question: q,
                      executionKind: 'ui-queued-request',
                      status: 'REJECTED',
                      readOnly: true,
                      recommendation: bindingMismatch
                        ? (uiLocale === 'zh'
                          ? '任务尝试次数与会话绑定不一致，请先重新绑定当前尝试与会话。'
                          : 'Task attempt and session binding disagree; rebind the current attempt and session.')
                        : (uiLocale === 'zh'
                          ? '需要先绑定任务、尝试次数与会话，才能发起技术顾问咨询。'
                          : 'Bind a task, attempt and session before consulting the advisor.'),
                    });
                    redraw();
                  } else {
                    getBridge().then(async (b) => {
                      const core = await loadCoreModulesAsync(b.deepstackRoot);
                      const registry = core.advisorRequestRegistry;
                      const bounded = core.advisorContract
                        ? core.advisorContract.buildBoundedAdvisorInput({
                            taskId: boundTaskId,
                            attempt: boundAttempt,
                            sessionId: boundSessionId,
                            trigger: 'manual',
                            question: q,
                            repoRoot: state.repoRoot || null,
                          })
                        : { truncated: false, bytes: Buffer.byteLength(q, 'utf8'), payload: { question: q } };
                      const reqEntry = {
                        id: `adv-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
                        kind: 'advisor_consult',
                        executionKind: 'ui-queued-request',
                        status: 'PENDING_ADVISOR',
                        readOnly: true,
                        taskId: boundTaskId,
                        attempt: boundAttempt,
                        sessionId: boundSessionId,
                        requestedBy: { clientId: state.sessionId, hostId: 'pi-web', role: 'Worker' },
                        question: bounded.payload?.question || q,
                        boundedBytes: bounded.bytes,
                        truncated: Boolean(bounded.truncated),
                        createdAt: new Date().toISOString(),
                      };
                      const rejectLocal = (reason) => {
                        pushLocalHistory({
                          id: reqEntry.id,
                          question: q,
                          executionKind: 'ui-queued-request',
                          status: 'REJECTED',
                          readOnly: true,
                          failureReason: reason,
                          recommendation: reason === 'advisor-budget-exhausted'
                            ? (uiLocale === 'zh' ? '技术顾问调用预算（3 次）已用尽。' : 'Advisor call budget (3) exhausted.')
                            : reason === 'advisor-binding-stale'
                              ? (uiLocale === 'zh' ? '任务尝试次数与会话绑定已变化，请刷新并重新绑定后再咨询。' : 'Task attempt/session binding changed; refresh and rebind before consulting.')
                              : (uiLocale === 'zh' ? `顾问请求登记失败：${reason}` : `Advisor request registration failed: ${reason}`),
                        });
                        redraw();
                      };
                      if (!registry || typeof registry.registerAdvisorRequestAsync !== 'function') {
                        rejectLocal('advisor-registry-unavailable');
                        return;
                      }
                      // The locked registry transaction is the single admission authority: never
                      // pre-approve from a possibly stale snapshot or show success before it returns.
                      const registration = await registry.registerAdvisorRequestAsync(state.readonlySnapshot?.dsDir || dsDir, {
                        item: reqEntry,
                        verify: () => verifyAdvisorBindingAsync(state.repoRoot, {
                          taskId: boundTaskId, attempt: boundAttempt, sessionId: boundSessionId,
                        }),
                      });
                      if (!registration || registration.ok !== true) {
                        rejectLocal((registration && registration.reason) || 'advisor-registry-unavailable');
                        return;
                      }
                      pushLocalHistory({ ...reqEntry });
                      if (state.readonlySnapshot) {
                        state.readonlySnapshot.bridgeRequests = [
                          ...(Array.isArray(state.readonlySnapshot.bridgeRequests) ? state.readonlySnapshot.bridgeRequests : []),
                          reqEntry,
                        ];
                        state.readonlySnapshot.advisorCallsByTask = {
                          ...(state.readonlySnapshot.advisorCallsByTask && typeof state.readonlySnapshot.advisorCallsByTask === 'object'
                            ? state.readonlySnapshot.advisorCallsByTask
                            : {}),
                          [boundTaskId]: registration.callsUsed,
                        };
                      }
                      redraw();
                    }).catch((err) => {
                      pushLocalHistory({
                        id: `adv-fail-${Date.now()}`,
                        question: q,
                        executionKind: 'ui-queued-request',
                        status: 'REJECTED',
                        readOnly: true,
                        failureReason: 'advisor-registry-error',
                        recommendation: uiLocale === 'zh'
                          ? `顾问请求登记失败：${err && err.message ? err.message : String(err)}`
                          : `Advisor request registration failed: ${err && err.message ? err.message : String(err)}`,
                      });
                      redraw();
                    });
                  }
                } else {
                  state.rejectedUiMessages = (state.rejectedUiMessages || 0) + 1;
                  safeNotify(ctx, `[DeepStack] Rejected unauthorized UI message type '${message.type}'.`, 'warning');
                  redraw();
                }
              },
            });
            return {
              render: () => {
                const p = buildWorkbenchProps(state, { ...options, version: resolvedVersion });
                if ((state.workbenchPrefs?.locale || 'zh') === 'en') {
                  return [
                    'DeepStack Workbench',
                    `Version: ${p.version} · mode=${p.mode}`,
                    `Repo: ${p.repoRoot || 'unknown'} | Session: ${p.sessionId || 'unknown'}`,
                    `Lease: ${p.lease.status} | Risk: ${p.riskLevel} | Advisor: ${p.advisor.mode} (${p.advisor.callsUsed === null ? 'UNKNOWN' : p.advisor.callsUsed}/${p.advisor.maxCallsPerTask})`,
                    'Open in the Pi-Web right panel for full tabs · Esc or q to close',
                  ];
                }
                return [
                  'DeepStack 工程工作台',
                  `版本：${p.version} · 模式=${p.mode}`,
                  `仓库：${p.repoRoot || '未知'} | 会话：${p.sessionId || '未知'}`,
                  `写入租约：${p.lease.status} | 风险：${p.riskLevel} | 技术顾问：${p.advisor.mode} (${p.advisor.callsUsed === null ? '未知' : p.advisor.callsUsed}/${p.advisor.maxCallsPerTask})`,
                  '在 Pi-Web 右侧面板打开完整页签 · Esc 或 q 关闭',
                ];
              },
              handleInput: (key) => {
                if (key === '\x1b' || key === 'q') done();
              },
              invalidate() {},
            };
          });
        } finally {
          if (state.workbenchUi === ui) state.workbenchUi = null;
        }
      },
    });
  }

  function buildWorkbenchProps(state, opts = {}) {
    const snap = state?.readonlySnapshot || {};
    const prefs = state?.workbenchPrefs || {};
    const bridgeReqs = Array.isArray(snap.bridgeRequests) ? snap.bridgeRequests : [];
    const currentTaskIdForAdvisor = snap.taskId || snap.bridgeSession?.taskId || null;
    const advisorRegistryError = typeof snap.advisorRegistryError === 'string' && snap.advisorRegistryError
      ? snap.advisorRegistryError
      : null;
    const advisorLedger = snap.advisorCallsByTask && typeof snap.advisorCallsByTask === 'object' && !Array.isArray(snap.advisorCallsByTask)
      ? snap.advisorCallsByTask
      : {};
    const ledgerCallsUsed = currentTaskIdForAdvisor
      && Object.prototype.hasOwnProperty.call(advisorLedger, currentTaskIdForAdvisor)
      && Number.isInteger(advisorLedger[currentTaskIdForAdvisor])
      ? advisorLedger[currentTaskIdForAdvisor]
      : 0;
    const taskReqs = bridgeReqs.filter((r) => r && r.kind === 'advisor_consult'
      && (r.taskId === currentTaskIdForAdvisor || !currentTaskIdForAdvisor));
    const projectedHistory = taskReqs.map((r) => ({
      id: r.id || null,
      kind: 'advisor_consult',
      executionKind: 'bridge-advisor-request',
      status: r.status || 'PENDING_ADVISOR',
      question: r.question || '',
      boundedBytes: r.boundedBytes ?? null,
      truncated: r.truncated === true,
      recommendation: r.recommendation || null,
      risks: Array.isArray(r.risks) ? r.risks : [],
      verifications: Array.isArray(r.verifications) ? r.verifications : [],
      answeredBy: r.answeredBy || null,
      answeredAt: r.answeredAt || null,
      createdAt: r.createdAt || null,
      taskId: r.taskId ?? null,
      attempt: r.attempt ?? null,
      sessionId: r.sessionId ?? null,
    }));
    const localHistory = Array.isArray(prefs.advisorHistory) ? prefs.advisorHistory : [];
    const mergedAdvisorHistory = [
      ...projectedHistory,
      ...localHistory.filter((h) => h && !projectedHistory.some((p) => p.id && p.id === h.id)),
    ];
    const guardConfig = state?.guardConfig || {};
    const guardStats = state?.guardStats || null;
    const leaseStatus = snap.writerStatus || snap.leaseStatus || 'UNKNOWN';
    const mode = state?.mode
      || (state?.managedAdmitted ? 'managed-experimental' : (guardConfig.explicitConfigured ? 'observe-guarded' : 'observe'));
    const riskLevel = state?.preflight?.riskTier || state?.preflight?.level || state?.preflight?.tier || snap.riskLevel || 'UNKNOWN';
    const bridgeSess = snap.bridgeSession || null;
    const rec = snap.recovery || {
      stateReadable: Boolean(state && !guardConfig.configError && state.gitStatus !== 'UNKNOWN'),
      executionReconciled: leaseStatus === 'LOCKED' ? 'ACTIVE' : (leaseStatus === 'UNLOCKED' ? 'RECONCILED' : 'UNKNOWN'),
      storageSettled: snap.stagedStatus !== 'DRIFT' && !guardConfig.configError,
      problemCodes: [],
      next: [],
    };
    const tabMap = { verification: 'quality', recovery: 'insights', performance: 'insights', advisor: 'collaboration', remote: 'overview' };
    const requestedTab = prefs.initialTab || 'overview';
    const initialTab = ['overview', 'tasks', 'collaboration', 'quality', 'insights', 'settings'].includes(requestedTab)
      ? requestedTab
      : (tabMap[requestedTab] || 'overview');
    const viewMode = prefs.viewMode === 'remote' || prefs.initialTab === 'remote' ? 'remote' : 'local';
    const controllerState = state?.controllerState || noControllerState();
    const taskList = Array.isArray(snap.taskList) ? snap.taskList : [];
    const boundTaskId = snap.bridgeSession?.taskId || null;
    const sessionTasks = taskList.filter((t) => t && (t.bound === true || (boundTaskId && t.taskId === boundTaskId)));
    if (!sessionTasks.length && snap.taskId) {
      sessionTasks.push({
        taskId: snap.taskId,
        status: snap.envelopeStatus || 'dispatched',
        attempt: snap.attempt ?? null,
        bound: snap.taskSessionBound === true,
      });
    }
    const localTaskRows = taskList.filter((t) => t && !sessionTasks.some((s) => s.taskId === t.taskId));
    const advisorV2 = summarizeAdvisorV2ForSnapshot(state?.advisorV2);
    const pendingRaw = state?.advisorV2?.pending || null;
    const baseProps = {
      version: opts.version || cachedExtVersion || '0.3.14',
      initialTab,
      locale: prefs.locale === 'en' ? 'en' : 'zh',
      mode,
      host: 'pi',
      hostEvidenceStatus: snap.hostEvidenceStatus || 'UNKNOWN',
      parallelAdmission: snap.parallelAdmission || 'SEQUENTIAL_FALLBACK',
      repoRoot: state?.repoRoot || null,
      sessionId: state?.sessionId || null,
      riskLevel,
      rejectedUiMessages: state?.rejectedUiMessages || 0,
      lease: {
        status: leaseStatus,
        held: Boolean(snap.leaseHeld || leaseStatus === 'LOCKED'),
        owner: snap.leaseOwner || null,
        id: snap.leaseId || null,
      },
      envelope: {
        taskId: snap.taskId || null,
        status: snap.envelopeStatus || null,
        attempt: snap.attempt ?? null,
        candidateHead: snap.candidateHead || null,
        candidateTree: snap.candidateTree || null,
        executionPackageId: snap.executionPackageId || null,
        taskSessionBound: snap.taskSessionBound === true,
      },
      verification: {
        qualityGate: snap.qualityGateStatus || 'NOT_CONFIGURED',
        ci: snap.ciStatus || 'UNKNOWN',
        ciRawStatus: snap.ciRawStatus ?? null,
        review: snap.reviewStatus || 'UNKNOWN',
        reviewRawStatus: snap.reviewRawStatus ?? null,
        hostEvidence: snap.hostEvidenceStatus || 'UNKNOWN',
        formalAcceptance: 'NOT_QUALIFIED',
        reviewBinding: snap.reviewEvidenceBinding || null,
        ciBinding: snap.ciEvidenceBinding || null,
        reviewIdentityTrust: snap.reviewIdentityTrust || null,
        reviewEvidenceGrade: snap.reviewEvidenceGrade || null,
        reviewRecord: snap.reviewRecord || null,
        ciRecord: snap.ciRecord || null,
        projectionSchema: snap.projectionSchema || null,
        normalizedVerdict: snap.normalizedVerdict || null,
      },
      recovery: rec,
      performance: {
        toolCalls: guardStats ? (guardStats.allowed + guardStats.blocked + guardStats.unknownCoverage) : (state?.toolCalls || 0),
        blockedWrites: guardStats?.blocked ?? state?.blockedWrites ?? 0,
        batchP50Ms: snap.batchP50Ms ?? null,
        batchP95Ms: snap.batchP95Ms ?? null,
      },
      searchRewrite: {
        enabled: prefs.searchRewriteEnabled === true,
        inspected: state?.searchStats?.inspected || 0,
        rewrites: state?.searchStats?.rewrites ?? prefs.searchRewrites ?? 0,
      },
      advisor: {
        mode: prefs.advisorMode || state?.advisorV2?.mode || 'off',
        v2: advisorV2,
        // Unreadable/corrupt registry is unknown usage, never a fabricated 0/3.
        callsUsed: advisorRegistryError ? null : Math.max(ledgerCallsUsed, projectedHistory.filter((r) => r && r.status !== 'REJECTED').length),
        callsKnown: !advisorRegistryError,
        registryError: advisorRegistryError,
        maxCallsPerTask: 3,
        history: mergedAdvisorHistory,
      },
      remote: {
        status: bridgeSess?.status || 'DISCONNECTED',
        sessionRef: bridgeSess?.sessionRef || null,
        taskId: bridgeSess?.taskId || snap.taskId || null,
        cursor: bridgeSess?.cursor ?? 0,
        environment: bridgeSess?.environment || null,
        pendingRequests: bridgeReqs.filter((r) => r && (r.status === 'PENDING_ADVISOR' || r.status === 'PENDING_REVIEW')).length,
      },
    };
    const viewInput = {
      ...baseProps,
      viewMode,
      modelReference: state?.modelLabel || null,
      hostRole: 'Pi-Web',
      tasks: {
        session: sessionTasks,
        local: localTaskRows,
        issues: Array.isArray(snap.taskViews?.issues) ? snap.taskViews.issues : [],
        ops: Array.isArray(snap.taskViews?.ops) ? snap.taskViews.ops : [],
      },
      controller: controllerState,
      remoteData: controllerState?.remoteData || null,
      settings: {
        model: {
          reference: state?.modelLabel || null,
          advisorModel: state?.advisorV2?.advisorModel || null,
          known: Boolean(state?.modelLabel),
        },
        connectors: prefs.connectors && typeof prefs.connectors === 'object'
          ? { github: prefs.connectors.github === true, ops: prefs.connectors.ops === true }
          : { github: false, ops: false },
        configSources: Array.isArray(snap.configSources) ? snap.configSources : [],
        configState: snap.configStatus || null,
        profile: state?.repoRoot || null,
        build: state?.buildIdentity
          ? { version: state.buildIdentity.extVersion || baseProps.version, manifestSha256: state.buildIdentity.manifestSha256 || null }
          : null,
      },
      insights: {
        toolCalls: baseProps.performance.toolCalls,
        checkpoint: rec.storageSettled ? 'SETTLED' : 'UNKNOWN',
        usageSource: null,
      },
      advisor: {
        ...baseProps.advisor,
        owner: state?.advisorV2?.owner ?? advisorV2?.owner ?? null,
        steps: advisorV2?.stepsThisTurn ?? null,
        callsUsed: baseProps.advisor.callsUsed,
        callsKnown: baseProps.advisor.callsKnown,
        maxCalls: 3,
        pending: pendingRaw
          ? {
              active: true,
              trigger: pendingRaw.kind === 'final' ? 'final' : 'every-n-steps',
              mode: pendingRaw.kind,
              requestId: pendingRaw.requestId,
              since: pendingRaw.createdAt || null,
            }
          : { active: false },
        lastOutcome: advisorV2
          ? { status: advisorV2.lastOutcomeStatus || 'UNKNOWN', recommendation: null, concerns: [] }
          : null,
        contextShare: null,
      },
    };
    baseProps.view = state?.workbenchViewModule
      ? state.workbenchViewModule.normalizeWorkbenchView(viewInput)
      : null;
    return baseProps;
  }

  return {
    register,
    getBridge,
    store,
    verifyBuildIdentityAsync: (customRoot) => verifyBuildIdentityAsync(customRoot || fallbackRoot, options, envFallback),
  };
}

export default function deepstackPiExtension(pi) {
  const instance = createDeepStackExtension();
  instance.register(pi);
}
