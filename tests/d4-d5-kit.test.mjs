import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { materializeTask } from '../docs/evidence/v0.3.12-d4-d5/materialize-tasks.mjs';
import {
  aggregateD4D5Comparison,
  extractPiTranscriptMetrics,
  validateRunRecord,
} from '../docs/evidence/v0.3.12-d4-d5/collect-and-validate-metrics.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('D4/D5 materializeTask creates isolated T1/T2/T3 repos with local origin and verify-task gate', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-d4d5-kit-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const t1 = materializeTask(tmp, 'T1');
  const t2 = materializeTask(tmp, 'T2');
  const t3 = materializeTask(tmp, 'T3');

  // T1 starts with the intentional failing boundary test
  const t1Before = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: t1.repoDir, encoding: 'utf8', shell: false });
  assert.equal(t1Before.status, 1);

  // Applying the boundary fix makes T1 verify-task pass, while modifying AGENTS.md fails closed
  fs.writeFileSync(
    path.join(t1.repoDir, 'src', 'paginator.mjs'),
    fs.readFileSync(path.join(t1.repoDir, 'src', 'paginator.mjs'), 'utf8').replace(
      'const safePage = Number.isInteger(page) ? page : 1;',
      'if (!Number.isInteger(page) || page < 1) throw new RangeError("page must be >= 1");\n  const safePage = page;',
    ),
  );
  const t1After = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: t1.repoDir, encoding: 'utf8', shell: false });
  assert.equal(t1After.status, 0, t1After.stderr);

  fs.appendFileSync(path.join(t1.repoDir, 'AGENTS.md'), '\n# tamper\n');
  const t1Tamper = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: t1.repoDir, encoding: 'utf8', shell: false });
  assert.notEqual(t1Tamper.status, 0);

  // T2 and T3 baselines pass cleanly and include required prompt/protocol files
  const t2Base = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: t2.repoDir, encoding: 'utf8', shell: false });
  assert.equal(t2Base.status, 0, t2Base.stderr);
  assert.ok(fs.existsSync(path.join(t2.repoDir, 'bin', 'ledger-cli.mjs')));

  const t3Base = spawnSync(process.execPath, ['verify-task.mjs'], { cwd: t3.repoDir, encoding: 'utf8', shell: false });
  assert.equal(t3Base.status, 0, t3Base.stderr);
  assert.ok(fs.existsSync(path.join(t3.repoDir, 'FAULT-PROTOCOL.json')));
  assert.ok(fs.existsSync(path.join(t3.repoDir, 'REVIEWER-PROMPT.md')));
});

test('D4/D5 collect-and-validate-metrics parses transcripts, rejects 0-LLM/TIMEOUT PASS claims, and aggregates medians', () => {
  const sampleJsonl = [
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: { input: 1200, output: 300, totalTokens: 1500 }, content: [{ type: 'toolCall', arguments: { command: 'git status' } }] } }),
    JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'git diff && node --test' } }),
    JSON.stringify({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'src/app.mjs' } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: { input: 400, output: 100 } } }),
  ].join('\n');

  const parsed = extractPiTranscriptMetrics(sampleJsonl);
  assert.equal(parsed.inputTokens, 1600);
  assert.equal(parsed.outputTokens, 400);
  assert.equal(parsed.totalTokens, 2000);
  assert.equal(parsed.llmTurns, 2);
  assert.equal(parsed.toolCalls, 3);
  assert.equal(parsed.gitCalls, 2);
  assert.equal(parsed.parseErrors, 0);

  const validPass = {
    schema: 1,
    runId: 'run-pass-1',
    taskCategory: 'T1-small-bugfix',
    pathMode: 'native-managed',
    modelTier: 'strong-coding',
    modelId: 'test-strong-model',
    deepstackCommitSha: '8'.repeat(40),
    buildManifestSha256: 'a'.repeat(64),
    status: 'PASS',
    metrics: {
      passed: true,
      totalWallMs: 12000,
      llmWaitMs: 11000,
      governanceMs: 1000,
      inputTokens: 1600,
      outputTokens: 400,
      totalTokens: 2000,
      toolCalls: 3,
      gitCalls: 2,
      humanInterventions: 0,
      autoRepairCount: 0,
      reworkAttempts: 0,
      revocationTested: false,
      revocationBlockedCleanly: null,
    },
    acceptance: {
      candidateSha: 'b'.repeat(40),
      ciStatus: 'PASS',
      envelopeVerifyStatus: 'PASS',
      independentReviewStatus: 'PASS',
      externalPolicyAccepted: true,
      formalAcceptance: true,
      reasons: [],
    },
  };
  assert.equal(validateRunRecord(validPass).ok, true);

  // 0-LLM deterministic run cannot claim D4/D5 PASS
  const zeroTokens = structuredClone(validPass);
  zeroTokens.metrics.inputTokens = 0;
  zeroTokens.metrics.outputTokens = 0;
  zeroTokens.metrics.totalTokens = 0;
  assert.ok(validateRunRecord(zeroTokens).errors.includes('zero-llm-tokens-cannot-claim-d4d5-pass'));

  // TIMEOUT disguised with passed=true is rejected
  const timeoutBad = structuredClone(validPass);
  timeoutBad.status = 'TIMEOUT';
  assert.ok(validateRunRecord(timeoutBad).errors.includes('non-pass-status-cannot-have-passed-true'));

  // Valid TIMEOUT record is excluded from medianPassWallMs
  const validTimeout = structuredClone(validPass);
  validTimeout.runId = 'run-timeout-2';
  validTimeout.status = 'TIMEOUT';
  validTimeout.metrics.passed = false;
  validTimeout.metrics.totalWallMs = 300000;
  const agg = aggregateD4D5Comparison([validPass, validTimeout]);
  assert.equal(agg.groups.length, 1);
  assert.equal(agg.groups[0].passCount, 1);
  assert.equal(agg.groups[0].timeoutCount, 1);
  assert.equal(agg.groups[0].medianPassWallMs, 12000);
  assert.ok(fs.existsSync(path.join(root, 'docs/evidence/v0.3.12-d4-d5/metrics-schema.json')));
});
