/**
 * Pure async `.deepstack/` state projection & non-authoritative workbench preferences.
 *
 * Strict constraints (tests/pi-extension-security.test.mjs):
 * - Zero fs.*Sync, zero spawnSync, zero network calls, zero lock deletion.
 * - Never promotes UNKNOWN to PASS/FAIL; never authorizes Managed mode.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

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
    advisorMode: ['off', 'manual', 'bounded-auto'].includes(prefs.advisorMode) ? prefs.advisorMode : 'manual',
    searchRewriteEnabled: prefs.searchRewriteEnabled === true,
    locale: prefs.locale === 'zh' || prefs.locale === 'en' ? prefs.locale : null,
  };
}

export async function saveWorkbenchPrefsAsync(dsDir, prefs = {}) {
  if (!dsDir) return false;
  try {
    await fs.mkdir(dsDir, { recursive: true });
    const safe = {
      schema: 1,
      advisorMode: ['off', 'manual', 'bounded-auto'].includes(prefs.advisorMode) ? prefs.advisorMode : 'manual',
      searchRewriteEnabled: prefs.searchRewriteEnabled === true,
      ...((prefs.locale === 'zh' || prefs.locale === 'en') ? { locale: prefs.locale } : {}),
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
  const [repoCfg, hostsRegistry] = await Promise.all([
    repoRoot ? readJsonOrNullAsync(path.join(repoRoot, 'deepstack.config.json')) : null,
    deepstackRoot ? readJsonOrNullAsync(path.join(deepstackRoot, 'evals', 'hosts.json')) : null,
  ]);

  let latestEnvelope = null;
  let taskLocks = [];
  let activeOps = [];
  let bridgeSession = null;
  let bridgeRequests = [];
  let advisorCallsByTask = Object.create(null);
  let advisorRegistryError = null;
  let reviewEvidence = null;
  let ciEvidence = null;
  // R2-01C §2C: session-binding state of the displayed task.
  let boundTaskId = null;
  let bridgeTaskEnvelopeMissing = false;
  let sessionTaskUnbound = false;

  if (dsDir) {
    const envelopesDir = path.join(dsDir, 'envelopes');
    const activeDir = path.join(dsDir, 'writer.active');
    const [envEntries, activeEntries, bSession, bReqsRead, revEv, ciEv] = await Promise.all([
      listDirSafeAsync(envelopesDir),
      listDirSafeAsync(activeDir),
      readJsonOrNullAsync(path.join(dsDir, 'bridge-session.json')),
      readAdvisorRegistrySafeAsync(path.join(dsDir, 'bridge-requests.json')),
      readJsonOrNullAsync(path.join(dsDir, 'review-evidence.json')),
      readJsonOrNullAsync(path.join(dsDir, 'ci-evidence.json')),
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

  // CI/Review evidence only counts as current when it is bound to the task (and candidate)
  // shown on screen; stale or unbound evidence must not be displayed as the verdict (R1 §6 P1-08).
  const currentTaskId = latestEnvelope?.taskId || bridgeSession?.taskId || null;
  const currentCandidate = latestEnvelope?.candidateHead || null;
  const currentAttempt = latestEnvelope
    ? (Number.isInteger(latestEnvelope.attempt) ? latestEnvelope.attempt : null)
    : (Number.isInteger(bridgeSession?.attempt) ? bridgeSession.attempt : null);
  function evidenceBinding(evidence, kind) {
    if (!evidence) return 'absent';
    const hasTaskField = evidence.taskId !== undefined;
    const candidate = evidence.candidateSha ?? evidence.commitSha ?? evidence.commit;
    const hasCandidateField = candidate !== undefined;
    if (!hasTaskField && !hasCandidateField) return kind === 'review' ? 'unbound' : 'unbound-external';
    if (hasTaskField && currentTaskId && evidence.taskId !== currentTaskId) return 'stale-task';
    if (hasCandidateField && currentCandidate && candidate !== currentCandidate) return 'stale-candidate';
    if ((hasTaskField && !currentTaskId) || (hasCandidateField && !currentCandidate)) return 'unverified';
    // CI evidence is bound at the sha level of its external contract (scripts/ci-evidence.mjs):
    // the recorded status stays visible and unbound evidence keeps its flag (R1 P1-08).
    // Review evidence must satisfy the full R2-01B gateway contract to display as the current
    // verdict: a pinned candidate, the current attempt and the candidate tree. Identity stays
    // caller-declared and is never upgraded to a formal review here.
    if (kind !== 'review') return 'bound';
    if (currentCandidate && !hasCandidateField) return 'unverified-candidate';
    if (currentAttempt !== null) {
      if (evidence.attempt === undefined) return 'unverified-attempt';
      if (evidence.attempt !== currentAttempt) return 'stale-attempt';
    }
    const tree = typeof evidence.candidateTree === 'string' ? evidence.candidateTree : '';
    if (!/^[0-9a-f]{40}$/.test(tree)) return 'unverified-tree';
    return 'bound';
  }
  const reviewBinding = evidenceBinding(reviewEvidence, 'review');
  const ciBinding = evidenceBinding(ciEvidence, 'ci');
  const reviewStale = reviewBinding !== 'bound' && reviewBinding !== 'absent';
  const ciStale = ciBinding === 'stale-task' || ciBinding === 'stale-candidate';
  const effectiveReviewStatus = reviewEvidence ? (reviewStale ? 'UNKNOWN' : (reviewEvidence.status || null)) : null;
  if (latestEnvelope) latestEnvelope.reviewStatus = effectiveReviewStatus;

  // Evidence grade is a display-layer classification, never an upgrade of the recorded
  // authority: anything unbound is "unverified" and lab-scoped evidence is never formal.
  let reviewEvidenceGrade = null;
  if (reviewEvidence) {
    if (reviewBinding !== 'bound') reviewEvidenceGrade = 'unverified';
    else if (reviewEvidence.formalAcceptanceGranted === true && reviewEvidence.evidenceAuthority !== 'experimental-isolated-lab') {
      reviewEvidenceGrade = 'formal-production';
    } else {
      reviewEvidenceGrade = reviewEvidence.evidenceAuthority || 'experimental-isolated-lab';
    }
  }
  const reviewRecord = reviewEvidence ? {
    status: effectiveReviewStatus,
    rawStatus: reviewEvidence.status || null,
    binding: reviewBinding,
    taskId: reviewEvidence.taskId ?? null,
    attempt: reviewEvidence.attempt ?? null,
    candidateSha: reviewEvidence.candidateSha ?? null,
    candidateTree: reviewEvidence.candidateTree ?? null,
    reviewerClientId: reviewEvidence.reviewerClientId ?? null,
    reviewerHostId: reviewEvidence.reviewerHostId ?? null,
    reviewerSessionId: reviewEvidence.reviewerSessionId ?? null,
    independence: reviewEvidence.independence ?? null,
    identityTrust: reviewEvidence.identityTrust ?? null,
    evidenceAuthority: reviewEvidence.evidenceAuthority ?? null,
    evidenceRefs: Array.isArray(reviewEvidence.evidenceRefs) ? reviewEvidence.evidenceRefs : [],
    summary: reviewEvidence.summary ?? null,
    adjudication: reviewEvidence.adjudication ?? null,
    recordedAt: reviewEvidence.recordedAt ?? null,
    formalAcceptanceGranted: reviewEvidence.formalAcceptanceGranted === true,
    evidenceGrade: reviewEvidenceGrade,
  } : null;
  const ciRecord = ciEvidence ? {
    status: ciStale ? 'UNKNOWN' : (ciEvidence.status || 'UNKNOWN'),
    binding: ciBinding,
    commitSha: ciEvidence.commitSha ?? ciEvidence.headSha ?? ciEvidence.sha ?? ciEvidence.commit ?? null,
    runId: ciEvidence.runId ?? null,
    recordedAt: ciEvidence.recordedAt ?? ciEvidence.at ?? null,
  } : null;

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
  if (reviewStale) problemCodes.push(`review-evidence-${reviewBinding}`);
  if (reviewBinding === 'bound' && reviewEvidence?.identityTrust === 'caller-declared') {
    problemCodes.push('review-identity-caller-declared');
  }
  if (ciBinding === 'unbound-external') problemCodes.push('ci-evidence-unbound');
  else if (ciStale) problemCodes.push(`ci-evidence-${ciBinding}`);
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

  return {
    dsDir,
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
    qualityGateStatus: repoCfg?.verification
      ? `configured (${(repoCfg.verification.requiredWorkflows || []).join(',') || 'local'})`
      : 'NOT_CONFIGURED',
    ciStatus: ciStale ? 'UNKNOWN' : (ciEvidence?.status || 'UNKNOWN'),
    reviewStatus: effectiveReviewStatus || 'UNKNOWN',
    reviewEvidenceBinding: reviewBinding,
    ciEvidenceBinding: ciBinding,
    reviewIdentityTrust: reviewEvidence?.identityTrust || null,
    reviewRecord,
    ciRecord,
    reviewEvidenceGrade,
    taskSessionBound: Boolean(latestEnvelope && boundTaskId && latestEnvelope.taskId === boundTaskId),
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
    bridgeRequests,
    advisorCallsByTask,
    advisorRegistryError,
  };
}
