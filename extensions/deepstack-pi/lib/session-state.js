/**
 * Session-scoped state store & pure UI formatters for DeepStack's Pi Extension.
 *
 * All state lives inside `createSessionStore()` (zero module-level mutable state).
 * Active sessions are keyed by `sessionId` with monotonically increasing generations
 * and per-session `AbortController` fencing so reloads/switches never leak late UI updates
 * or stale repository/policy snapshots.
 */

export function makeSessionKey(sessionId, gitCommonDir, cwd) {
  const sid = sessionId || 'unknown-session';
  const scope = gitCommonDir ? `git:${gitCommonDir}` : `dir:${cwd || 'unknown-cwd'}`;
  return `${sid}::${scope}`;
}

export function createSessionStore() {
  const sessions = new Map();
  const closedSessions = new Set();
  let nextGeneration = 0;

  function closeEntry(entry) {
    if (!entry) return;
    entry.closed = true;
    try {
      entry.abortController?.abort();
    } catch {
      // ignore abort errors during teardown
    }
  }

  function markClosed(sessionId) {
    if (!sessionId) return;
    closedSessions.add(sessionId);
    const existing = sessions.get(sessionId);
    if (existing) {
      closeEntry(existing);
      sessions.delete(sessionId);
    }
  }

  function isClosed(sessionId) {
    return Boolean(sessionId && closedSessions.has(sessionId));
  }

  function clearClosed(sessionId) {
    if (sessionId) closedSessions.delete(sessionId);
  }

  function createOrReplace({
    sessionId,
    sessionFile = null,
    cwd,
    repoRoot = null,
    gitCommonDir = null,
    isGitRepo = false,
    gitStatus = isGitRepo ? 'GIT_REPO' : 'NOT_GIT',
    gitErrorKind = null,
  }) {
    const sid = sessionId || 'unknown-session';
    const existing = sessions.get(sid);
    if (existing) closeEntry(existing);

    nextGeneration += 1;
    const entry = {
      generation: nextGeneration,
      closed: false,
      abortController: new AbortController(),
      key: makeSessionKey(sid, gitCommonDir, cwd),
      sessionId: sid,
      sessionFile,
      cwd,
      repoRoot,
      gitCommonDir,
      isGitRepo,
      gitStatus,
      gitErrorKind,
      mode: 'observe',
      managedAdmitted: false,
      managedAuthorityKind: null,
      managedAuthReason: null,
      managedGrant: null,
      identityTrust: 'caller-declared',
      extensionLoaded: true,
      modelLabel: 'unknown',
      preflight: null,
      buildIdentity: { ok: true, reason: null, extVersion: null, coreVersion: null },
      guardConfig: {
        protectedPathsCount: 0,
        userBashPolicy: 'observe',
        explicitConfigured: false,
        configState: 'none',
        configError: null,
      },
      guardStats: {
        allowed: 0,
        blocked: 0,
        unknownCoverage: 0,
        userBashObserved: 0,
        userBashBlocked: 0,
        lastDecision: null,
      },
      readonlySnapshot: {
        writerStatus: 'UNQUERIED',
        stagedStatus: 'UNQUERIED',
        lastBatchStatus: null,
      },
      lifecycle: 'session_start',
      lastAborted: false,
      degraded: false,
      degradeReason: null,
    };
    sessions.set(sid, entry);
    return entry;
  }

  function rebind(entry, gitInfo, nextCwd) {
    if (!entry || entry.closed) return entry;
    entry.cwd = nextCwd;
    entry.repoRoot = gitInfo?.repoRoot ?? null;
    entry.gitCommonDir = gitInfo?.gitCommonDir ?? null;
    entry.isGitRepo = gitInfo?.isGitRepo ?? false;
    entry.gitStatus = gitInfo?.gitStatus || (entry.isGitRepo ? 'GIT_REPO' : 'NOT_GIT');
    entry.gitErrorKind = gitInfo?.gitErrorKind || null;
    entry.key = makeSessionKey(entry.sessionId, entry.gitCommonDir, entry.cwd);
    return entry;
  }

  function get(sessionId) {
    return sessionId ? (sessions.get(sessionId) || null) : null;
  }

  function isCurrent(entry) {
    return Boolean(entry && !entry.closed && sessions.get(entry.sessionId) === entry);
  }

  function findBySessionId(sessionId) {
    const entry = get(sessionId);
    return entry ? [entry] : [];
  }

  function deleteBySessionId(sessionId) {
    if (!sessionId) return 0;
    const entry = sessions.get(sessionId);
    closedSessions.add(sessionId);
    if (!entry) return 0;
    closeEntry(entry);
    sessions.delete(sessionId);
    return 1;
  }

  function activeSessionIds() {
    return [...sessions.keys()];
  }

  function size() {
    return sessions.size;
  }

  return {
    getOrCreate: createOrReplace,
    createOrReplace,
    rebind,
    get,
    isCurrent,
    markClosed,
    isClosed,
    clearClosed,
    findBySessionId,
    deleteBySessionId,
    activeSessionIds,
    size,
  };
}

