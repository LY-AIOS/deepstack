/** Pure evidence adjudication, deliberately never returns owner ACCEPTED. */
const FULL_SHA = /^[0-9a-f]{40}$/;
const CHECK_KEY = ({ component, category }) => `${component}:${category}`;

function normalizeWorkflowKey(entry) {
  if (typeof entry === 'string') {
    const v = entry.trim();
    return v ? { key: v, label: v, requiredJobs: [] } : null;
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const label = (typeof entry.name === 'string' && entry.name.trim()) ||
      (typeof entry.path === 'string' && entry.path.trim()) ||
      (Number.isSafeInteger(entry.workflowId) ? String(entry.workflowId) : '');
    if (!label) return null;
    const requiredJobs = Array.isArray(entry.requiredJobs)
      ? entry.requiredJobs.filter((j) => typeof j === 'string' && j.trim()).map((j) => j.trim())
      : [];
    return { key: label, label, requiredJobs };
  }
  return null;
}

function validPolicyShape(policy) {
  if (!policy || !Array.isArray(policy.requiredWorkflows) || !policy.requiredWorkflows.length) return false;
  if (policy.requiredWorkflows.some((v) => !normalizeWorkflowKey(v))) return false;
  if (!Array.isArray(policy.requiredLocalChecks)) return false;
  if (policy.requiredLocalChecks.some((v) => !v || typeof v.component !== 'string' || typeof v.category !== 'string')) {
    return false;
  }
  return true;
}

// Acceptance-defining artifacts: gates, evidence plumbing, tests, agent instructions and workflow config.
// Changing any of them can weaken verification, so review readiness requires an explicit human
// --allow-policy-change; a normal bug-fix diff outside this set is unaffected.
const ACCEPTANCE_PREFIXES = ['scripts/', 'lib/', 'tests/', 'evals/', 'fixtures/', 'skills/', 'templates/', '.github/workflows/'];
const ACCEPTANCE_FILES = new Set([
  'deepstack.config.json',
  'package.json',
  'plugin.json',
  'AGENTS.md',
  '.npmrc',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.zcode-plugin/plugin.json',
]);

