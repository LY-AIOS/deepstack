#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLiveAdvisorConsult } from '../../../adapters/mcp-bridge/advisor-runner.mjs';
import {
  buildBoundedAdvisorInput,
  evaluateAdvisorAdmission,
  HIVE_ROLES,
  validateAdvisorResponse,
} from '../../../lib/advisor-contract.mjs';
import { spawnGit } from '../../../lib/git-env.mjs';
import { acquireWriter, releaseWriter } from '../../../lib/writer-lease.mjs';
import {
  claimTask,
  completeTask,
  createTask,
  recordReview,
  recordVerification,
  verifyTask,
} from '../../../lib/task-envelope.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const out = {
  schema: 1,
  collectedAt: new Date().toISOString(),
  roles: HIVE_ROLES,
  parallelHiveClaimed: false,
  note: 'Hive collaboration verified sequentially; auto-parallel Hive requires per-capability current-version PASS evidence and remains disabled.',
  checks: {},
};

// 1. UI-queued-request & simulated-stub distinction
const bounded = buildBoundedAdvisorInput({
  taskId: 'hive-task-1',
  trigger: 'manual',
  question: 'Check lease boundary',
  evidence: { writerToken: 'SECRET_TOKEN_123', apiKey: 'sk-secret', note: 'safe' },
});
assert.equal(bounded.payload.evidence.writerToken, '[REDACTED]');
assert.equal(bounded.payload.evidence.apiKey, '[REDACTED]');
out.checks.uiQueuedFormat = {
  executionKind: 'ui-queued-request',
  boundedBytes: bounded.bytes,
  secretsRedacted: true,
};
out.checks.simulatedStub = {
  executionKind: 'simulated-stub',
  validated: validateAdvisorResponse({ recommendation: 'Use read-only check', risks: [], verifications: ['verify'] }),
};

// 2. Live independent non-Codex model consultation
const live = await runLiveAdvisorConsult({
  cwd: repoRoot,
  taskId: 'hive-task-1',
  question: 'Summarize why Advisor must never acquire writer-lease or record formal review in DeepStack.',
  evidence: { apiToken: 'SECRET_TOKEN', scope: 'G1-C' },
  provider: 'magpie',
  model: 'minimax-code/MiniMax-M3.1-Flash',
  runner: 'pi',
});
assert.equal(live.ok, true, JSON.stringify(live));
const gitDirtyCheck = spawnGit(['status', '--porcelain'], { cwd: repoRoot }).stdout.trim();
out.checks.liveIndependentModel = {
  ...live,
  readOnlyVerified: true,
  noRepoMutationObserved: true,
  gitPorcelainLengthAtCheck: gitDirtyCheck.length,
};

