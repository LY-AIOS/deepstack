const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const ERROR_LINE_RE =
  /\b(error|fail(?:ed|ure)?|exception|traceback|assertionerror|assert|typeerror|referenceerror|syntaxerror|not ok|timed? ?out)\b|✖|×|✗|:\d+:\d+|,\s*line \d+\b/i;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

export function extractFailureSummary(stdout, stderr, { maxLines = 12, maxChars = 800 } = {}) {
  const combined = [stripAnsi(stderr), stripAnsi(stdout)].filter(Boolean).join('\n');
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) return '';

  const matched = [];
  for (const line of lines) {
    if (ERROR_LINE_RE.test(line) && matched[matched.length - 1] !== line) {
      matched.push(line);
    }
  }

  const chosen = (matched.length > 0 ? matched : lines).slice(-maxLines);
  let summary = chosen.join('\n');
  if (summary.length > maxChars) {
    summary = `${summary.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  return summary;
}

export function compactProjectDoctor(result) {
  const out = {
    status: result.status,
    repo: result.repo,
    git: {
      status: result.git?.status ?? null,
      branch: result.git?.branch ?? null,
    },
    workflow: result.policy?.workflow ?? null,
    authorityPaths: result.authorityPaths || [],
    taskStatus: result.task?.status ?? null,
    technologies: result.technologies || [],
    reasons: result.reasons || [],
  };
  if (result.onboarding?.commands?.length) out.commands = result.onboarding.commands;
  if (result.onboarding?.protectedPaths?.length) out.protectedPaths = result.onboarding.protectedPaths;
  return out;
}

export function compactQualityGatePlan(result) {
  if (result.schema === 2) {
    const components = {};
    for (const [id, categories] of Object.entries(result.components || {})) {
      const configured = {};
      for (const [cat, item] of Object.entries(categories || {})) {
        if (item?.status && item.status !== 'NOT_CONFIGURED') {
          configured[cat] = item;
        }
      }
      components[id] = configured;
    }
    return {
      schema: 2,
      command: 'plan',
      status: result.status,
      components,
    };
  }

  const checks = {};
  for (const [cat, item] of Object.entries(result.checks || {})) {
    if (item?.status && item.status !== 'NOT_CONFIGURED') {
      checks[cat] = item;
    }
  }
  return {
    schema: 1,
    command: 'plan',
    status: result.status,
    configured: result.configured || [],
    checks,
  };
}

export function compactQualityGateRun(result, rawStdout = '', rawStderr = '') {
  const out = { schema: result.schema };
  if ('command' in result) out.command = result.command;
  if ('action' in result) out.action = result.action;
  out.status = result.status;
  if ('category' in result) out.category = result.category;
  if ('component' in result) out.component = result.component;
  if ('exitCode' in result) out.exitCode = result.exitCode;
  if ('elapsedMs' in result) out.elapsedMs = result.elapsedMs;
  if ('reason' in result) out.reason = result.reason;

  if (result.status === 'FAIL' || result.status === 'TIMEOUT') {
    out.failureSummary = extractFailureSummary(rawStdout, rawStderr);
    out.nextAction = 'Inspect failureSummary and fix the failing check before retrying.';
  } else if (result.status === 'REJECTED') {
    out.nextAction = 'Review manifest allowlist/policy; do not bypass quality-gate constraints.';
  }
  return out;
}

export function compactStagedCheck(result, checkPayload = null) {
  const out = {
    status: result.status,
    stagedCount: Array.isArray(result.stagedPaths) ? result.stagedPaths.length : 0,
  };
  if (result.checkStatus !== undefined) out.checkStatus = result.checkStatus;
  if (Array.isArray(result.warnings) && result.warnings.length) out.warnings = result.warnings;
  if (result.status !== 'PASS') {
    const reasons = result.reasons || [];
    out.reasons = reasons;
    if (checkPayload?.failureSummary) {
      out.failureSummary = checkPayload.failureSummary;
    }
    if (reasons.includes('index-flags-present')) {
      out.nextAction = 'Clear skip-worktree/assume-unchanged flags (git update-index --no-skip-worktree --no-assume-unchanged) so the compared bytes are real.';
    } else if (reasons.includes('no-staged-changes')) {
      out.nextAction = 'Stage changes with git add before running staged-check.';
    } else if (
      reasons.includes('unstaged-changes') ||
      reasons.includes('untracked-files') ||
      reasons.includes('index-changed') ||
      reasons.includes('head-changed')
    ) {
      out.nextAction =
        'Align working tree with Git index (stage or stash unstaged/untracked changes) and re-run staged-check.';
    } else {
      out.nextAction = 'Resolve staged-check failure reasons and re-run staged-check.';
    }
  }
  return out;
}

export function compactCiEvidence(result) {
  const out = { status: result.status };
  if (result.repository) out.repository = result.repository;
  if (result.sha) out.sha = String(result.sha).slice(0, 12);
  if (Array.isArray(result.warnings) && result.warnings.length) out.warnings = result.warnings;

  if (result.status === 'PASS') {
    out.verifiedWorkflows = Object.values(result.workflows || {}).filter((v) => v === 'PASS').length;
  } else {
    const reasons = result.reasons || [];
    out.reasons = reasons;
    if (Array.isArray(result.missing) && result.missing.length) out.missing = result.missing;
    if (Array.isArray(result.failed) && result.failed.length) out.failed = result.failed;
    if (reasons.includes('invalid-full-sha')) {
      out.nextAction = 'Provide a full 40-character commit SHA.';
    } else if (reasons.includes('required-workflows-not-configured')) {
      out.nextAction = 'Pass at least one --required <workflowName>.';
    } else if (reasons.some((reason) => String(reason).startsWith('github-'))) {
      out.nextAction = 'Verify gh CLI authentication and GitHub Actions availability.';
    } else {
      out.nextAction = 'Wait for or fix failing required CI workflows for this exact commit SHA.';
    }
  }
  return out;
}

export function compactReviewEvidence(data) {
  const out = { status: data.status };
  // Warnings (shallow-clone baseline, unresolved default branch, ignored base branch) are part of the
  // verdict; hiding them in compact mode would make a weakened review look clean.
  if (Array.isArray(data.warnings) && data.warnings.length) out.warnings = data.warnings;
  if (data.ownerVerdict) out.ownerVerdict = data.ownerVerdict;
  if (data.repository) out.repository = data.repository;
  if (data.commitSha) out.commitSha = String(data.commitSha).slice(0, 12);
  if (Array.isArray(data.changedFiles)) out.changedFilesCount = data.changedFiles.length;
  if (data.policyAudit && (data.policyAudit.weakened || data.policyAudit.modifiedAcceptanceFiles?.length)) {
    out.policyAudit = {
      weakened: data.policyAudit.weakened,
      modifiedAcceptanceFiles: data.policyAudit.modifiedAcceptanceFiles,
    };
  }

  if (data.status !== 'READY_FOR_HUMAN_REVIEW') {
    if (data.reason) out.reason = data.reason;
    if (Array.isArray(data.reasons) && data.reasons.length) out.reasons = data.reasons;
    const missingChecks = Array.isArray(data.localChecks)
      ? data.localChecks.filter((c) => c.status !== 'PASS').map((c) => `${c.component}:${c.category}`)
      : data.missingChecks;
    if (Array.isArray(missingChecks) && missingChecks.length) out.missingChecks = missingChecks;
    out.nextAction =
      'Satisfy missing or blocked review evidence (committed config, local check reports, exact-SHA CI) before requesting human review.';
  }
  return out;
}

export function compactHostAcceptance(summary) {
  const out = { command: summary.command };
  if ('ok' in summary) out.ok = summary.ok;
  if ('status' in summary) out.status = summary.status;
  if ('verificationTier' in summary) out.verificationTier = summary.verificationTier;
  if ('countsAsLiveVerified' in summary) out.countsAsLiveVerified = summary.countsAsLiveVerified;

  if (summary.command === 'suite') {
    out.ran = summary.ran;
    out.passed = summary.passed;
    out.failed = summary.failed;
    if (!summary.ok) {
      out.failures = (summary.results || [])
        .filter((r) => !r.ok)
        .map(({ id, status, expect, reason }) => ({ id, status, expect, ...(reason ? { reason } : {}) }));
      out.nextAction = 'Inspect failed host-acceptance cases and fix route/adjudication regressions.';
    }
  } else if (summary.command === 'probe-live') {
    if (summary.host) out.host = summary.host;
    if (summary.reason) out.reason = summary.reason;
    if (!summary.ok && summary.status !== 'BLOCKED_NOT_CONFIGURED') {
      out.nextAction = 'Check live host adapter configuration and probe output.';
    }
  } else if (summary.command === 'skill-gate') {
    out.hostId = summary.hostId;
    out.decision = summary.decision;
    out.parallelAllowed = summary.parallelAllowed;
    if (summary.reason) out.reason = summary.reason;
    if (summary.admission) out.admission = summary.admission;
    if (typeof summary.evidenceCurrency === 'boolean') out.evidenceCurrency = summary.evidenceCurrency;
    if (summary.scope) out.scope = summary.scope;
    out.gates = (summary.gates || []).map(({ skill, allowed, missing = [], unknownCapabilities = [], reason }) => ({
      skill, allowed, ...(reason ? { reason } : {}), ...(missing.length ? { missing } : {}),
      ...(unknownCapabilities.length ? { unknownCapabilities } : {}),
    }));
    // DS-PAR-4: the parallel scenario verdict names the capability that blocks the run, so the
    // degradation statement can say WHICH capability lacks current-version evidence.
    if (summary.parallelScenario) {
      const { required = [], allowed, missing = [], stale = [], reason } = summary.parallelScenario;
      out.parallelScenario = { required, allowed, ...(reason ? { reason } : {}),
        ...(missing.length ? { missing } : {}), ...(stale.length ? { stale } : {}) };
    }
    if (summary.status !== 'PASS') {
      out.nextAction = summary.reason === 'unknown-host'
        ? 'The host id is not registered in evals/hosts.json; register it or pick a known host.'
        : 'Skill gates require a well-formed evals/hosts.json registry.';
    } else if (summary.decision === 'DECLINE') {
      out.nextAction = 'Parallel skills are not permitted for this host: execute sequentially and state the degradation. A sequential independent review in a separate session is still available.';
    } else {
      out.nextAction = 'Parallel skills are permitted for this host.';
    }
  } else if (summary.command === 'import') {
    out.total = Array.isArray(summary.importAdjudication) ? summary.importAdjudication.length : 0;
    if (!summary.ok) {
      out.failures = (summary.importAdjudication || [])
        .filter((c) => !c.ok)
        .map(({ id, status, reason }) => ({ id, status, ...(reason ? { reason } : {}) }));
      out.nextAction = 'Fix invalid or failing imported host evidence entries.';
    }
  } else if (summary.command === 'record-fixture') {
    if (summary.path) out.path = summary.path;
  }

  return out;
}

export function compactGoalState(payload) {
  if (payload.host && 'nativeGoal' in payload) {
    return {
      host: payload.host,
      status: payload.status,
      nativeGoal: payload.nativeGoal,
      sessionRecovery: payload.sessionRecovery,
      recommendation: payload.recommendation,
    };
  }
  if (payload.error) {
    return {
      ok: false,
      command: payload.command || null,
      error: payload.error,
      nextAction: String(payload.error).startsWith('revision-conflict')
        ? 'Run goal-state summary; re-apply the change with the current revision only if it is still valid.'
        : 'Fix goal-state arguments or checkpoint schema and retry.',
    };
  }

  const out = {
    ok: payload.ok,
    command: payload.command,
    revision: payload.revision ?? payload.data?.revision,
    status: payload.status ?? payload.data?.status,
    phase: payload.phase ?? payload.data?.current_phase,
  };
  if (payload.meaning) out.meaning = payload.meaning;
  if (payload.command === 'summary') {
    out.goal = payload.goal;
    out.next_step = payload.next_step;
    out.evidence_count = payload.evidence_count;
    out.blockers = payload.blockers;
    if (payload.amendments?.length) out.amendments = payload.amendments;
  }
  if (Array.isArray(payload.errors) && payload.errors.length) {
    out.errors = payload.errors;
    out.nextAction = 'Fix checkpoint validation errors and re-run goal-state validate.';
  }
  return out;
}

export function compactIssueGovernance(payload) {
  const out = { status: payload.status };
  if (payload.repository) out.repository = payload.repository;
  if ('count' in payload) {
    out.count = payload.count;
    out.counts = payload.counts;
  }
  if (Array.isArray(payload.candidates)) {
    out.candidates = payload.candidates.map(({ number, key, semantic, title }) => ({ number, key, semantic, title }));
  }
  if ('issue' in payload) {
    out.issue = payload.issue;
    if (payload.evidenceStatus) out.evidenceStatus = payload.evidenceStatus;
    if (payload.path) out.path = payload.path;
  }
  if (payload.status !== 'PASS') {
    if (payload.reason) out.reason = payload.reason;
    if (payload.status === 'NOT_CONFIGURED') {
      out.nextAction = 'Declare issueIndex policy in deepstack.config.json to enable issue-governance.';
    } else if (payload.status === 'REJECTED') {
      out.nextAction = 'Fix matrixDir policy path so it stays safely inside the repository.';
    } else {
      out.nextAction = 'Verify gh CLI auth, issue number, and boundary section configuration.';
    }
  }
  return out;
}

export function compactCheckPlugin({ ok, manifests, skills, routeCases, errors = [] }) {
  if (ok) {
    return { ok: true, manifests, skills, routeCases };
  }
  return {
    ok: false,
    errorCount: errors.length,
    errors: errors.slice(0, 12),
    nextAction: 'Fix reported plugin manifest, skill, or eval contract errors and re-run check-plugin.mjs.',
  };
}