export function detectAcceptanceFileChanges(changedFiles) {
  if (!Array.isArray(changedFiles)) return [];
  return changedFiles.filter((file) => {
    const clean = String(file || '').replaceAll('\\', '/').replace(/^\.\//, '');
    return (
      ACCEPTANCE_FILES.has(clean) ||
      /(^|\/)(package\.json|\.npmrc|\.gitattributes|\.gitmodules)$/.test(clean) ||
      /(^|\/)deepstack-quality-gate(\.[^/]+)?\.json$/.test(clean) ||
      ACCEPTANCE_PREFIXES.some((prefix) => clean.startsWith(prefix))
    );
  });
}

export function detectPolicyWeakening(baselinePolicy, candidatePolicy) {
  const details = [];
  if (!validPolicyShape(baselinePolicy)) {
    return { weakened: false, details };
  }
  if (!validPolicyShape(candidatePolicy)) {
    return { weakened: true, details: ['candidate-verification-policy-invalid-or-removed'] };
  }

  const candWorkflows = new Map(
    candidatePolicy.requiredWorkflows.map((w) => {
      const norm = normalizeWorkflowKey(w);
      return [norm.key, norm];
    }),
  );
  for (const baseRaw of baselinePolicy.requiredWorkflows) {
    const base = normalizeWorkflowKey(baseRaw);
    const cand = candWorkflows.get(base.key);
    if (!cand) {
      details.push(`dropped-required-workflow:${base.label}`);
      continue;
    }
    for (const job of base.requiredJobs) {
      if (!cand.requiredJobs.includes(job)) {
        details.push(`dropped-required-job:${base.label}:${job}`);
      }
    }
  }

  const candChecks = new Set(candidatePolicy.requiredLocalChecks.map(CHECK_KEY));
  for (const baseCheck of baselinePolicy.requiredLocalChecks) {
    const key = CHECK_KEY(baseCheck);
    if (!candChecks.has(key)) {
      details.push(`dropped-required-local-check:${key}`);
    }
  }

  return { weakened: details.length > 0, details };
}

export function mergePolicies(baselinePolicy, candidatePolicy) {
  if (!validPolicyShape(baselinePolicy)) return candidatePolicy;
  if (!validPolicyShape(candidatePolicy)) return baselinePolicy;

  const workflowsByKey = new Map();
  for (const entry of [...baselinePolicy.requiredWorkflows, ...candidatePolicy.requiredWorkflows]) {
    const norm = normalizeWorkflowKey(entry);
    if (!norm) continue;
    const prev = workflowsByKey.get(norm.key);
    if (!prev) {
      workflowsByKey.set(norm.key, { entry, requiredJobs: [...norm.requiredJobs] });
    } else {
      const unionJobs = [...new Set([...prev.requiredJobs, ...norm.requiredJobs])];
      prev.requiredJobs = unionJobs;
      if (typeof prev.entry === 'string' && unionJobs.length > 0) {
        // Keep the original identity kind: a path string must stay path-based, otherwise the merged
        // rule silently stops matching real workflow paths.
        const isPath = prev.entry.endsWith('.yml') || prev.entry.endsWith('.yaml') || prev.entry.startsWith('.github/workflows/');
        prev.entry = isPath ? { path: prev.entry, requiredJobs: unionJobs } : { name: prev.entry, requiredJobs: unionJobs };
      } else if (typeof prev.entry === 'object') {
        prev.entry = { ...prev.entry, requiredJobs: unionJobs };
      }
    }
  }

  const checksByKey = new Map();
  for (const chk of [...baselinePolicy.requiredLocalChecks, ...candidatePolicy.requiredLocalChecks]) {
    checksByKey.set(CHECK_KEY(chk), chk);
  }

  return {
    requiredWorkflows: [...workflowsByKey.values()].map((v) => v.entry),
    requiredLocalChecks: [...checksByKey.values()],
  };
}

export function judgeReviewEvidence({
  commitSha,
  parentSha,
  parentShas,
  treeSha,
  policy,
  baselinePolicy = null,
  changedFiles = null,
  allowPolicyChange = false,
  ci,
  checks = [],
}) {
  const reasons = [];
  const parents = Array.isArray(parentShas)
    ? parentShas
    : (parentSha !== undefined && parentSha !== null && parentSha !== '' ? [parentSha] : []);
  if (!FULL_SHA.test(commitSha || '') || !FULL_SHA.test(treeSha || '') ||
      (parentShas === undefined && !parentSha) ||
      !parents.every(p => FULL_SHA.test(p || ''))) {
    return { status: 'BLOCKED', ownerVerdict: 'WAIT_HUMAN', reasons: ['commit-parent-tree-unverified'] };
  }
  const isMergeCommit = parents.length > 1;
  const isRootCommit = parents.length === 0;
  if (!validPolicyShape(policy)) {
    return { status: 'INCOMPLETE', ownerVerdict: 'WAIT_HUMAN', reasons: ['verification-policy-incomplete'] };
  }

  const baselineChecked = validPolicyShape(baselinePolicy);
  const weakening = baselineChecked ? detectPolicyWeakening(baselinePolicy, policy) : { weakened: false, details: [] };
  const modifiedAcceptanceFiles = detectAcceptanceFileChanges(changedFiles);
  const effectivePolicy = baselineChecked ? mergePolicies(baselinePolicy, policy) : policy;

  let blocked = ci?.status === 'FAIL';
  if (weakening.weakened && !allowPolicyChange) {
    reasons.push('verification-policy-weakened');
    blocked = true;
  }
  if (modifiedAcceptanceFiles.length > 0 && !allowPolicyChange) {
    reasons.push('acceptance-criteria-modified');
    blocked = true;
  }

  const requiredWorkflowKeys = effectivePolicy.requiredWorkflows.map((w) => normalizeWorkflowKey(w).key);
  if (!ci || ci.sha !== commitSha || ci.status !== 'PASS' ||
      !requiredWorkflowKeys.every(name => ci.workflows?.[name] === 'PASS')) {
    reasons.push('exact-sha-ci-not-passing');
  }

  const reportsSupplied = Array.isArray(checks) && checks.length > 0;
  const items = [];
  if (effectivePolicy.requiredLocalChecks.length > 0) {
    if (isMergeCommit) {
      for (const required of effectivePolicy.requiredLocalChecks) {
        items.push({ component: required.component, category: required.category, status: 'MISSING_OR_MISMATCHED' });
      }
      reasons.push('merge-commit-not-supported-for-staged-binding');
    } else if (isRootCommit) {
      for (const required of effectivePolicy.requiredLocalChecks) {
        items.push({ component: required.component, category: required.category, status: 'MISSING_OR_MISMATCHED' });
      }
      reasons.push('root-commit-not-supported-for-staged-binding');
    } else {
      for (const required of effectivePolicy.requiredLocalChecks) {
        const bound = checks.find(row => row?.source === 'index-matched-worktree' &&
          row.status === 'PASS' && row.checkStatus === 'PASS' &&
          row.headSha === parents[0] && row.indexTreeSha === treeSha &&
          CHECK_KEY(row.check || {}) === CHECK_KEY(required));
        items.push({ component: required.component, category: required.category,
          status: bound ? 'PASS' : 'MISSING_OR_MISMATCHED' });
        if (!bound) reasons.push(`local-check-unverified:${CHECK_KEY(required)}`);
      }
    }
  }

  return {
    status: blocked ? 'BLOCKED' : reasons.length ? 'INCOMPLETE' : 'READY_FOR_HUMAN_REVIEW',
    ownerVerdict: 'WAIT_HUMAN',
    // Local check reports are unsigned caller input: readiness is for human review only, and a human
    // must re-run the checks before acceptance. This is a same-user trust boundary, not a verifiable attestation.
    checksTrust: reportsSupplied ? 'self-reported-unsigned' : 'not-collected',
    commitSha,
    parentSha: parents[0] || null,
    parentShas: parents,
    isMergeCommit,
    treeSha,
    ciStatus: ci?.status || 'UNKNOWN',
    localChecks: items,
    policyAudit: {
      baselineChecked,
      weakened: weakening.weakened,
      weakeningDetails: weakening.details,
      modifiedAcceptanceFiles,
      allowPolicyChange: Boolean(allowPolicyChange),
    },
    trustBoundaries: {
      localChecks: 'caller-self-reported-unsigned',
      ciEvidence: 'independent-remote-github-actions',
      humanAdjudication: 'WAIT_HUMAN',
    },
    reasons,
    evidenceLimitations: [
      'Local reports are caller-provided and are not signed attestations',
      'CI must be independently fetched for the exact commit',
      'Review readiness is not owner acceptance, production authorization, or deploy readiness',
    ],
  };
}
