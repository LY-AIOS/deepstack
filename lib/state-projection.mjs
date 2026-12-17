/**
 * Shared task / evidence state projection (v0.3.15 R1).
 *
 * Pure, host-independent truth shaping: the Pi-Web workbench snapshot and any future
 * controller/UI consumer derive the same normalized evidence verdict from this module.
 * No I/O, no timers, no network. Never upgrades evidence; unbound or stale evidence is
 * reported as UNKNOWN with its raw recorded status preserved separately.
 */

const FULL_SHA = /^[0-9a-f]{40}$/;

function own(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function firstDefined(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (own(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function isFullSha(value) {
  return typeof value === 'string' && FULL_SHA.test(value);
}

function normalizeAttempt(value) {
  if (value === undefined || value === null) return null;
  return Number.isInteger(value) ? value : null;
}

function normalizeCandidate(value) {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : String(value);
}

export function normalizeTaskIdentity(task = {}) {
  const candidateHead = normalizeCandidate(task.candidateHead);
  const candidateTree = normalizeCandidate(task.candidateTree);
  return {
    taskId: typeof task.taskId === 'string' && task.taskId.trim() ? task.taskId.trim() : null,
    attempt: normalizeAttempt(task.attempt),
    candidateHead,
    candidateTree,
    taskSessionBound: task.taskSessionBound === true,
    candidateHeadValid: candidateHead === null ? null : isFullSha(candidateHead),
    candidateTreeValid: candidateTree === null ? null : isFullSha(candidateTree),
  };
}

function reviewIdentity(evidence) {
  const taskId = firstDefined(evidence, ['taskId']);
  const candidate = firstDefined(evidence, ['candidateSha', 'commitSha', 'commit']);
  const tree = firstDefined(evidence, ['candidateTree', 'candidateTreeSha', 'treeSha', 'tree']);
  const attempt = firstDefined(evidence, ['attempt']);
  return {
    hasTaskField: taskId !== undefined,
    taskId: taskId ?? null,
    hasCandidateField: candidate !== undefined,
    candidate: normalizeCandidate(candidate),
    hasTreeField: tree !== undefined,
    tree: normalizeCandidate(tree),
    hasAttemptField: attempt !== undefined,
    attempt: normalizeAttempt(attempt),
    attemptRaw: attempt,
  };
}

function ciIdentity(evidence) {
  const taskId = firstDefined(evidence, ['taskId']);
  const candidate = firstDefined(evidence, ['candidateSha', 'commitSha', 'headSha', 'sha', 'commit']);
  const tree = firstDefined(evidence, ['candidateTree', 'candidateTreeSha', 'treeSha', 'tree']);
  const attempt = firstDefined(evidence, ['attempt']);
  return {
    hasTaskField: taskId !== undefined,
    taskId: taskId ?? null,
    hasCandidateField: candidate !== undefined,
    candidate: normalizeCandidate(candidate),
    hasTreeField: tree !== undefined,
    tree: normalizeCandidate(tree),
    hasAttemptField: attempt !== undefined,
    attempt: normalizeAttempt(attempt),
    attemptRaw: attempt,
  };
}

function reviewBindingFor(ctx, evidence) {
  if (!evidence) return { binding: 'absent', identity: null };
  const id = reviewIdentity(evidence);
  // 1) Task binding: a review must name the displayed task; another task is stale.
  if (id.hasTaskField && ctx.taskId && id.taskId !== ctx.taskId) return { binding: 'stale-task', identity: id };
  if (id.hasTaskField && !ctx.taskId) return { binding: 'unverified', identity: id };
  if (!id.hasTaskField) return { binding: ctx.taskId ? 'unverified-task' : 'unverified', identity: id };
  // 2) Candidate SHA binding: must be a full SHA and match the displayed candidate.
  if (id.hasCandidateField && ctx.candidateHead && id.candidate !== ctx.candidateHead) {
    return { binding: 'stale-candidate', identity: id };
  }
  if (id.hasCandidateField && !ctx.candidateHead) return { binding: 'unverified', identity: id };
  if (!id.hasCandidateField) return { binding: 'unverified-candidate', identity: id };
  if (!isFullSha(id.candidate)) return { binding: 'unverified-candidate', identity: id };
  if (!isFullSha(ctx.candidateHead)) return { binding: 'unverified-candidate', identity: id };
  // 3) Attempt binding: current attempt is pinned by the displayed task.
  if (ctx.attempt !== null) {
    if (!id.hasAttemptField) return { binding: 'unverified-attempt', identity: id };
    if (id.attempt === null || id.attemptRaw !== ctx.attempt) return { binding: 'stale-attempt', identity: id };
  } else if (id.hasAttemptField) {
    return { binding: 'unverified-attempt', identity: id };
  }
  // 4) Candidate tree binding: required and must match the displayed candidate tree.
  if (!id.hasTreeField || !isFullSha(id.tree)) return { binding: 'unverified-tree', identity: id };
  if (!ctx.candidateTree) return { binding: 'unverified-tree', identity: id };
  if (!isFullSha(ctx.candidateTree)) return { binding: 'unverified-tree', identity: id };
  if (id.tree !== ctx.candidateTree) return { binding: 'stale-tree', identity: id };
  return { binding: 'bound', identity: id };
}

function ciBindingFor(ctx, evidence) {
  if (!evidence) return { binding: 'absent', identity: null };
  const id = ciIdentity(evidence);
  if (!id.hasTaskField && !id.hasCandidateField) return { binding: 'unbound-external', identity: id };
  if (id.hasTaskField && ctx.taskId && id.taskId !== ctx.taskId) return { binding: 'stale-task', identity: id };
  if (id.hasTaskField && !ctx.taskId) return { binding: 'unverified', identity: id };
  if (!id.hasTaskField && ctx.taskId && !id.hasCandidateField) return { binding: 'unverified', identity: id };
  if (id.hasCandidateField && ctx.candidateHead && id.candidate !== ctx.candidateHead) {
    return { binding: 'stale-candidate', identity: id };
  }
  if (id.hasCandidateField && !ctx.candidateHead) return { binding: 'unverified', identity: id };
  if (!id.hasCandidateField) return { binding: 'unverified-candidate', identity: id };
  if (!isFullSha(id.candidate)) return { binding: 'unverified-candidate', identity: id };
  if (!isFullSha(ctx.candidateHead)) return { binding: 'unverified-candidate', identity: id };
  if (id.hasAttemptField) {
    if (ctx.attempt === null) return { binding: 'unverified-attempt', identity: id };
    if (id.attempt === null || id.attemptRaw !== ctx.attempt) return { binding: 'stale-attempt', identity: id };
  }
  if (id.hasTreeField) {
    if (!isFullSha(id.tree)) return { binding: 'unverified-tree', identity: id };
    if (ctx.candidateTree) {
      if (!isFullSha(ctx.candidateTree)) return { binding: 'unverified-tree', identity: id };
      if (id.tree !== ctx.candidateTree) return { binding: 'stale-tree', identity: id };
    }
  }
  return { binding: 'bound', identity: id };
}

function reviewGradeFor(reviewEvidence, binding) {
  if (!reviewEvidence) return null;
  if (binding !== 'bound') return 'unverified';
  if (reviewEvidence.formalAcceptanceGranted === true && reviewEvidence.evidenceAuthority !== 'experimental-isolated-lab') {
    return 'formal-production';
  }
  return reviewEvidence.evidenceAuthority || 'experimental-isolated-lab';
}

function reviewRecordFor(reviewEvidence, binding, effectiveStatus, grade) {
  if (!reviewEvidence) return null;
  return {
    status: effectiveStatus,
    rawStatus: reviewEvidence.status || null,
    binding,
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
    evidenceGrade: grade,
  };
}

function ciRecordFor(ciEvidence, binding, effectiveStatus) {
  if (!ciEvidence) return null;
  const id = ciIdentity(ciEvidence);
  return {
    status: effectiveStatus,
    rawStatus: ciEvidence.status || null,
    binding,
    commitSha: id.hasCandidateField ? id.candidate : null,
    candidateTree: id.hasTreeField ? id.tree : null,
    attempt: id.hasAttemptField ? id.attemptRaw : null,
    runId: ciEvidence.runId ?? null,
    recordedAt: ciEvidence.recordedAt ?? ciEvidence.at ?? null,
  };
}

/**
 * Project a displayed task context + evidence records into one normalized state.
 * Effective statuses are produced only for fully bound evidence; raw recorded statuses
 * remain available separately for honest display.
 */
export function projectTaskEvidence({
  taskId = null,
  attempt = null,
  candidateHead = null,
  candidateTree = null,
  taskSessionBound = false,
  reviewEvidence = null,
  ciEvidence = null,
} = {}) {
  const task = normalizeTaskIdentity({ taskId, attempt, candidateHead, candidateTree, taskSessionBound });

  const review = reviewEvidence && typeof reviewEvidence === 'object' && !Array.isArray(reviewEvidence)
    ? reviewEvidence
    : null;
  const ci = ciEvidence && typeof ciEvidence === 'object' && !Array.isArray(ciEvidence)
    ? ciEvidence
    : null;

  const reviewResult = reviewBindingFor(task, review);
  const ciResult = ciBindingFor(task, ci);

  const reviewRawStatus = review?.status || null;
  const ciRawStatus = ci?.status || null;
  const reviewEffectiveStatus = review
    ? (reviewResult.binding === 'bound' ? (reviewRawStatus || 'UNKNOWN') : 'UNKNOWN')
    : null;
  const ciEffectiveStatus = ci
    ? (ciResult.binding === 'bound' ? (ciRawStatus || 'UNKNOWN') : 'UNKNOWN')
    : null;

  const reviewGrade = reviewGradeFor(review, reviewResult.binding);
  const reviewRecord = reviewRecordFor(review, reviewResult.binding, reviewEffectiveStatus, reviewGrade);
  const ciRecord = ciRecordFor(ci, ciResult.binding, ciEffectiveStatus);

  const problemCodes = [];
  if (task.candidateHead !== null && task.candidateHeadValid !== true) problemCodes.push('candidate-sha-invalid');
  if (task.candidateTree !== null && task.candidateTreeValid !== true) problemCodes.push('candidate-tree-invalid');
  if (review && reviewResult.binding !== 'bound') problemCodes.push(`review-evidence-${reviewResult.binding}`);
  if (review && reviewResult.binding === 'bound' && review.identityTrust === 'caller-declared') {
    problemCodes.push('review-identity-caller-declared');
  }
  if (ci) {
    if (ciResult.binding === 'unbound-external') problemCodes.push('ci-evidence-unbound');
    else if (ciResult.binding !== 'bound') problemCodes.push(`ci-evidence-${ciResult.binding}`);
  }

  return {
    schema: 1,
    task,
    review: {
      present: Boolean(review),
      binding: reviewResult.binding,
      rawStatus: reviewRawStatus,
      status: reviewEffectiveStatus,
      record: reviewRecord,
      grade: reviewGrade,
      identityTrust: review?.identityTrust ?? null,
    },
    ci: {
      present: Boolean(ci),
      binding: ciResult.binding,
      rawStatus: ciRawStatus,
      status: ciEffectiveStatus,
      record: ciRecord,
    },
    problemCodes,
    normalizedVerdict: {
      ciStatus: ciEffectiveStatus || 'UNKNOWN',
      ciRawStatus,
      ciEvidenceBinding: ciResult.binding,
      reviewStatus: reviewEffectiveStatus || 'UNKNOWN',
      reviewRawStatus,
      reviewEvidenceBinding: reviewResult.binding,
      reviewEvidenceGrade: reviewGrade,
    },
  };
}

export { isFullSha };
