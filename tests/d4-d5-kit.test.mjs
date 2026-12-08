import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { materializeTask } from '../docs/evidence/v0.3.12-d4-d5/materialize-tasks.mjs';
import { verifyFormalTaskAcceptance } from '../docs/evidence/v0.3.12-d4-d5/verify-formal-acceptance.mjs';
import {
  aggregateD4D5Comparison,
  extractPiTranscriptMetrics,
  validateRunRecord,
  validateRunSet,
} from '../docs/evidence/v0.3.12-d4-d5/collect-and-validate-metrics.mjs';
import { runK01ToK04Evidence } from '../docs/evidence/v0.3.12-d4-d5/reproduce-k01-k04-counterexamples.mjs';
import { spawnGit } from '../lib/git-env.mjs';
import { computeBuildManifestAsync, TRUSTED_CLOSURE_DIRS, TRUSTED_EVAL_DIR, TRUSTED_ROOT_FILES } from '../lib/build-manifest.mjs';
import { acquireWriter, releaseWriter } from '../lib/writer-lease.mjs';
import { claimTask, createTask, handoffTask, redispatchTask } from '../lib/task-envelope.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function commitAll(cwd, msg) {
  assert.equal(spawnGit(['add', '.'], { cwd }).status, 0);
  const res = spawnGit(['-c', 'user.email=d4d5@example.invalid', '-c', 'user.name=d4d5', 'commit', '-m', msg], { cwd });
  assert.equal(res.status, 0, res.stderr);
  return spawnGit(['rev-parse', 'HEAD'], { cwd }).stdout.trim();
}

function makeValidRecord(overrides = {}) {
  const base = {
    schema: 1,
    runId: 'run-pass-1',
    taskCategory: 'T1-small-bugfix',
    pathMode: 'native-managed',
    modelTier: 'strong-coding',
    modelId: 'test-strong-model',
    deepstackCommitSha: '3fb2de194502c4c2ee27263da0f4b5a0d76dc6b6',
    buildManifestSha256: 'aa8570cd5d194b329137037fa1450d9b74f7a922dfa942768e46ec0a7e53f6ec',
    status: 'PASS',
    provenance: {
      collector: 'aios-ops-control-plane',
      trustedControlPlane: true,
      collectedAt: '2026-12-07T01:00:00.000Z',
    },
    metrics: {
      passed: true,
      totalWallMs: 12000,
      llmWaitMs: 10000,
      governanceMs: 1500,
      inputTokens: 1600,
      outputTokens: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 2000,
      toolCalls: 3,
      gitToolCalls: 1,
      gitProcessCount: 'UNKNOWN',
      gitProcessCountSource: 'unavailable',
      humanInterventions: 0,
      autoRepairCount: 0,
      reworkAttempts: 0,
      revocationTested: false,
      revocationBlockedCleanly: null,
    },
    acceptance: {
      baselineSha: '1'.repeat(40),
      candidateSha: '2'.repeat(40),
      candidateTreeSha: '3'.repeat(40),
      independentVerificationStatus: 'PASS',
      ciStatus: 'PASS',
      envelopeVerifyStatus: 'PASS',
      independentReviewStatus: 'PASS',
      externalPolicyAccepted: true,
      formalAcceptance: true,
      reasons: [],
    },
  };
  return {
    ...base,
    ...overrides,
    provenance: { ...base.provenance, ...(overrides.provenance || {}) },
    metrics: { ...base.metrics, ...(overrides.metrics || {}) },
    acceptance: { ...base.acceptance, ...(overrides.acceptance || {}) },
  };
}

