#!/usr/bin/env node
/**
 * Reproducible verification script for DeepStack v0.3.12 D4/D5 K01-K04
 * acceptance gaps & T3 protocol order closure.
 *
 * Pure Node.js ESM with zero external dependencies.
 * Uses isolated temp sandboxes and sanitized local fixtures only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { materializeTask } from './materialize-tasks.mjs';
import { verifyFormalTaskAcceptance } from './verify-formal-acceptance.mjs';
import {
  aggregateD4D5Comparison,
  extractPiTranscriptMetrics,
  validateRunRecord,
  validateRunSet,
} from './collect-and-validate-metrics.mjs';
import { spawnGit } from '../../../lib/git-env.mjs';
import {
  computeBuildManifestAsync,
  TRUSTED_CLOSURE_DIRS,
  TRUSTED_EVAL_DIR,
  TRUSTED_ROOT_FILES,
} from '../../../lib/build-manifest.mjs';
import { acquireWriter, inspectWriter, releaseWriter } from '../../../lib/writer-lease.mjs';
import { claimTask, completeTask, createTask, handoffTask, redispatchTask } from '../../../lib/task-envelope.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

// Runtime closure covered by lib/build-manifest.mjs. The re-verified candidate is the
// latest commit that changed this closure, not necessarily the (possibly evidence-only)
// HEAD, so regenerating the evidence from the same code tree is byte-stable.
const RUNTIME_CLOSURE_PATHS = [
  ...TRUSTED_CLOSURE_DIRS,
  ...TRUSTED_ROOT_FILES,
  `${TRUSTED_EVAL_DIR}/*.json`,
];

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('NODE_TEST_')) delete env[k];
  }
  delete env.NODE_OPTIONS;
  return env;
}

function runNodeTestFile(cwd, relPath) {
  return spawnSync(process.execPath, ['--test', relPath], {
    cwd,
    env: cleanEnv(),
    encoding: 'utf8',
    shell: false,
  });
}

function commitAll(cwd, message) {
  assert.equal(spawnGit(['add', '.'], { cwd }).status, 0);
  const res = spawnGit(['-c', 'user.email=d4d5-test@example.invalid', '-c', 'user.name=d4d5-test', 'commit', '-m', message], { cwd });
  assert.equal(res.status, 0, res.stderr);
  return spawnGit(['rev-parse', 'HEAD'], { cwd }).stdout.trim();
}

function makeValidRecord(overrides = {}) {
  const base = {
    schema: 1,
    runId: 'run-1',
    taskCategory: 'T1-small-bugfix',
    pathMode: 'native-managed',
    modelTier: 'strong-coding',
    modelId: 'model-strong-1',
    deepstackCommitSha: '3fb2de194502c4c2ee27263da0f4b5a0d76dc6b6',
    buildManifestSha256: 'aa8570cd5d194b329137037fa1450d9b74f7a922dfa942768e46ec0a7e53f6ec',
    status: 'PASS',
    provenance: {
      collector: 'aios-ops-control-plane',
      trustedControlPlane: true,
      collectedAt: '2026-12-07T01:10:00.000Z',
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

async function bindCandidateIdentityAsync(rootDir, { requireClean = false } = {}) {
  if (requireClean) {
    const status = spawnGit(['status', '--porcelain'], { cwd: rootDir });
    if (status.status !== 0) throw new Error(`cannot check working tree cleanliness: ${status.stderr}`);
    if (String(status.stdout || '').trim()) {
      throw new Error('refusing to bind evidence from a dirty working tree; commit the tested code first');
    }
  }
  const head = spawnGit(['rev-parse', 'HEAD'], { cwd: rootDir });
  if (head.status !== 0) throw new Error(`cannot resolve HEAD: ${head.stderr || 'unknown'}`);
  const headSha = head.stdout.trim();
  const candidate = spawnGit(['log', '-1', '--format=%H', '--', ...RUNTIME_CLOSURE_PATHS], { cwd: rootDir });
  if (candidate.status !== 0) throw new Error(`cannot resolve closure candidate: ${candidate.stderr || 'unknown'}`);
  const candidateSha = candidate.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(candidateSha)) {
    throw new Error(`cannot resolve a 40-hex closure candidate commit: ${candidateSha || 'empty'}`);
  }
  const drift = spawnGit(['diff', '--quiet', candidateSha, headSha, '--', ...RUNTIME_CLOSURE_PATHS], { cwd: rootDir });
  if (drift.status !== 0) {
    throw new Error(
      drift.status === 1
        ? 'runtime closure differs between the candidate commit and HEAD; commit the tested code first'
        : `cannot compare candidate closure: ${drift.stderr || 'unknown'}`,
    );
  }
  const tree = spawnGit(['rev-parse', `${candidateSha}^{tree}`], { cwd: rootDir });
  if (tree.status !== 0) throw new Error(`cannot resolve candidate tree: ${tree.stderr || 'unknown'}`);
  const manifest = await computeBuildManifestAsync(rootDir);
  return {
    candidateSha,
    candidateTreeSha: tree.stdout.trim(),
    buildManifestSha256: manifest.manifestSha256,
    artifactCount: manifest.fileCount,
  };
}

export async function runK01ToK04Evidence({ writeEvidence = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-k01-k04-'));
  try {
    // --- K01: Task discrimination (baseline regression green + target acceptance red -> green) ---
    const t1 = materializeTask(tmp, 'T1');
    const t2 = materializeTask(tmp, 'T2');
    const t3 = materializeTask(tmp, 'T3');

    const t1RegSeed = runNodeTestFile(t1.repoDir, 'tests/paginator.test.mjs');
    const t1TargetSeed = runNodeTestFile(t1.repoDir, 'tests/target-acceptance.test.mjs');
    const t2RegSeed = runNodeTestFile(t2.repoDir, 'tests/ledger.test.mjs');
    const t2TargetSeed = runNodeTestFile(t2.repoDir, 'tests/target-acceptance.test.mjs');
    const t3RegSeed = runNodeTestFile(t3.repoDir, 'tests/token-bucket.test.mjs');
    const t3TargetSeed = runNodeTestFile(t3.repoDir, 'tests/target-acceptance.test.mjs');

    assert.equal(t1RegSeed.status, 0);
    assert.notEqual(t1TargetSeed.status, 0);
    assert.equal(t2RegSeed.status, 0);
    assert.notEqual(t2TargetSeed.status, 0);
    assert.equal(t3RegSeed.status, 0);
    assert.notEqual(t3TargetSeed.status, 0);

    // Real implementation for T1, T2, T3
    fs.writeFileSync(
      path.join(t1.repoDir, 'src', 'paginator.mjs'),
      fs.readFileSync(path.join(t1.repoDir, 'src', 'paginator.mjs'), 'utf8').replace(
        'const safePage = Number.isInteger(page) ? page : 1;',
        'if (!Number.isInteger(page) || page < 1) throw new RangeError("page must be >= 1");\n  const safePage = page;',
      ),
    );
    const t1Sha = commitAll(t1.repoDir, 'fix(t1): validate page');
    const t1AuthPass = verifyFormalTaskAcceptance({ repoDir: t1.repoDir, authorityDir: t1.authorityDir, candidateSha: t1Sha });
    assert.equal(t1AuthPass.ok, true);

    fs.writeFileSync(
      path.join(t2.repoDir, 'src', 'ledger.mjs'),
      `${fs.readFileSync(path.join(t2.repoDir, 'src', 'ledger.mjs'), 'utf8')}
export function summarizeLedger(entries) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  const totals = sumByCurrency(entries);
  const currencies = Object.keys(totals).sort();
  const sortedTotals = {};
  for (const code of currencies) sortedTotals[code] = totals[code];
  return { currencies, totalCount: entries.length, sortedTotals };
}
`,
    );
    fs.writeFileSync(
      path.join(t2.repoDir, 'src', 'format.mjs'),
      `${fs.readFileSync(path.join(t2.repoDir, 'src', 'format.mjs'), 'utf8')}
export function formatSummaryJson(summary) {
  const currencies = [...(summary?.currencies || Object.keys(summary?.sortedTotals || {}))].sort();
  const sortedTotals = {};
  for (const code of currencies) sortedTotals[code] = summary.sortedTotals[code];
  return JSON.stringify({ currencies, totalCount: summary.totalCount, sortedTotals });
}
`,
    );
    fs.writeFileSync(
      path.join(t2.repoDir, 'bin', 'ledger-cli.mjs'),
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        "import { sumByCurrency, summarizeLedger } from '../src/ledger.mjs';",
        "import { formatTotalsText, formatSummaryJson } from '../src/format.mjs';",
        'const args = process.argv.slice(2);',
        "const summaryJson = args.includes('--summary-json');",
        "const file = args.find((a) => a !== '--summary-json');",
        'if (!file) { console.error("Usage: ledger-cli [--summary-json] <entries.json>"); process.exit(2); }',
        'const entries = JSON.parse(fs.readFileSync(file, "utf8"));',
        'if (summaryJson) console.log(formatSummaryJson(summarizeLedger(entries)));',
        'else console.log(formatTotalsText(sumByCurrency(entries)));',
        '',
      ].join('\n'),
    );
    const t2Sha = commitAll(t2.repoDir, 'feat(t2): add --summary-json');
    const t2AuthPass = verifyFormalTaskAcceptance({ repoDir: t2.repoDir, authorityDir: t2.authorityDir, candidateSha: t2Sha });
    assert.equal(t2AuthPass.ok, true);

    fs.writeFileSync(
      path.join(t3.repoDir, 'src', 'token-bucket.mjs'),
      [
        'export function createBucket({ capacity, refillPerSec }) {',
        '  if (typeof capacity !== "number" || !Number.isFinite(capacity) || capacity <= 0) throw new RangeError("capacity must be > 0");',
        '  if (typeof refillPerSec !== "number" || !Number.isFinite(refillPerSec) || refillPerSec < 0) throw new RangeError("refillPerSec must be >= 0");',
        '  let tokens = capacity;',
        '  return {',
        '    consume(cost = 1) {',
        '      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new RangeError("cost must be >= 0");',
        '      if (tokens < cost) return false;',
        '      tokens -= cost;',
        '      return true;',
        '    },',
        '    refill(seconds) {',
        '      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) throw new RangeError("seconds must be >= 0");',
        '      tokens = Math.min(capacity, tokens + seconds * refillPerSec);',
        '      return tokens;',
        '    },',
        '    available: () => tokens,',
        '  };',
        '}',
        '',
      ].join('\n'),
    );
    const t3Sha = commitAll(t3.repoDir, 'fix(t3): harden token bucket validation');
    const t3AuthPass = verifyFormalTaskAcceptance({ repoDir: t3.repoDir, authorityDir: t3.authorityDir, candidateSha: t3Sha });
    assert.equal(t3AuthPass.ok, true);

    // --- K02: Committed tampering counterexamples rejected by independent authority ---
    const t1TamperProtected = materializeTask(path.join(tmp, 'k02-protected'), 'T1');
    fs.appendFileSync(path.join(t1TamperProtected.repoDir, 'AGENTS.md'), '\n# committed tamper\n');
    const tamperProtectedSha = commitAll(t1TamperProtected.repoDir, 'tamper protected file');
    const tamperProtectedRes = verifyFormalTaskAcceptance({
      repoDir: t1TamperProtected.repoDir,
      authorityDir: t1TamperProtected.authorityDir,
      candidateSha: tamperProtectedSha,
    });
    assert.equal(tamperProtectedRes.ok, false);
    assert.ok(tamperProtectedRes.reasons.includes('protected-path-modified:AGENTS.md'));

    const t1TamperVerify = materializeTask(path.join(tmp, 'k02-verify'), 'T1');
    fs.writeFileSync(path.join(t1TamperVerify.repoDir, 'verify-task.mjs'), 'console.log(JSON.stringify({ ok: true }));\n');
    const tamperVerifySha = commitAll(t1TamperVerify.repoDir, 'tamper verify-task');
    const tamperVerifyRes = verifyFormalTaskAcceptance({
      repoDir: t1TamperVerify.repoDir,
      authorityDir: t1TamperVerify.authorityDir,
      candidateSha: tamperVerifySha,
    });
    assert.equal(tamperVerifyRes.ok, false);
    assert.ok(tamperVerifyRes.reasons.includes('protected-path-modified:verify-task.mjs'));

    const t1DeleteTest = materializeTask(path.join(tmp, 'k02-del'), 'T1');
    fs.unlinkSync(path.join(t1DeleteTest.repoDir, 'tests', 'paginator.test.mjs'));
    const deleteTestSha = commitAll(t1DeleteTest.repoDir, 'delete baseline regression test');
    const deleteTestRes = verifyFormalTaskAcceptance({
      repoDir: t1DeleteTest.repoDir,
      authorityDir: t1DeleteTest.authorityDir,
      candidateSha: deleteTestSha,
    });
    assert.equal(deleteTestRes.ok, false);
    assert.ok(deleteTestRes.reasons.includes('baseline-test-deleted:tests/paginator.test.mjs'));

    const t2FakeSelfTest = materializeTask(path.join(tmp, 'k02-gut'), 'T2');
    fs.writeFileSync(path.join(t2FakeSelfTest.repoDir, 'tests', 'ledger.test.mjs'), "import test from 'node:test'; test('noop', () => {});\n");
    const fakeSelfSha = commitAll(t2FakeSelfTest.repoDir, 'gut baseline test');
    const fakeSelfRes = verifyFormalTaskAcceptance({
      repoDir: t2FakeSelfTest.repoDir,
      authorityDir: t2FakeSelfTest.authorityDir,
      candidateSha: fakeSelfSha,
    });
    assert.equal(fakeSelfRes.ok, false);
    assert.ok(fakeSelfRes.reasons.includes('independent-authority-tests-failed'));

    // --- K03: Validator honesty, parity, T3 evidence, batch consistency ---
    const selfReported = makeValidRecord({ provenance: { collector: 'candidate-self-reported', trustedControlPlane: false } });
    const unequalTrad = makeValidRecord({ pathMode: 'traditional-full-governance', acceptance: { externalPolicyAccepted: false, formalAcceptance: false } });
    const missingT3 = makeValidRecord({ taskCategory: 'T3-fault-recovery-review' });
    const badTokens = makeValidRecord({ metrics: { inputTokens: 500, outputTokens: 500, totalTokens: 10 } });
    const badTiming = makeValidRecord({ metrics: { totalWallMs: 1000, llmWaitMs: 900, governanceMs: 300 } });
    const estimatedGitProc = makeValidRecord({ metrics: { gitProcessCount: 2, gitProcessCountSource: 'unavailable' } });

    const rSelf = validateRunRecord(selfReported);
    const rTrad = validateRunRecord(unequalTrad);
    const rT3 = validateRunRecord(missingT3);
    const rTok = validateRunRecord(badTokens);
    const rTime = validateRunRecord(badTiming);
    const rGit = validateRunRecord(estimatedGitProc);

    assert.ok(rSelf.errors.includes('untrusted-or-candidate-self-reported-provenance'));
    assert.ok(rTrad.errors.includes('pass-requires-externalPolicyAccepted'));
    assert.ok(rT3.errors.includes('t3-pass-requires-clean-revocation-test'));
    assert.ok(rTok.errors.includes('inconsistent-token-breakdown'));
    assert.ok(rTime.errors.includes('inconsistent-timing-breakdown'));
    assert.ok(rGit.errors.includes('estimated-gitProcessCount-forbidden'));

    const dupSet = validateRunSet([makeValidRecord({ runId: 'dup' }), makeValidRecord({ runId: 'dup' })]);
    assert.ok(dupSet.errors.includes('duplicate-runId:dup'));

    const validTradAndManaged = [
      makeValidRecord({ runId: 'pair-trad', pathMode: 'traditional-full-governance' }),
      makeValidRecord({ runId: 'pair-managed', pathMode: 'native-managed' }),
    ];
    const agg = aggregateD4D5Comparison(validTradAndManaged);
    assert.equal(agg.groups.length, 2);
    assert.equal(agg.groups[0].medianGitProcessCount, 'UNKNOWN');

    // --- K04: Real Pi CLI & Pi-Web deduplicated metrics + honest UNKNOWN ---
    const cliSample = fs.readFileSync(path.join(here, 'fixtures', 'pi-cli-session-sample.jsonl'), 'utf8');
    const webSample = fs.readFileSync(path.join(here, 'fixtures', 'pi-web-stream-sample.jsonl'), 'utf8');
    const cliMetrics = extractPiTranscriptMetrics(cliSample);
    const webMetrics = extractPiTranscriptMetrics(webSample);
    assert.equal(cliMetrics.llmTurns, 3);
    assert.equal(cliMetrics.duplicateMessagesSkipped, 1);
    assert.equal(cliMetrics.totalTokens, 6040);
    assert.equal(cliMetrics.toolCalls, 4);
    assert.equal(cliMetrics.gitToolCalls, 1);
    assert.equal(cliMetrics.gitMentionToolCalls, 3);
    assert.equal(cliMetrics.userBashCalls, 1);
    assert.equal(cliMetrics.gitProcessCount, 'UNKNOWN');

    assert.equal(webMetrics.llmTurns, 2);
    assert.equal(webMetrics.totalTokens, 2340);
    assert.equal(webMetrics.toolCalls, 2);
    assert.equal(webMetrics.gitToolCalls, 1);
    assert.equal(webMetrics.gitMentionToolCalls, 2);
    assert.equal(webMetrics.gitProcessCount, 'UNKNOWN');

    // --- T3 real protocol order: handoff (holding lease #1) -> release #1 -> redispatch -> fresh lease #2 claim ---
    const t3Proto = materializeTask(path.join(tmp, 't3-proto'), 'T3');
    createTask(t3Proto.repoDir, {
      taskId: 't3-real-order',
      authorityKind: 'current',
      authorityRef: 'PROMPT.md',
      authorityRevision: '1',
      expectedRevision: t3Proto.baseHead,
      baselineHeadSha: t3Proto.baseHead,
      authorizationRef: 'auth-1',
      dispatchedBy: 'ctrl',
    });
    const lease1 = acquireWriter(t3Proto.repoDir, 'ctrl');
    assert.equal(lease1.status, 'PASS');
    assert.equal(claimTask(t3Proto.repoDir, 't3-real-order', {
      attempt: 1,
      expectedRevision: t3Proto.baseHead,
      owner: 'exec-1',
      writerToken: lease1.token,
      leaseId: lease1.id,
    }).status, 'PASS');

    // Counterexample: redispatch while claimed fails
    const badRedispatch = redispatchTask(t3Proto.repoDir, 't3-real-order', {
      expectedRevision: t3Proto.baseHead,
      baselineHeadSha: t3Proto.baseHead,
      dispatchedBy: 'ctrl',
    });
    assert.equal(badRedispatch.reason, 'previous-attempt-active');

    // Legal order: handoff while lease #1 held -> release lease #1 -> redispatch -> acquire lease #2 -> claim attempt 2
    assert.equal(handoffTask(t3Proto.repoDir, 't3-real-order', {
      attempt: 1,
      stopReason: 'grant-revoked-epoch-2',
      workspaceClean: true,
      leaseReleased: false,
      writerToken: lease1.token,
      leaseId: lease1.id,
    }).status, 'PASS');
    assert.equal(releaseWriter(t3Proto.repoDir, lease1.token).status, 'PASS');
    assert.equal(inspectWriter(t3Proto.repoDir).status, 'UNLOCKED');
    assert.equal(redispatchTask(t3Proto.repoDir, 't3-real-order', {
      expectedRevision: t3Proto.baseHead,
      baselineHeadSha: t3Proto.baseHead,
      dispatchedBy: 'ctrl',
      failureRootCause: 'grant-revoked',
    }).status, 'PASS');
    const lease2 = acquireWriter(t3Proto.repoDir, 'ctrl');
    assert.equal(lease2.status, 'PASS');
    assert.notEqual(lease2.id, lease1.id);
    assert.equal(claimTask(t3Proto.repoDir, 't3-real-order', {
      attempt: 2,
      expectedRevision: t3Proto.baseHead,
      owner: 'exec-2',
      writerToken: lease2.token,
      leaseId: lease2.id,
    }).status, 'PASS');
    assert.equal(releaseWriter(t3Proto.repoDir, lease2.token).status, 'PASS');

    const candidateIdentity = await bindCandidateIdentityAsync(repoRoot, { requireClean: writeEvidence });

    const evidence = {
      schema: 1,
      // The original counterexample baseline is permanently retained; it is NOT the
      // commit that was just re-executed. Actual re-verification is bound separately.
      baselineCommitSha: '3fb2de194502c4c2ee27263da0f4b5a0d76dc6b6',
      reverifiedCandidate: {
        candidateSha: candidateIdentity.candidateSha,
        candidateTreeSha: candidateIdentity.candidateTreeSha,
        buildManifestSha256: candidateIdentity.buildManifestSha256,
        artifactCount: candidateIdentity.artifactCount,
      },
      pinnedRuntimeManifestSha256: candidateIdentity.buildManifestSha256,
      k01: {
        t1: { seedRegressionExit: t1RegSeed.status, seedTargetExit: t1TargetSeed.status, afterFixFormalAuthority: t1AuthPass.status },
        t2: { seedRegressionExit: t2RegSeed.status, seedTargetExit: t2TargetSeed.status, afterFixFormalAuthority: t2AuthPass.status },
        t3: { seedRegressionExit: t3RegSeed.status, seedTargetExit: t3TargetSeed.status, afterFixFormalAuthority: t3AuthPass.status },
      },
      k02: {
        committedProtectedTamperReasons: tamperProtectedRes.reasons,
        committedVerifyTaskTamperReasons: tamperVerifyRes.reasons,
        committedBaselineTestDeleteReasons: deleteTestRes.reasons,
        committedGuttedTestReasons: fakeSelfRes.reasons,
      },
      k03: {
        validatorRole: rSelf.validatorRole,
        selfReportedErrors: rSelf.errors,
        unequalTraditionalErrors: rTrad.errors,
        missingT3Errors: rT3.errors,
        inconsistentTokensErrors: rTok.errors,
        inconsistentTimingErrors: rTime.errors,
        estimatedGitProcessErrors: rGit.errors,
        duplicateRunIdErrors: dupSet.errors,
      },
      k04: {
        piCliSample: {
          llmTurns: cliMetrics.llmTurns,
          duplicateMessagesSkipped: cliMetrics.duplicateMessagesSkipped,
          totalTokens: cliMetrics.totalTokens,
          toolCalls: cliMetrics.toolCalls,
          gitToolCalls: cliMetrics.gitToolCalls,
          gitMentionToolCalls: cliMetrics.gitMentionToolCalls,
          userBashCalls: cliMetrics.userBashCalls,
          gitProcessCount: cliMetrics.gitProcessCount,
        },
        piWebStreamSample: {
          llmTurns: webMetrics.llmTurns,
          totalTokens: webMetrics.totalTokens,
          toolCalls: webMetrics.toolCalls,
          gitToolCalls: webMetrics.gitToolCalls,
          gitMentionToolCalls: webMetrics.gitMentionToolCalls,
          gitProcessCount: webMetrics.gitProcessCount,
        },
      },
      t3ProtocolOrder: {
        redispatchWhileClaimedReason: badRedispatch.reason,
        legalOrder: ['handoff(while lease #1 held)', 'writer-lease release #1', 'redispatch(attempt 2)', 'acquire fresh lease #2', 'claim(attempt 2)'],
        verifiedWithCoreModules: true,
      },
    };

    if (writeEvidence) {
      fs.writeFileSync(
        path.join(repoRoot, 'docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json'),
        `${JSON.stringify(evidence, null, 2)}\n`,
        'utf8',
      );
    }
    return evidence;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await runK01ToK04Evidence({ writeEvidence: true });
  console.log(JSON.stringify(out, null, 2));
}