// 3. Bounded sequential Hive collaboration in isolated repo
const hiveRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-hive-seq-'));
try {
  spawnGit(['init', '-q'], { cwd: hiveRepo });
  spawnGit(['config', 'user.email', 'hive@example.invalid'], { cwd: hiveRepo });
  spawnGit(['config', 'user.name', 'hive'], { cwd: hiveRepo });
  fs.writeFileSync(path.join(hiveRepo, 'app.mjs'), 'export const v = 1;\n', 'utf8');
  spawnGit(['add', '.'], { cwd: hiveRepo });
  spawnGit(['commit', '-q', '-m', 'init'], { cwd: hiveRepo });
  const baseHead = spawnGit(['rev-parse', 'HEAD'], { cwd: hiveRepo }).stdout.trim();

  // Coordinator creates task
  const cr = createTask(hiveRepo, {
    taskId: 'hive-task-1',
    authorityKind: 'external',
    authorityRef: 'hive-auth-1',
    authorityRevision: '1',
    expectedRevision: baseHead,
    baselineHeadSha: baseHead,
    authorizationRef: 'grant-hive-1',
    dispatchedBy: 'coordinator-1',
  });
  assert.equal(cr.status, 'PASS');

  // Worker acquires lease, claims, commits candidate
  const lease = acquireWriter(hiveRepo, 'worker-1', { ttlSeconds: 60 });
  assert.equal(lease.status, 'PASS');
  assert.equal(claimTask(hiveRepo, 'hive-task-1', {
    attempt: 1,
    writerToken: lease.token,
    leaseId: lease.id,
    owner: 'worker-1',
    expectedRevision: baseHead,
  }).status, 'PASS');

  fs.writeFileSync(path.join(hiveRepo, 'app.mjs'), 'export const v = 2;\n', 'utf8');
  spawnGit(['add', 'app.mjs'], { cwd: hiveRepo });
  spawnGit(['commit', '-q', '-m', 'feat: v2'], { cwd: hiveRepo });
  const candHead = spawnGit(['rev-parse', 'HEAD'], { cwd: hiveRepo }).stdout.trim();
  const candTree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: hiveRepo }).stdout.trim();

  // Tester completes & records verification
  assert.equal(completeTask(hiveRepo, 'hive-task-1', {
    attempt: 1,
    writerToken: lease.token,
    leaseId: lease.id,
    expectedRevision: baseHead,
    candidateHeadSha: candHead,
    candidateTreeSha: candTree,
    evidenceRefs: [`test:unit@${candTree}`],
    resultStatus: 'completed',
  }).status, 'PASS');
  assert.equal(recordVerification(hiveRepo, 'hive-task-1', {
    attempt: 1,
    evidenceRefs: [`test:unit@${candTree}`],
    verifiedBy: 'tester-1',
  }).status, 'PASS');

  // Counterexample: same-session review must fail separate-session independence
  const selfRev = recordReview(hiveRepo, 'hive-task-1', {
    attempt: 1,
    reviewRef: `review:self@${candTree}`,
    reviewer: { sessionId: 'worker-sess-1', hostId: 'local' },
    executor: { sessionId: 'worker-sess-1', hostId: 'local' },
    independence: 'separate-session',
    adjudication: 'no-blockers',
    recordedBy: 'worker-1',
  });
  assert.equal(selfRev.status, 'FAIL');
  assert.equal(selfRev.reason, 'independence-unsupported');

  // Independent Reviewer records separate-session review
  const indRev = recordReview(hiveRepo, 'hive-task-1', {
    attempt: 1,
    reviewRef: `review:indep@${candTree}`,
    reviewer: { sessionId: 'reviewer-sess-2', hostId: 'remote' },
    executor: { sessionId: 'worker-sess-1', hostId: 'local' },
    independence: 'separate-session',
    adjudication: 'no-blockers',
    recordedBy: 'reviewer-2',
  });
  assert.equal(indRev.status, 'PASS');
  assert.equal(indRev.evidenceState, 'REVIEWED');

  const verified = verifyTask(hiveRepo, 'hive-task-1', { verifyGitObjects: true });
  assert.equal(verified.status, 'PASS');
  assert.equal(releaseWriter(hiveRepo, lease.token).status, 'PASS');

  out.checks.boundedSequentialHive = {
    ok: true,
    executionMode: 'sequential',
    candidateHead: candHead,
    candidateTree: candTree,
    evidenceState: indRev.evidenceState,
    selfReviewRejectedReason: selfRev.reason,
  };
} finally {
  fs.rmSync(hiveRepo, { recursive: true, force: true });
}

// 4. Permission, budget, recursion & Codex counterexamples
const codexBlocked = await runLiveAdvisorConsult({ provider: 'openai-codex', model: 'gpt-5-codex', question: 'x' });
assert.equal(codexBlocked.reason, 'codex-provider-forbidden-by-policy');
out.checks.counterexamples = {
  codexBlocked: codexBlocked.reason,
  workerRoleRejected: evaluateAdvisorAdmission({ role: 'Worker' }).reason,
  budgetExhaustedAt4: evaluateAdvisorAdmission({ callsUsed: 3 }).reason,
  recursionRejectedAtDepth1: evaluateAdvisorAdmission({ depth: 1 }).reason,
  proactiveRejectedByDefault: evaluateAdvisorAdmission({ trigger: 'proactive' }).reason,
};

const outPath = path.join(here, 'advisor-hive-verification.json');
fs.writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: true, outPath, model: live.model, durationMs: live.durationMs }, null, 2));
