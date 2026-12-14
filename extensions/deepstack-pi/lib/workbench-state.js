/**
 * Pure async `.deepstack/` state projection & non-authoritative workbench preferences.
 *
 * Strict constraints (tests/pi-extension-security.test.mjs):
 * - Zero fs.*Sync, zero spawnSync, zero network calls, zero lock deletion.
 * - Never promotes UNKNOWN to PASS/FAIL; never authorizes Managed mode.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

async function readJsonOrNullAsync(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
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
      ...(prefs.locale ? { locale: prefs.locale } : {}),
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

export async function appendBridgeRequestAsync(dsDir, requestItem) {
  if (!dsDir) return false;
  try {
    await fs.mkdir(dsDir, { recursive: true });
    const target = path.join(dsDir, 'bridge-requests.json');
    const existing = await readJsonOrNullAsync(target);
    const items = Array.isArray(existing?.requests) ? existing.requests : [];
    items.push(requestItem);
    const payload = { schema: 1, requests: items.slice(-50) };
    const tmp = `${target}.tmp.${process.pid}`;
    await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, target);
    return true;
  } catch {
    return false;
  }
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
  let reviewEvidence = null;
  let ciEvidence = null;

  if (dsDir) {
    const envelopesDir = path.join(dsDir, 'envelopes');
    const activeDir = path.join(dsDir, 'writer.active');
    const [envEntries, activeEntries, bSession, bReqs, revEv, ciEv] = await Promise.all([
      listDirSafeAsync(envelopesDir),
      listDirSafeAsync(activeDir),
      readJsonOrNullAsync(path.join(dsDir, 'bridge-session.json')),
      readJsonOrNullAsync(path.join(dsDir, 'bridge-requests.json')),
      readJsonOrNullAsync(path.join(dsDir, 'review-evidence.json')),
      readJsonOrNullAsync(path.join(dsDir, 'ci-evidence.json')),
    ]);

    activeOps = activeEntries.filter((e) => e.isFile() && e.name.endsWith('.op')).map((e) => e.name);
    bridgeSession = bSession && typeof bSession === 'object' ? bSession : null;
    bridgeRequests = Array.isArray(bReqs?.requests) ? bReqs.requests : [];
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
    if (envCandidates.length > 0) {
      const top = envCandidates[0];
      const parsed = await readJsonOrNullAsync(top.taskJsonPath);
      const evEntries = await listDirSafeAsync(path.join(top.taskDir, 'events'));
      let maxAttempt = 1;
      let latestCandidateHead = parsed?.baselineHeadSha || parsed?.expectedRevision || null;
      let latestState = 'dispatched';
      for (const ev of evEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ev.isFile() || !ev.name.endsWith('.json')) continue;
        const evData = await readJsonOrNullAsync(path.join(top.taskDir, 'events', ev.name));
        if (evData && typeof evData === 'object') {
          if (Number.isInteger(evData.attempt)) maxAttempt = Math.max(maxAttempt, evData.attempt);
          if (evData.candidateHeadSha) latestCandidateHead = evData.candidateHeadSha;
          if (evData.class) latestState = evData.class;
        }
      }
      if (parsed && typeof parsed === 'object') {
        latestEnvelope = {
          taskId: parsed.taskId || top.taskId,
          status: latestState,
          attempt: maxAttempt,
          candidateHead: latestCandidateHead,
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
  function evidenceBinding(evidence, kind) {
    if (!evidence) return 'absent';
    const hasTaskField = evidence.taskId !== undefined;
    const candidate = evidence.candidateSha ?? evidence.commitSha ?? evidence.commit;
    const hasCandidateField = candidate !== undefined;
    if (!hasTaskField && !hasCandidateField) return kind === 'review' ? 'unbound' : 'unbound-external';
    if (hasTaskField && currentTaskId && evidence.taskId !== currentTaskId) return 'stale-task';
    if (hasCandidateField && currentCandidate && candidate !== currentCandidate) return 'stale-candidate';
    if ((hasTaskField && !currentTaskId) || (hasCandidateField && !currentCandidate)) return 'unverified';
    return 'bound';
  }
  const reviewBinding = evidenceBinding(reviewEvidence, 'review');
  const ciBinding = evidenceBinding(ciEvidence, 'ci');
  const reviewStale = reviewBinding === 'stale-task' || reviewBinding === 'stale-candidate' || reviewBinding === 'unbound';
  const ciStale = ciBinding === 'stale-task' || ciBinding === 'stale-candidate';
  const effectiveReviewStatus = reviewEvidence ? (reviewStale ? 'UNKNOWN' : (reviewEvidence.status || null)) : null;
  if (latestEnvelope) latestEnvelope.reviewStatus = effectiveReviewStatus;

  const piWebHost = hostsRegistry?.hosts?.['pi-web'] || null;
  const hostEvidenceStatus = piWebHost?.evidenceStatus || 'UNKNOWN';
  const parallelAdmission = piWebHost?.parallelAdmission || 'SEQUENTIAL_FALLBACK';

  const leaseStatus = writerOut?.status || 'UNKNOWN';
  const leaseHeld = Boolean(writerOut?.held || leaseStatus === 'LOCKED');
  const leaseOwner = writerOut?.holder?.owner || writerOut?.owner || writerOut?.holder?.sessionId || null;
  const leaseId = writerOut?.id || writerOut?.leaseId || null;

  const problemCodes = [];
  const next = [];
  if (reviewStale) problemCodes.push(`review-evidence-${reviewBinding}`);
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
    executionPackageId: latestEnvelope?.executionPackageId || null,
    qualityGateStatus: repoCfg?.verification
      ? `configured (${(repoCfg.verification.requiredWorkflows || []).join(',') || 'local'})`
      : 'NOT_CONFIGURED',
    ciStatus: ciStale ? 'UNKNOWN' : (ciEvidence?.status || 'UNKNOWN'),
    reviewStatus: effectiveReviewStatus || 'UNKNOWN',
    reviewEvidenceBinding: reviewBinding,
    ciEvidenceBinding: ciBinding,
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
  };
}
