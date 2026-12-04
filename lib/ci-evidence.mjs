/** Exact-SHA workflow and job evidence, never a heuristic stage-completion score. */

const FAILED_JOB_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
  'action_required',
  'stale',
]);

function parseTimeMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeRequiredEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const isPath = trimmed.endsWith('.yml') || trimmed.endsWith('.yaml') || trimmed.startsWith('.github/workflows/');
    return {
      key: isPath ? `path:${trimmed}` : `name:${trimmed}`,
      label: trimmed,
      name: isPath ? null : trimmed,
      path: isPath ? trimmed : null,
      workflowId: null,
      requiredJobs: [],
    };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null;
  const wfPath = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  const workflowId = Number.isSafeInteger(entry.workflowId) ? entry.workflowId : null;
  if (!name && !wfPath && workflowId === null) return null;
  if (
    entry.requiredJobs !== undefined &&
    (!Array.isArray(entry.requiredJobs) || entry.requiredJobs.some((j) => typeof j !== 'string' || !j.trim()))
  ) {
    return null;
  }
  const requiredJobs = entry.requiredJobs ? [...new Set(entry.requiredJobs.map((j) => j.trim()))] : [];
  const label = name || wfPath || String(workflowId);
  const key = workflowId !== null ? `id:${workflowId}` : wfPath ? `path:${wfPath}` : `name:${name}`;
  return { key, label, name, path: wfPath, workflowId, requiredJobs };
}

function matchesWorkflow(run, req) {
  if (req.workflowId !== null) {
    return run.workflowDatabaseId === req.workflowId;
  }
  if (req.path) {
    if (run.workflowPath !== req.path) return false;
    return !req.name || !run.workflowName || run.workflowName === req.name;
  }
  return run.workflowName === req.name;
}

function compareRunsDesc(a, b) {
  const createdA = parseTimeMs(a.createdAt);
  const createdB = parseTimeMs(b.createdAt);
  if (createdA !== null && createdB !== null && createdB !== createdA) return createdB - createdA;

  const updatedA = parseTimeMs(a.updatedAt);
  const updatedB = parseTimeMs(b.updatedAt);
  if (updatedA !== null && updatedB !== null && updatedB !== updatedA) return updatedB - updatedA;

  const attemptA = Number.isFinite(a.attempt) ? a.attempt : 1;
  const attemptB = Number.isFinite(b.attempt) ? b.attempt : 1;
  if (attemptB !== attemptA) return attemptB - attemptA;

  const idA = Number.isFinite(a.databaseId) ? a.databaseId : 0;
  const idB = Number.isFinite(b.databaseId) ? b.databaseId : 0;
  return idB - idA;
}

function evaluateJobs(label, latest, requiredJobs, warnings) {
  // Job data is the only proof that work ran: a successful run whose jobs could not be read is unverified,
  // never a pass (otherwise a failed `gh run view` silently upgrades evidence).
  if (!Array.isArray(latest.jobs)) {
    return { status: 'UNKNOWN', reason: `${label}:jobs-unverified` };
  }

  if (latest.jobs.length === 0) {
    return { status: 'FAIL', reason: `${label}:no-jobs-executed` };
  }

  const incomplete = latest.jobs.find((job) => job?.status !== 'completed');
  if (incomplete) {
    return { status: 'UNKNOWN', reason: `${label}:job-incomplete` };
  }

  const failed = latest.jobs.find((job) => FAILED_JOB_CONCLUSIONS.has(job?.conclusion));
  if (failed) {
    return { status: 'FAIL', reason: `${label}:job-failed:${failed.name || 'unknown'}` };
  }

  const succeededJobs = latest.jobs.filter((job) => job?.conclusion === 'success');
  if (succeededJobs.length === 0) {
    return { status: 'FAIL', reason: `${label}:all-jobs-skipped` };
  }

  for (const job of latest.jobs) {
    if (job?.conclusion === 'skipped') {
      warnings.push(`${label}:skipped-job(${job.name || 'unknown'})`);
    }
  }

  for (const reqJob of requiredJobs) {
    const matched = latest.jobs.find((job) => job?.name === reqJob);
    if (!matched) {
      return { status: 'FAIL', reason: `${label}:missing-required-job:${reqJob}` };
    }
    if (matched.status !== 'completed') {
      return { status: 'UNKNOWN', reason: `${label}:required-job-incomplete:${reqJob}` };
    }
    if (matched.conclusion === 'skipped') {
      return { status: 'FAIL', reason: `${label}:required-job-skipped:${reqJob}` };
    }
    if (matched.conclusion !== 'success') {
      return { status: 'FAIL', reason: `${label}:required-job-failed:${reqJob}` };
    }
  }

  return { status: 'PASS', reason: null };
}

