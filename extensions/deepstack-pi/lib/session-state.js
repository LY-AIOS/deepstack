/**
 * Session-scoped state store & pure UI formatters for DeepStack's Pi Extension.
 *
 * All state lives inside `createSessionStore()` (zero module-level mutable state).
 * Keys bind `(sessionId, gitCommonDir || cwd)` so independent sessions never bleed
 * repository bindings, risk preflights, durability settings, or status UI.
 */

export function makeSessionKey(sessionId, gitCommonDir, cwd) {
  const sid = sessionId || 'unknown-session';
  const scope = gitCommonDir ? `git:${gitCommonDir}` : `dir:${cwd || 'unknown-cwd'}`;
  return `${sid}::${scope}`;
}

export function createSessionStore() {
  const sessions = new Map();

  function getOrCreate({ sessionId, sessionFile = null, cwd, repoRoot = null, gitCommonDir = null, isGitRepo = false }) {
    const key = makeSessionKey(sessionId, gitCommonDir, cwd);
    let entry = sessions.get(key);
    if (!entry) {
      entry = {
        key,
        sessionId: sessionId || 'unknown-session',
        sessionFile,
        cwd,
        repoRoot,
        gitCommonDir,
        isGitRepo,
        mode: 'observe',
        managedAdmitted: false,
        identityTrust: 'caller-declared',
        extensionLoaded: true,
        hostMode: 'unknown',
        modelLabel: 'unknown',
        preflight: null,
        guardConfig: {
          protectedPathsCount: 0,
          userBashPolicy: 'observe',
          explicitConfigured: false,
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
        forkObserved: false,
        degraded: false,
        degradeReason: null,
      };
      sessions.set(key, entry);
    }
    return entry;
  }

  function findBySessionId(sessionId) {
    if (!sessionId) return [];
    const out = [];
    for (const entry of sessions.values()) {
      if (entry.sessionId === sessionId) out.push(entry);
    }
    return out;
  }

  function deleteBySessionId(sessionId) {
    if (!sessionId) return 0;
    let deleted = 0;
    for (const [key, entry] of sessions.entries()) {
      if (entry.sessionId === sessionId) {
        sessions.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  function size() {
    return sessions.size;
  }

  return {
    getOrCreate,
    findBySessionId,
    deleteBySessionId,
    size,
  };
}

export function formatStatusLine(state) {
  if (!state) return 'DeepStack[UNBOUND]';
  const modeTag = state.mode === 'observe-guarded' ? 'OBS+GUARD' : 'OBS';
  const risk = state.preflight?.riskTier || 'L?';
  const flags = [];
  if (state.degraded) flags.push('DEGRADED');
  if (state.lastAborted || state.lifecycle === 'aborted') flags.push('ABORTED');
  if (state.guardStats.blocked > 0) flags.push(`BLK:${state.guardStats.blocked}`);
  if (state.readonlySnapshot.writerStatus && state.readonlySnapshot.writerStatus !== 'UNQUERIED') {
    flags.push(`LEASE:${state.readonlySnapshot.writerStatus}`);
  }
  const suffix = flags.length ? ` | ${flags.join(' | ')}` : '';
  return `DS[${modeTag}] ${risk} | Managed:NO${suffix}`;
}

export function formatWidgetLines(state) {
  if (!state) return ['DeepStack: unbound'];
  const repoLabel = state.repoRoot
    ? `git:${state.repoRoot.split(/[\\/]/).filter(Boolean).at(-1) || '.'}`
    : 'non-git';
  const risk = state.preflight
    ? `${state.preflight.riskTier} (${state.preflight.triggers.join(',') || 'none'} | ${state.preflight.fallback})`
    : 'pending';
  const guardSummary = `rules=${state.guardConfig.protectedPathsCount} user_bash=${state.guardConfig.userBashPolicy} blk=${state.guardStats.blocked} unk=${state.guardStats.unknownCoverage}`;
  const stateSummary = `phase=${state.lifecycle}${state.lastAborted ? ' (ABORTED)' : ''}${state.degraded ? ` DEGRADED(${state.degradeReason || 'error'})` : ''}`;
  return [
    `DeepStack ${state.mode} (Managed:NO | trust=${state.identityTrust}) | ${repoLabel} | risk=${risk}`,
    `${guardSummary} | lease=${state.readonlySnapshot.writerStatus} | ${stateSummary}`,
  ];
}