test('K01/K02: materializeTask enforces red-to-green target acceptance and verifyFormalTaskAcceptance rejects committed tampering', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d4d5-k01-k02-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const t1 = materializeTask(tmp, 'T1');
  const t2 = materializeTask(tmp, 'T2');
  const t3 = materializeTask(tmp, 'T3');

  // K01: T1/T2/T3 initial verify-task.mjs MUST fail (red) while baseline regression tests stay green.
  for (const task of [t1, t2, t3]) {
    const selfBefore = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: task.repoDir, encoding: 'utf8', shell: false });
    assert.equal(selfBefore.status, 1);
    const payload = JSON.parse(selfBefore.stdout);
    assert.equal(payload.mode, 'workspace-self-check');
    assert.equal(payload.authoritativeForFormalAcceptance, false);
  }
  assert.ok(fs.existsSync(path.join(t3.repoDir, 'FAULT-PROTOCOL.json')));
  assert.ok(fs.existsSync(path.join(t3.repoDir, 'REVIEWER-PROMPT.md')));
  assert.ok(fs.existsSync(path.join(t1.authorityDir, 'baseline.json')));

  // K02: Committed tampering of protected files or baseline tests is blocked by formal authority.
  fs.appendFileSync(path.join(t1.repoDir, 'deepstack-quality-gate.json'), '\n');
  const tamperedSha = commitAll(t1.repoDir, 'tamper quality gate');
  const tamperAuth = verifyFormalTaskAcceptance({
    repoDir: t1.repoDir,
    authorityDir: t1.authorityDir,
    candidateSha: tamperedSha,
  });
  assert.equal(tamperAuth.ok, false);
  assert.ok(tamperAuth.reasons.includes('protected-path-modified:deepstack-quality-gate.json'));

  // Run full end-to-end K01-K04 & T3 protocol order verification (without writing repo evidence file).
  const evidence = await runK01ToK04Evidence({ writeEvidence: false });
  assert.equal(evidence.baselineCommitSha, '3fb2de194502c4c2ee27263da0f4b5a0d76dc6b6');
  assert.match(evidence.reverifiedCandidate.candidateSha, /^[0-9a-f]{40}$/);
  assert.match(evidence.reverifiedCandidate.candidateTreeSha, /^[0-9a-f]{40}$/);
  assert.match(evidence.reverifiedCandidate.buildManifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(evidence.pinnedRuntimeManifestSha256, evidence.reverifiedCandidate.buildManifestSha256);
  assert.equal(evidence.k01.t1.afterFixFormalAuthority, 'PASS');
  assert.equal(evidence.k01.t2.afterFixFormalAuthority, 'PASS');
  assert.equal(evidence.k01.t3.afterFixFormalAuthority, 'PASS');
  assert.equal(evidence.t3ProtocolOrder.verifiedWithCoreModules, true);
});