export function judgeCiEvidence(sha, required, runs) {
  if (!/^[a-f0-9]{40}$/.test(sha)) return { status: 'FAIL', reasons: ['invalid-full-sha'], warnings: [] };
  if (!Array.isArray(required) || required.length === 0) {
    return { status: 'UNKNOWN', reasons: ['required-workflows-not-configured'], warnings: [] };
  }
  const normalized = required.map(normalizeRequiredEntry);
  if (normalized.some((item) => item === null)) {
    return { status: 'UNKNOWN', reasons: ['required-workflows-not-configured'], warnings: [] };
  }
  if (!Array.isArray(runs)) return { status: 'UNKNOWN', reasons: ['ci-response-invalid'], warnings: [] };

  const deduped = [];
  const seenKeys = new Set();
  for (const item of normalized) {
    if (!seenKeys.has(item.key)) {
      seenKeys.add(item.key);
      deduped.push(item);
    }
  }

  const byWorkflow = {};
  const workflowDetails = {};
  const reasons = [];
  const warnings = [];

  for (const req of deduped) {
    const label = req.label;
    const found = runs.filter((run) => run && run.headSha === sha && matchesWorkflow(run, req));
    if (!found.length) {
      byWorkflow[label] = 'MISSING';
      workflowDetails[label] = { status: 'MISSING' };
      reasons.push(`${label}:missing`);
      continue;
    }

    if (req.workflowId === null && !req.path) {
      const distinctIds = new Set(
        found.map((r) => r.workflowDatabaseId).filter((v) => v !== undefined && v !== null),
      );
      const distinctPaths = new Set(
        found.map((r) => r.workflowPath).filter((v) => typeof v === 'string' && v.trim()),
      );
      if (distinctIds.size > 1 || distinctPaths.size > 1) {
        byWorkflow[label] = 'FAIL';
        workflowDetails[label] = {
          status: 'FAIL',
          workflowDatabaseIds: [...distinctIds],
          workflowPaths: [...distinctPaths],
        };
        reasons.push(`${label}:ambiguous-workflow-identity`);
        continue;
      }
    }

    const orderedEligible = found.every(
      (run) =>
        parseTimeMs(run.createdAt) !== null ||
        parseTimeMs(run.updatedAt) !== null ||
        Number.isFinite(run.attempt) ||
        Number.isFinite(run.databaseId),
    );

    if (orderedEligible) {
      const ordered = [...found].sort(compareRunsDesc);
      const latest = ordered[0];
      const sameRunPending =
        Number.isFinite(latest.databaseId) &&
        ordered.some((r) => r.databaseId === latest.databaseId && r.status !== 'completed');

      if (latest.status !== 'completed' || sameRunPending) {
        byWorkflow[label] = 'UNKNOWN';
        workflowDetails[label] = {
          status: 'UNKNOWN',
          databaseId: latest.databaseId ?? null,
          attempt: latest.attempt ?? 1,
        };
        reasons.push(`${label}:in-progress`);
      } else if (latest.conclusion === 'success') {
        if (Number.isFinite(latest.attempt) && latest.attempt > 1) {
          warnings.push(`${label}:rerun-attempt(${latest.attempt})`);
        }
        const priorFailures = ordered
          .slice(1)
          .filter((run) => run.status === 'completed' && run.conclusion !== 'success').length;
        if (priorFailures > 0) warnings.push(`${label}:previous-non-success(${priorFailures})`);

        const jobCheck = evaluateJobs(label, latest, req.requiredJobs, warnings);
        byWorkflow[label] = jobCheck.status;
        workflowDetails[label] = {
          status: jobCheck.status,
          databaseId: latest.databaseId ?? null,
          workflowDatabaseId: latest.workflowDatabaseId ?? null,
          workflowPath: latest.workflowPath ?? null,
          attempt: latest.attempt ?? 1,
          jobsCount: Array.isArray(latest.jobs) ? latest.jobs.length : null,
        };
        if (jobCheck.reason) reasons.push(jobCheck.reason);
      } else {
        byWorkflow[label] = 'FAIL';
        workflowDetails[label] = {
          status: 'FAIL',
          conclusion: latest.conclusion ?? null,
          databaseId: latest.databaseId ?? null,
          attempt: latest.attempt ?? 1,
        };
        if (latest.conclusion === 'skipped') reasons.push(`${label}:skipped`);
        else if (latest.conclusion === 'cancelled') reasons.push(`${label}:cancelled`);
        else reasons.push(`${label}:fail`);
      }
    } else {
      // Without ordering metadata the rerun cannot be selected — but job evidence is still
      // mandatory, and the SAME evaluation applies: a missing or failed required job must never
      // pass just because the run list lacked the fields needed to order reruns (the old ad-hoc
      // check skipped requiredJobs entirely and could report PASS).
      const withJobs = found.find((run) => Array.isArray(run.jobs));
      if (!withJobs) {
        byWorkflow[label] = 'UNKNOWN';
        workflowDetails[label] = { status: 'UNKNOWN' };
        reasons.push(`${label}:jobs-unverified`);
        continue;
      }
      // BOTH layers apply here: the runs' own conclusions (a pending or failed run is not
      // completion evidence, whatever its job list says) AND the same job evaluation the ordered
      // path uses, so a missing required job can never pass just because the rerun ordering was
      // unavailable.
      const bad = found.some((run) => run.status === 'completed' && run.conclusion !== 'success');
      const pending = found.some((run) => run.status !== 'completed');
      const jobCheck = evaluateJobs(label, withJobs, req.requiredJobs, warnings);
      byWorkflow[label] = bad ? 'FAIL' : pending ? 'UNKNOWN' : jobCheck.status;
      workflowDetails[label] = { status: byWorkflow[label], attempt: withJobs.attempt ?? 1 };
      if (byWorkflow[label] !== 'PASS') reasons.push(`${label}:${String(byWorkflow[label]).toLowerCase()}`);
      if (jobCheck.reason && byWorkflow[label] === jobCheck.status) reasons.push(jobCheck.reason);
    }
  }

  return {
    status: Object.values(byWorkflow).includes('FAIL') ? 'FAIL' : reasons.length ? 'UNKNOWN' : 'PASS',
    sha,
    workflows: byWorkflow,
    workflowDetails,
    reasons,
    warnings,
  };
}