export function formatStatusLine(state) {
  if (!state) return 'DeepStack[UNBOUND]';
  const modeTag = state.managedAdmitted
    ? 'MANAGED'
    : state.mode === 'observe-guarded'
      ? 'OBS+GUARD'
      : 'OBS';
  const managedTag = state.managedAdmitted
    ? `Managed:YES(${state.managedAuthorityKind || 'authorized'})`
    : 'Managed:NO';
  const risk = state.preflight?.riskTier || 'L?';
  const flags = [];
  if (state.gitStatus === 'UNKNOWN') flags.push('GIT:UNKNOWN');
  if (state.buildIdentity && !state.buildIdentity.ok) flags.push('DRIFT');
  if (state.degraded) flags.push('DEGRADED');
  if (state.lastAborted || state.lifecycle === 'aborted') flags.push('ABORTED');
  if (state.guardStats.blocked > 0) flags.push(`BLK:${state.guardStats.blocked}`);
  if (state.readonlySnapshot.writerStatus && state.readonlySnapshot.writerStatus !== 'UNQUERIED') {
    flags.push(`LEASE:${state.readonlySnapshot.writerStatus}`);
  }
  const suffix = flags.length ? ` | ${flags.join(' | ')}` : '';
  return `DS[${modeTag}] ${risk} | ${managedTag}${suffix}`;
}

export function formatWidgetLines(state) {
  if (!state) return ['DeepStack: unbound'];
  const repoLabel = state.gitStatus === 'UNKNOWN'
    ? `git:UNKNOWN(${state.gitErrorKind || 'err'})`
    : state.repoRoot
      ? `git:${state.repoRoot.split(/[\\/]/).filter(Boolean).at(-1) || '.'}`
      : 'non-git';
  const risk = state.preflight
    ? `${state.preflight.riskTier} (${state.preflight.triggers.join(',') || 'none'} | ${state.preflight.fallback})`
    : 'pending';
  const guardSummary = `rules=${state.guardConfig.protectedPathsCount} user_bash=${state.guardConfig.userBashPolicy} blk=${state.guardStats.blocked} unk=${state.guardStats.unknownCoverage}`;
  const stateSummary = `phase=${state.lifecycle}${state.lastAborted ? ' (ABORTED)' : ''}${state.degraded ? ` DEGRADED(${state.degradeReason || 'error'})` : ''}`;
  const managedStr = state.managedAdmitted ? `Managed:YES(${state.managedAuthorityKind || 'authorized'})` : 'Managed:NO';
  return [
    `DeepStack ${state.mode} (${managedStr} | trust=${state.identityTrust}) | ${repoLabel} | risk=${risk}`,
    `${guardSummary} | lease=${state.readonlySnapshot.writerStatus} | ${stateSummary}`,
  ];
}