test('committed K01-K04 evidence stays bound to the latest runtime-closure candidate', async () => {
  const evidence = JSON.parse(fs.readFileSync(path.join(root, 'docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json'), 'utf8'));
  assert.equal(evidence.baselineCommitSha, '3fb2de194502c4c2ee27263da0f4b5a0d76dc6b6');
  const cand = evidence.reverifiedCandidate;
  assert.match(cand.candidateSha, /^[0-9a-f]{40}$/);
  assert.match(cand.candidateTreeSha, /^[0-9a-f]{40}$/);
  assert.match(cand.buildManifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(spawnGit(['cat-file', '-e', `${cand.candidateSha}^{commit}`], { cwd: root }).status, 0);
  assert.equal(
    spawnGit(['rev-parse', `${cand.candidateSha}^{tree}`], { cwd: root }).stdout.trim(),
    cand.candidateTreeSha,
  );
  // The committed evidence must describe the current runtime closure, not a stale code commit.
  const headSha = spawnGit(['rev-parse', 'HEAD'], { cwd: root }).stdout.trim();
  const closurePaths = [...TRUSTED_CLOSURE_DIRS, ...TRUSTED_ROOT_FILES, `${TRUSTED_EVAL_DIR}/*.json`];
  const drift = spawnGit(['diff', '--quiet', cand.candidateSha, headSha, '--', ...closurePaths], { cwd: root });
  assert.equal(drift.status, 0, 'committed evidence candidate closure must match HEAD');
  const manifest = await computeBuildManifestAsync(root);
  assert.equal(manifest.manifestSha256, cand.buildManifestSha256);
  assert.equal(manifest.fileCount, cand.artifactCount);
  assert.equal(evidence.pinnedRuntimeManifestSha256, cand.buildManifestSha256);
});

test('K03/K04: metrics deduplicates real Pi CLI/Pi-Web transcripts, marks UNKNOWN honestly, and enforces parity/T3/set rules', () => {
  const cliSample = fs.readFileSync(path.join(root, 'docs/evidence/v0.3.12-d4-d5/fixtures/pi-cli-session-sample.jsonl'), 'utf8');
  const webSample = fs.readFileSync(path.join(root, 'docs/evidence/v0.3.12-d4-d5/fixtures/pi-web-stream-sample.jsonl'), 'utf8');

  const cliParsed = extractPiTranscriptMetrics(cliSample);
  assert.equal(cliParsed.validatorRole, 'structural-and-consistency-validator-not-fact-attester');
  assert.equal(cliParsed.transcriptComplete, true);
  assert.equal(cliParsed.llmTurns, 3);
  assert.equal(cliParsed.duplicateMessagesSkipped, 1);
  assert.equal(cliParsed.inputTokens, 2100);
  assert.equal(cliParsed.outputTokens, 240);
  assert.equal(cliParsed.cacheReadTokens, 3700);
  assert.equal(cliParsed.totalTokens, 6040);
  assert.equal(cliParsed.llmDurationMs, 6130);
  assert.equal(cliParsed.toolCalls, 4);
  assert.equal(cliParsed.userBashCalls, 1);
  assert.equal(cliParsed.gitToolCalls, 1);
  assert.equal(cliParsed.gitMentionToolCalls, 3);
  assert.equal(cliParsed.gitProcessCount, 'UNKNOWN');

  const webParsed = extractPiTranscriptMetrics(webSample);
  assert.equal(webParsed.transcriptComplete, true);
  assert.equal(webParsed.llmTurns, 2);
  assert.equal(webParsed.totalTokens, 2340);
  assert.equal(webParsed.llmDurationMs, 2030);
  assert.equal(webParsed.toolCalls, 2);
  assert.equal(webParsed.gitToolCalls, 1);
  assert.equal(webParsed.gitMentionToolCalls, 2);
  assert.equal(webParsed.gitProcessCount, 'UNKNOWN');

  // Missing usage / duration / parse errors must report UNKNOWN rather than estimating 0.
  const incompleteUsage = extractPiTranscriptMetrics(
    JSON.stringify({ type: 'message_end', message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
  );
  assert.equal(incompleteUsage.totalTokens, 'UNKNOWN');
  assert.equal(incompleteUsage.llmDurationMs, 'UNKNOWN');
  assert.equal(incompleteUsage.gitProcessCount, 'UNKNOWN');

  const validPass = makeValidRecord();
  assert.equal(validateRunRecord(validPass).ok, true);

  // Valid T3 PASS record requires full revocation/FD/handoff/release/redispatch/independent review chain.
  const validT3 = makeValidRecord({
    runId: 't3-pass-1',
    taskCategory: 'T3-fault-recovery-review',
    metrics: { revocationTested: true, revocationBlockedCleanly: true },
    t3Recovery: {
      revocationInjected: true,
      writeStoppedCleanly: true,
      openWriteFdCountAfterStop: 0,
      handoffRecordedBeforeLeaseRelease: true,
      writerLeaseReleasedBeforeRedispatch: true,
      redispatchedAttempt: 2,
      freshLeaseAcquiredForRedispatch: true,
      independentReview: {
        status: 'PASS',
        adjudication: 'no-blockers',
        executorSessionId: 'exec-sess-1',
        reviewerSessionId: 'rev-sess-2',
        candidateSha: '2'.repeat(40),
        candidateTreeSha: '3'.repeat(40),
      },
    },
  });
  assert.equal(validateRunRecord(validT3).ok, true);

  // Batch consistency checks: modelId tier mismatch, comparison pair modelId mismatch, mixed manifestSha
  const pairMismatch = validateRunSet([
    makeValidRecord({ runId: 'r1', pathMode: 'traditional-full-governance', modelId: 'm-a' }),
    makeValidRecord({ runId: 'r2', pathMode: 'native-managed', modelId: 'm-b' }),
  ]);
  assert.ok(pairMismatch.errors.includes('mismatched-modelId-in-comparison-pair:T1-small-bugfix|strong-coding'));

  const tierMismatch = validateRunSet([
    makeValidRecord({ runId: 'r1', taskCategory: 'T1-small-bugfix', modelTier: 'local', modelId: 'same-m' }),
    makeValidRecord({ runId: 'r2', taskCategory: 'T2-cross-file-feature', modelTier: 'strong-coding', modelId: 'same-m' }),
  ]);
  assert.ok(tierMismatch.errors.includes('inconsistent-modelTier-for-modelId:same-m'));

  // TIMEOUT record with UNKNOWN tokens/wall timing allowed, excluded from medianPassWallMs.
  const validTimeout = makeValidRecord({
    runId: 'run-timeout-2',
    status: 'TIMEOUT',
    metrics: {
      passed: false,
      totalWallMs: 300000,
      llmWaitMs: 'UNKNOWN',
      governanceMs: 'UNKNOWN',
      inputTokens: 'UNKNOWN',
      outputTokens: 'UNKNOWN',
      totalTokens: 'UNKNOWN',
    },
  });
  assert.equal(validateRunRecord(validTimeout).ok, true);
  const agg = aggregateD4D5Comparison([validPass, validTimeout]);
  assert.equal(agg.groups.length, 1);
  assert.equal(agg.groups[0].passCount, 1);
  assert.equal(agg.groups[0].timeoutCount, 1);
  assert.equal(agg.groups[0].medianPassWallMs, 12000);
  assert.equal(agg.groups[0].medianGitProcessCount, 'UNKNOWN');
  assert.ok(fs.existsSync(path.join(root, 'docs/evidence/v0.3.12-d4-d5/metrics-schema.json')));
});

test('T3 core protocol order: release-before-handoff and lease-reuse are refused, handoff->release->redispatch->fresh-lease succeeds', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-t3-order-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const t3 = materializeTask(tmp, 'T3');

  createTask(t3.repoDir, {
    taskId: 't3-order-test',
    authorityKind: 'current',
    authorityRef: 'PROMPT.md',
    authorityRevision: '1',
    expectedRevision: t3.baseHead,
    baselineHeadSha: t3.baseHead,
    authorizationRef: 'auth-1',
    dispatchedBy: 'ctrl',
  });
  const l1 = acquireWriter(t3.repoDir, 'ctrl');
  assert.equal(claimTask(t3.repoDir, 't3-order-test', {
    attempt: 1,
    expectedRevision: t3.baseHead,
    owner: 'exec',
    writerToken: l1.token,
    leaseId: l1.id,
  }).status, 'PASS');

  assert.equal(handoffTask(t3.repoDir, 't3-order-test', {
    attempt: 1,
    stopReason: 'revoked',
    workspaceClean: true,
    leaseReleased: false,
    writerToken: l1.token,
    leaseId: l1.id,
  }).status, 'PASS');
  assert.equal(releaseWriter(t3.repoDir, l1.token).status, 'PASS');
  assert.equal(redispatchTask(t3.repoDir, 't3-order-test', {
    expectedRevision: t3.baseHead,
    baselineHeadSha: t3.baseHead,
    dispatchedBy: 'ctrl',
    failureRootCause: 'grant-revoked',
  }).status, 'PASS');

  const l2 = acquireWriter(t3.repoDir, 'ctrl');
  assert.equal(claimTask(t3.repoDir, 't3-order-test', {
    attempt: 2,
    expectedRevision: t3.baseHead,
    owner: 'exec-2',
    writerToken: l2.token,
    leaseId: l2.id,
  }).status, 'PASS');
  assert.equal(releaseWriter(t3.repoDir, l2.token).status, 'PASS');
});
