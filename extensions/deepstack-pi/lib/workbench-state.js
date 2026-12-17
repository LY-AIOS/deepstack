/**
 * Pure async `.deepstack/` state projection & non-authoritative workbench preferences.
 *
 * Strict constraints (tests/pi-extension-security.test.mjs):
 * - Zero fs.*Sync, zero spawnSync, zero network calls, zero lock deletion.
 * - Never promotes UNKNOWN to PASS/FAIL; never authorizes Managed mode.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCoreModulesAsync } from './core-loader.js';

// Root candidate when no explicit deepstackRoot is supplied: the repo checkout in development,
// or an absent directory inside a standalone unpacked extension tarball (core modules fail closed).
const EXTENSION_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function unavailableProjection(reviewEvidence, ciEvidence) {
  const hasReview = Boolean(reviewEvidence);
  const hasCi = Boolean(ciEvidence);
  const reviewBinding = hasReview ? 'unverified' : 'absent';
  const ciBinding = hasCi ? 'unverified' : 'absent';
  const reviewRawStatus = reviewEvidence?.status ?? null;
  const ciRawStatus = ciEvidence?.status ?? null;
  return {
    schema: 0,
    review: {
      present: hasReview,
      binding: reviewBinding,
      rawStatus: reviewRawStatus,
      status: hasReview ? 'UNKNOWN' : null,
      record: null,
      grade: hasReview ? 'unverified' : null,
      identityTrust: reviewEvidence?.identityTrust ?? null,
    },
    ci: {
      present: hasCi,
      binding: ciBinding,
      rawStatus: ciRawStatus,
      status: hasCi ? 'UNKNOWN' : null,
      record: null,
    },
    problemCodes: [
      ...(hasReview ? ['review-evidence-unverified'] : []),
      ...(hasCi ? ['ci-evidence-unverified'] : []),
    ],
    normalizedVerdict: {
      ciStatus: 'UNKNOWN',
      ciRawStatus,
      ciEvidenceBinding: ciBinding,
      reviewStatus: 'UNKNOWN',
      reviewRawStatus,
      reviewEvidenceBinding: reviewBinding,
      reviewEvidenceGrade: hasReview ? 'unverified' : null,
    },
  };
}

// Canonical envelope event-file naming, identical to lib/task-envelope.mjs (EVENT_NAME) and
// extensions/deepstack-pi/lib/async-bridge.js (EVENT_FILE_RE).
const EVENT_FILE_RE = /^([0-9]+)\.(dispatched|claimed|suspended|resumed|terminal|transfer|verified|reviewed|escalated)\.json$/;

async function readJsonOrNullAsync(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readAdvisorRegistrySafeAsync(filePath) {
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, data: null };
    return { ok: false, reason: 'advisor-registry-read-failed' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'advisor-registry-corrupt' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (parsed.schema !== undefined && parsed.schema !== 1) || !Array.isArray(parsed.requests)
    || parsed.requests.some((request) => !request || typeof request !== 'object' || Array.isArray(request))) {
    return { ok: false, reason: 'advisor-registry-corrupt' };
  }
  const ledger = parsed.advisorCallsByTask;
  if (ledger !== undefined) {
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
      return { ok: false, reason: 'advisor-registry-corrupt' };
    }
    for (const [taskId, count] of Object.entries(ledger)) {
      if (typeof taskId !== 'string' || !Number.isInteger(count) || count < 0) {
        return { ok: false, reason: 'advisor-registry-corrupt' };
      }
    }
  }
  const byId = parsed.advisorRequestsByRequestId;
  if (byId !== undefined) {
    if (!byId || typeof byId !== 'object' || Array.isArray(byId)) {
      return { ok: false, reason: 'advisor-registry-corrupt' };
    }
    for (const [requestId, entry] of Object.entries(byId)) {
      if (typeof requestId !== 'string' || !requestId.trim()
        || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, reason: 'advisor-registry-corrupt' };
      }
    }
  }
  return { ok: true, data: parsed };
}

async function listDirSafeAsync(dirPath) {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export async function resolveDeepstackDirAsync(repoRoot) {
  if (!repoRoot) return null;
  const gitPath = path.join(repoRoot, '.git');
  try {
    const st = await fs.lstat(gitPath);
    if (st.isDirectory()) {
      return path.join(gitPath, 'deepstack');
    }
    if (st.isFile()) {
      const content = await fs.readFile(gitPath, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m) {
        const gitDir = path.resolve(repoRoot, m[1].trim());
        const commonFile = path.join(gitDir, 'commondir');
        try {
          const commonRel = (await fs.readFile(commonFile, 'utf8')).trim();
          return path.join(path.resolve(gitDir, commonRel), 'deepstack');
        } catch {
          return path.join(gitDir, 'deepstack');
        }
      }
    }
  } catch {
    // fallback below
  }
  const fallbackDs = path.join(repoRoot, '.deepstack');
  try {
    const st = await fs.stat(fallbackDs);
    if (st.isDirectory()) return fallbackDs;
  } catch {
    // not initialized
  }
  return null;
}

export async function loadWorkbenchPrefsAsync(dsDir) {
  if (!dsDir) return null;
  const prefs = await readJsonOrNullAsync(path.join(dsDir, 'workbench-prefs.json'));
  if (!prefs || typeof prefs !== 'object') return null;
  return {
    advisorMode: ['off', 'manual', 'bounded-auto'].includes(prefs.advisorMode) ? prefs.advisorMode : null,
    searchRewriteEnabled: prefs.searchRewriteEnabled === true,
    locale: prefs.locale === 'zh' || prefs.locale === 'en' ? prefs.locale : null,
    viewMode: prefs.viewMode === 'local' || prefs.viewMode === 'remote' ? prefs.viewMode : null,
    controlProvider: prefs.controlProvider === 'local' || prefs.controlProvider === 'none' ? prefs.controlProvider : null,
    connectors: prefs.connectors && typeof prefs.connectors === 'object'
      ? { github: prefs.connectors.github === true, ops: prefs.connectors.ops === true }
      : null,
  };
}

export async function saveWorkbenchPrefsAsync(dsDir, prefs = {}) {
  if (!dsDir) return false;
  try {
    await fs.mkdir(dsDir, { recursive: true });
    const safe = {
      schema: 1,
      ...(['off', 'manual', 'bounded-auto'].includes(prefs.advisorMode) ? { advisorMode: prefs.advisorMode } : {}),
      searchRewriteEnabled: prefs.searchRewriteEnabled === true,
      ...((prefs.locale === 'zh' || prefs.locale === 'en') ? { locale: prefs.locale } : {}),
      ...((prefs.viewMode === 'local' || prefs.viewMode === 'remote') ? { viewMode: prefs.viewMode } : {}),
      ...((prefs.controlProvider === 'local' || prefs.controlProvider === 'none') ? { controlProvider: prefs.controlProvider } : {}),
      ...(prefs.connectors && typeof prefs.connectors === 'object'
        ? { connectors: { github: prefs.connectors.github === true, ops: prefs.connectors.ops === true } }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    const target = path.join(dsDir, 'workbench-prefs.json');
    const tmp = `${target}.tmp.${process.pid}`;
    await fs.writeFile(tmp, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, target);
    return true;
  } catch {
    return false;
  }
}

export async function verifyAdvisorBindingAsync(repoRoot, { taskId, attempt, sessionId } = {}) {
  if (!repoRoot || typeof taskId !== 'string' || !taskId.trim()
    || typeof sessionId !== 'string' || !sessionId.trim()) {
    return { ok: false, reason: 'advisor-binding-stale' };
  }
  const dsDir = await resolveDeepstackDirAsync(repoRoot);
  if (!dsDir) return { ok: false, reason: 'advisor-registry-unavailable' };
  const session = await readJsonOrNullAsync(path.join(dsDir, 'bridge-session.json'));
  if (!session || typeof session !== 'object') return { ok: false, reason: 'advisor-binding-stale' };
  if (session.taskId !== taskId || session.sessionRef !== sessionId) {
    return { ok: false, reason: 'advisor-binding-stale' };
  }
  if (Number.isInteger(session.attempt) && session.attempt !== attempt) {
    return { ok: false, reason: 'advisor-binding-stale' };
  }
  const taskDir = path.join(dsDir, 'envelopes', taskId);
  const entries = await listDirSafeAsync(taskDir);
  const hasTaskJson = entries.some((entry) => entry.isFile && entry.isFile() && entry.name === 'task.json');
  if (hasTaskJson) {
    let maxAttempt = 1;
    for (const entry of entries) {
      if (!entry.isFile || !entry.isFile()) continue;
      const match = entry.name.match(EVENT_FILE_RE);
      if (!match) continue;
      const evData = await readJsonOrNullAsync(path.join(taskDir, entry.name));
      const eventAttempt = evData && Number.isInteger(evData.attempt) ? evData.attempt : Number(match[1]);
      maxAttempt = Math.max(maxAttempt, eventAttempt);
    }
    if (maxAttempt !== attempt) return { ok: false, reason: 'advisor-binding-stale' };
  }
  return { ok: true };
}

export async function collectWorkbenchRuntimeSnapshotAsync({
  repoRoot,
  deepstackRoot,
  writerOut = null,
  stagedOut = null,
  guardConfig = null,
  gitStatus = 'UNKNOWN',
} = {}) {
  const dsDir = await resolveDeepstackDirAsync(repoRoot);
  const core = await loadCoreModulesAsync(deepstackRoot || EXTENSION_PACKAGE_ROOT);
  const [effectiveConfig, hostsRegistry] = await Promise.all([
    repoRoot && core.effectiveConfig ? core.effectiveConfig.loadEffectiveConfigAsync({ repoRoot }) : null,
    deepstackRoot ? readJsonOrNullAsync(path.join(deepstackRoot, 'evals', 'hosts.json')) : null,
  ]);
  const configVerification = effectiveConfig?.ok ? effectiveConfig.config.verification : null;
  const configHasProjectVerification = Boolean(effectiveConfig?.ok
    && effectiveConfig.sources?.some((source) => source.layer === 'project')
    && ((configVerification?.requiredWorkflows?.length ?? 0) > 0 || (configVerification?.requiredLocalChecks?.length ?? 0) > 0));
  const qualityGateStatus = !effectiveConfig
    ? 'NOT_CONFIGURED'
    : (!effectiveConfig.ok
      ? 'INVALID_CONFIG'
      : (configHasProjectVerification
        ? `configured (${(configVerification.requiredWorkflows || []).map((w) => (typeof w === 'string' ? w : (w.name || w.path || w.workflowId))).join(',') || 'local'})`
        : 'NOT_CONFIGURED'));

  let latestEnvelope = null;
  let taskLocks = [];
  let activeOps = [];
  let bridgeSession = null;
  let bridgeRequests = [];
  let advisorCallsByTask = Object.create(null);
  let advisorRegistryError = null;
  let reviewEvidence = null;
  let ciEvidence = null;
  let taskViews = { issues: [], ops: [] };
  // R2-01C §2C: session-binding state of the displayed task.
  let boundTaskId = null;
  let bridgeTaskEnvelopeMissing = false;
  let sessionTaskUnbound = false;

  if (dsDir) {
    const envelopesDir = path.join(dsDir, 'envelopes');
    const activeDir = path.join(dsDir, 'writer.active');
    const [envEntries, activeEntries, bSession, bReqsRead, revEv, ciEv, tvRaw] = await Promise.all([
      listDirSafeAsync(envelopesDir),
      listDirSafeAsync(activeDir),
      readJsonOrNullAsync(path.join(dsDir, 'bridge-session.json')),
      readAdvisorRegistrySafeAsync(path.join(dsDir, 'bridge-requests.json')),
      readJsonOrNullAsync(path.join(dsDir, 'review-evidence.json')),
      readJsonOrNullAsync(path.join(dsDir, 'ci-evidence.json')),
      readJsonOrNullAsync(path.join(dsDir, 'task-views.json')),
    ]);

    activeOps = activeEntries.filter((e) => e.isFile() && e.name.endsWith('.op')).map((e) => e.name);
    bridgeSession = bSession && typeof bSession === 'object' ? bSession : null;
    if (bReqsRead && !bReqsRead.ok) advisorRegistryError = bReqsRead.reason;
    const bReqs = bReqsRead && bReqsRead.ok ? bReqsRead.data : null;
    bridgeRequests = Array.isArray(bReqs?.requests) ? bReqs.requests : [];
    if (bReqs && typeof bReqs === 'object' && bReqs.advisorCallsByTask
      && typeof bReqs.advisorCallsByTask === 'object' && !Array.isArray(bReqs.advisorCallsByTask)) {
      for (const [taskId, count] of Object.entries(bReqs.advisorCallsByTask)) {
        if (typeof taskId === 'string' && Number.isInteger(count) && count >= 0) advisorCallsByTask[taskId] = count;
      }
    }
    reviewEvidence = revEv && typeof revEv === 'object' ? revEv : null;
    ciEvidence = ciEv && typeof ciEv === 'object' ? ciEv : null;
    if (tvRaw && typeof tvRaw === 'object' && Array.isArray(tvRaw.items)) {
      const normalizeItem = (item) => ({
        id: typeof item.id === 'string' ? item.id.trim().slice(0, 80) : '',
        title: typeof item.title === 'string' ? item.title.trim().slice(0, 160) : '',
        status: typeof (item.status ?? item.state) === 'string' ? String(item.status ?? item.state).trim().slice(0, 40) : 'UNKNOWN',
        attempt: Number.isInteger(item.attempt) ? item.attempt : null,
        meta: Array.isArray(item.labels) ? item.labels.join(', ').slice(0, 160)
          : (typeof item.updatedAt === 'string' ? item.updatedAt.slice(0, 40) : null),
      });
      const bounded = tvRaw.items.slice(0, 50).filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim());
      taskViews = {
        issues: bounded.filter((item) => item.source === 'github').map(normalizeItem),
        ops: bounded.filter((item) => item.source === 'ops').map(normalizeItem),
      };
    }

    const envCandidates = [];
    for (const entry of envEntries) {
      if (!entry.isDirectory()) continue;
      const taskDir = path.join(envelopesDir, entry.name);
      const lockDir = path.join(taskDir, '.tx.lock');
      try {
        await fs.lstat(lockDir);
        taskLocks.push(entry.name);
      } catch {
        // no .tx.lock
      }
      const taskJsonPath = path.join(taskDir, 'task.json');
      try {
        const st = await fs.stat(taskJsonPath);
        envCandidates.push({ taskId: entry.name, taskDir, taskJsonPath, mtimeMs: st.mtimeMs });
      } catch {
        // ignore incomplete task dir
      }
    }
    envCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // R2-01C §2C: the current task is the one the real bridge session is bound to.
    // Taking the newest-modified envelope lets an unrelated task impersonate the live
    // session; the session taskId is the only honest anchor. When the session's task has
    // no envelope here, show no envelope for it instead of silently showing another one.
    boundTaskId = typeof bridgeSession?.taskId === 'string' && bridgeSession.taskId.trim()
      ? bridgeSession.taskId.trim()
      : null;
    let selected = null;
    if (boundTaskId) {
      selected = envCandidates.find((candidate) => candidate.taskId === boundTaskId) || null;
      if (!selected) bridgeTaskEnvelopeMissing = true;
    } else {
      selected = envCandidates[0] || null;
      if (selected) sessionTaskUnbound = true;
    }
    if (selected) {
      const top = selected;
      const parsed = await readJsonOrNullAsync(top.taskJsonPath);
      // The envelope library writes events FLAT inside the task directory as
      // <attempt>.<class>.json (task-envelope.mjs appendEvent/listEvents); an events/
      // subdirectory never exists in a real envelope.
      const evEntries = await listDirSafeAsync(top.taskDir);
      const EVENT_CLASS_ORDER = ['dispatched', 'claimed', 'suspended', 'resumed', 'terminal', 'transfer', 'verified', 'reviewed', 'escalated'];
      let maxAttempt = 1;
      let latestCandidateHead = null;
      let latestCandidateTree = null;
      let latestState = 'dispatched';
      // Filenames are <attempt>.<class>.json: lexicographic order puts "10.x" before "2.x",
      // which showed the wrong state once an attempt reached double digits. Sort numerically
      // by attempt (then by the canonical event-class order) before folding.
      const orderedEvents = evEntries
        .filter((ev) => ev.isFile() && EVENT_FILE_RE.test(ev.name))
        .map((ev) => {
          const match = ev.name.match(EVENT_FILE_RE);
          return { ev, attemptNo: Number(match[1]), cls: match[2] };
        })
        .sort((a, b) => (a.attemptNo - b.attemptNo) || (EVENT_CLASS_ORDER.indexOf(a.cls) - EVENT_CLASS_ORDER.indexOf(b.cls)));
      for (const { ev, attemptNo } of orderedEvents) {
        const evData = await readJsonOrNullAsync(path.join(top.taskDir, ev.name));
        if (evData && typeof evData === 'object') {
          maxAttempt = Math.max(maxAttempt, Number.isInteger(evData.attempt) ? evData.attempt : attemptNo);
          // Pre-receipt anchor: the dispatched event's baseline. The bridge has no claim/receipt
          // tools, so a dispatched-but-unreceived task's candidate is its baseline head.
          if (evData.candidateHeadSha || evData.baselineHeadSha) latestCandidateHead = evData.candidateHeadSha || evData.baselineHeadSha;
          if (evData.candidateTreeSha || evData.candidateTree) latestCandidateTree = evData.candidateTreeSha || evData.candidateTree;
          if (evData.class) latestState = evData.class;
        }
      }
      if (parsed && typeof parsed === 'object') {
        latestEnvelope = {
          taskId: parsed.taskId || top.taskId,
          status: latestState,
          attempt: maxAttempt,
          candidateHead: latestCandidateHead,
          candidateTree: latestCandidateTree,
          executionPackageId: parsed.package?.id || null,
          reviewStatus: reviewEvidence?.status || null,
        };
      }
    }
  }

  // Shared host-independent projection (v0.3.15 R1): one normalized verdict for the displayed
  // task + evidence. Unbound/stale evidence is effective UNKNOWN with raw status preserved.
  const currentTaskId = latestEnvelope?.taskId || bridgeSession?.taskId || null;
  const currentCandidateHead = latestEnvelope?.candidateHead || null;
  const currentCandidateTree = latestEnvelope?.candidateTree || null;
  const currentAttempt = latestEnvelope
    ? (Number.isInteger(latestEnvelope.attempt) ? latestEnvelope.attempt : null)
    : (Number.isInteger(bridgeSession?.attempt) ? bridgeSession.attempt : null);
  const taskSessionBound = Boolean(latestEnvelope && boundTaskId && latestEnvelope.taskId === boundTaskId);
  const evidenceProjection = core.stateProjection
    ? core.stateProjection.projectTaskEvidence({
      taskId: currentTaskId,
      attempt: currentAttempt,
      candidateHead: currentCandidateHead,
      candidateTree: currentCandidateTree,
      taskSessionBound,
      reviewEvidence,
      ciEvidence,
    })
    : unavailableProjection(reviewEvidence, ciEvidence);
  const reviewBinding = evidenceProjection.review.binding;
  const ciBinding = evidenceProjection.ci.binding;
  const effectiveReviewStatus = evidenceProjection.review.status;
  if (latestEnvelope) latestEnvelope.reviewStatus = effectiveReviewStatus;
  const reviewEvidenceGrade = evidenceProjection.review.grade;
  const reviewRecord = evidenceProjection.review.record;
  const ciRecord = evidenceProjection.ci.record;

  const piWebHost = hostsRegistry?.hosts?.['pi-web'] || null;
  const hostEvidenceStatus = piWebHost?.evidenceStatus || 'UNKNOWN';
  const parallelAdmission = piWebHost?.parallelAdmission || 'SEQUENTIAL_FALLBACK';

  const leaseStatus = writerOut?.status || 'UNKNOWN';
  const leaseHeld = Boolean(writerOut?.held || leaseStatus === 'LOCKED');
  const leaseOwner = writerOut?.holder?.owner || writerOut?.owner || writerOut?.holder?.sessionId || null;
  const leaseId = writerOut?.id || writerOut?.leaseId || null;

  const problemCodes = [];
  const next = [];
  if (bridgeTaskEnvelopeMissing) problemCodes.push('bridge-task-envelope-missing');
  else if (sessionTaskUnbound) problemCodes.push('task-selection-not-session-bound');
  for (const code of evidenceProjection.problemCodes) problemCodes.push(code);
  let stateReadable = Boolean(repoRoot && !guardConfig?.configError && gitStatus !== 'UNKNOWN');
  let executionReconciled = leaseStatus === 'LOCKED' ? 'ACTIVE' : (leaseStatus === 'UNLOCKED' ? 'RECONCILED' : 'UNKNOWN');
  let storageSettled = stagedOut?.status !== 'DRIFT' && !guardConfig?.configError;

  if (activeOps.length > 0) {
    executionReconciled = 'UNKNOWN';
    storageSettled = false;
    problemCodes.push('writer-active-op-present');
    next.push({
      action: 'inspect-writer-lease',
      command: `node scripts/writer-lease.mjs status "${repoRoot || '.'}"`,
      reason: 'writer.active/*.op exists; verify prior writer stopped before recovering.',
    });
  }
  if (leaseHeld && leaseId) {
    next.push({
      action: 'verify-or-break-after-confirm',
      command: `node scripts/writer-lease.mjs break "${repoRoot || '.'}" --expect-id ${leaseId} --reason "confirmed old writer stopped"`,
      reason: 'Writer lease is currently held; break only after confirming holder process exited.',
    });
  }
  if (taskLocks.length > 0) {
    executionReconciled = 'UNKNOWN';
    storageSettled = false;
    problemCodes.push('task-tx-lock-present');
    const firstTask = taskLocks[0].replace(/\.tx\.lock$/, '');
    next.push({
      action: 'recover-task-lock-after-confirm',
      command: `node scripts/task-envelope.mjs recover-lock "${repoRoot || '.'}" --task-id ${firstTask} --reason "confirmed process stopped"`,
      reason: 'Task .tx.lock exists; confirm no process is writing before recovering.',
    });
  }

  const taskList = dsDir && core.controllerSdk && typeof core.controllerSdk.listLocalTasksAsync === 'function'
    ? await core.controllerSdk.listLocalTasksAsync({ dsDir, limit: 30 })
    : [];
  return {
    dsDir,
    taskList,
    configSources: Array.isArray(effectiveConfig?.sources) ? effectiveConfig.sources : [],
    writerStatus: leaseStatus,
    leaseHeld,
    leaseOwner,
    leaseId,
    leaseExecutionPackageId: writerOut?.executionPackageId || null,
    stagedStatus: stagedOut?.status || 'UNKNOWN',
    taskId: latestEnvelope?.taskId || bridgeSession?.taskId || null,
    envelopeStatus: latestEnvelope?.status || null,
    attempt: latestEnvelope?.attempt ?? bridgeSession?.attempt ?? null,
    candidateHead: latestEnvelope?.candidateHead || null,
    candidateTree: latestEnvelope?.candidateTree || null,
    executionPackageId: latestEnvelope?.executionPackageId || null,
    qualityGateStatus,
    configStatus: effectiveConfig?.status || 'NOT_CONFIGURED',
    effectiveConfig: effectiveConfig ? {
      schema: effectiveConfig.schema,
      ok: effectiveConfig.ok,
      status: effectiveConfig.status,
      config: effectiveConfig.config,
      provenance: effectiveConfig.provenance,
      conflicts: effectiveConfig.conflicts,
      errors: effectiveConfig.errors,
    } : null,
    ciStatus: evidenceProjection.ci.status || 'UNKNOWN',
    ciRawStatus: evidenceProjection.ci.rawStatus,
    reviewStatus: effectiveReviewStatus || 'UNKNOWN',
    reviewRawStatus: evidenceProjection.review.rawStatus,
    reviewEvidenceBinding: reviewBinding,
    ciEvidenceBinding: ciBinding,
    reviewIdentityTrust: evidenceProjection.review.identityTrust,
    reviewRecord,
    ciRecord,
    reviewEvidenceGrade,
    projectionSchema: evidenceProjection.schema,
    normalizedVerdict: evidenceProjection.normalizedVerdict,
    taskSessionBound,
    hostEvidenceStatus,
    parallelAdmission,
    recovery: {
      stateReadable,
      executionReconciled,
      storageSettled,
      problemCodes,
      next,
    },
    bridgeSession,
    taskViews,
    bridgeRequests,
    advisorCallsByTask,
    advisorRegistryError,
  };
}
