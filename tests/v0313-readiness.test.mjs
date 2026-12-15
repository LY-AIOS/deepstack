import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { summarizeDurations, BoundedPerfCollector } from '../lib/perf-metrics.mjs';
import { rewriteSearchCommand } from '../lib/search-rewrite.mjs';
import {
  buildBoundedAdvisorInput,
  evaluateAdvisorAdmission,
  validateAdvisorResponse,
} from '../lib/advisor-contract.mjs';
import {
  validateBridgeRequest,
  reconcileBridgeEvents,
} from '../lib/agent-bridge.mjs';
import { diagnoseRecoveryState } from '../lib/recovery-diagnostics.mjs';
import { acquireWriter, releaseWriter } from '../lib/writer-lease.mjs';
import { cleanGitEnv, resolveCommonDeepstackDir } from '../lib/git-env.mjs';
import { createDeepStackExtension } from '../extensions/deepstack-pi/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-v0313-test-'));
  const env = cleanGitEnv();
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

test('G3 perf-metrics: summarizes durations with p50/p95/p99 and bounds collector', () => {
  const empty = summarizeDurations([]);
  assert.equal(empty.samples, 0);
  assert.equal(empty.p50Ms, null);

  const stats = summarizeDurations([10, 20, 30, 40, 100]);
  assert.equal(stats.samples, 5);
  assert.equal(stats.minMs, 10);
  assert.equal(stats.p50Ms, 30);
  assert.equal(stats.maxMs, 100);
  assert.ok(stats.p95Ms >= 40 && stats.p95Ms <= 100);

  const collector = new BoundedPerfCollector(3);
  for (const ms of [1, 2, 3, 4]) collector.record('git', ms);
  const snap = collector.snapshot();
  assert.equal(snap.git.samples, 3);
  assert.equal(snap.git.minMs, 2);
});

test('G3-B search-rewrite: default-off, conservative whitelist, rejects metachars & semantic drift', () => {
  assert.equal(rewriteSearchCommand('grep -n foo src/').rewritten, false);
  assert.equal(rewriteSearchCommand('grep -n foo src/', { enabled: true, hasRg: false }).rewritten, false);

  const okGrep = rewriteSearchCommand('grep -rn foo src/', { enabled: true, hasRg: true });
  assert.equal(okGrep.rewritten, true);
  assert.equal(okGrep.tool, 'rg');
  // R2-05: -H keeps rg filenames on for single-file recursive greps (grep -r always
  // prints them; rg drops them for one explicit file without -H — verified).
  assert.match(okGrep.command, /^rg --no-config --no-heading --color=never --hidden --no-ignore -n -H -- foo src\/$/);

  const okFind = rewriteSearchCommand('find src -type f -name foo.js -maxdepth 2', { enabled: true, hasFd: true });
  assert.equal(okFind.rewritten, true);
  assert.equal(okFind.tool, 'fd');

  // Reject pipes, -E (BRE vs Rust regex), -exec, and complex globs
  assert.equal(rewriteSearchCommand('grep foo src/ | head', { enabled: true }).rewritten, false);
  assert.equal(rewriteSearchCommand('grep -E "a|b" src/', { enabled: true }).rewritten, false);
  assert.equal(rewriteSearchCommand('find . -exec rm {} ;', { enabled: true }).rewritten, false);
});

test('G1-C advisor-contract: enforces read-only, budget, recursion depth, and strips secrets', () => {
  const bounded = buildBoundedAdvisorInput({
    taskId: 'T-1',
    apiKey: 'secret-123',
    nested: { writerToken: 'tok-abc', note: 'ok' },
  });
  assert.equal(bounded.payload.apiKey, '[REDACTED]');
  assert.equal(bounded.payload.nested.writerToken, '[REDACTED]');
  assert.equal(bounded.payload.nested.note, 'ok');

  const ok = evaluateAdvisorAdmission({ callsUsed: 0, depth: 0, trigger: 'manual', role: 'Advisor' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.authorityBoundary.canWriteProductCode, false);
  assert.equal(ok.authorityBoundary.canAcquireWriterLease, false);
  assert.equal(ok.authorityBoundary.canRecordFormalReview, false);

  assert.equal(evaluateAdvisorAdmission({ role: 'Worker' }).allowed, false);
  assert.equal(evaluateAdvisorAdmission({ callsUsed: 3 }).allowed, false);
  assert.equal(evaluateAdvisorAdmission({ depth: 1 }).allowed, false);
  assert.equal(evaluateAdvisorAdmission({ trigger: 'proactive' }).allowed, false);

  const resp = validateAdvisorResponse({ recommendation: 'Check null guard', risks: ['race'] });
  assert.equal(resp.ok, true);
  assert.equal(resp.readOnly, true);
});

test('G1-D agent-bridge: validates auth on write tools and reconciles out-of-order/stale events', () => {
  assert.equal(
    validateBridgeRequest({ tool: 'arbitrary_shell', requestId: 'r1', callerIdentity: { hostId: 'mac' } }).ok,
    false,
  );
  assert.equal(
    validateBridgeRequest({ tool: 'task_submit', requestId: 'r1', callerIdentity: { hostId: 'mac' } }).ok,
    false,
  );
  assert.equal(
    validateBridgeRequest({
      tool: 'task_submit',
      requestId: 'r1',
      callerIdentity: { hostId: 'mac' },
      authorization: { grantId: 'g-1' },
    }).ok,
    true,
  );

  const rec = reconcileBridgeEvents(
    [
      { seq: 3, attempt: 2, type: 'done' },
      { seq: 1, attempt: 2, type: 'old' },
      { seq: 2, attempt: 1, type: 'stale-attempt' },
      { seq: 2, attempt: 2, type: 'running' },
    ],
    { lastSeq: 1, currentAttempt: 2 },
  );
  assert.equal(rec.nextCursor, 3);
  assert.deepEqual(rec.accepted.map((e) => e.seq), [2, 3]);
  assert.equal(rec.ignored.length, 2);
});

test('G2 recovery-diagnostics: separates stateReadable, executionReconciled, storageSettled', () => {
  const repo = makeTempRepo();
  try {
    const clean = diagnoseRecoveryState(repo);
    assert.equal(clean.stateReadable, true);
    assert.equal(clean.executionReconciled, 'RECONCILED');
    assert.equal(clean.storageSettled, true);

    const acq = acquireWriter(repo, 'test-owner');
    assert.equal(acq.status, 'PASS');
    const active = diagnoseRecoveryState(repo);
    assert.equal(active.executionReconciled, 'ACTIVE');
    assert.ok(active.next.some((n) => n.command.includes('writer-lease.mjs break')));

    // Simulate crashed writer .op file
    const dsDir = resolveCommonDeepstackDir(repo);
    const activeDir = path.join(dsDir, 'writer.active');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(path.join(activeDir, '999999.op'), 'pid=999999');
    const crashed = diagnoseRecoveryState(repo);
    assert.equal(crashed.executionReconciled, 'UNKNOWN');
    assert.equal(crashed.storageSettled, false);
    assert.ok(crashed.problemCodes.includes('writer-active-op-present'));

    fs.rmSync(path.join(activeDir, '999999.op'));
    releaseWriter(repo, acq.token);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('G1-B Pi-Web /deepstack workbench command emits ADR 0008 panel claim and supports TUI fallback', async () => {
  const cmds = new Map();
  const tools = new Map();
  const emitted = [];
  const ext = createDeepStackExtension({ version: '0.3.12' });
  ext.register({
    on: () => {},
    registerCommand: (n, o) => cmds.set(n, o),
    registerTool: (t) => tools.set(t.name, t),
    events: { emit: (ch, data) => emitted.push({ ch, data }) },
  });

  assert.ok(cmds.has('deepstack'));
  assert.ok(tools.has('deepstack_status'));
  assert.ok(emitted.some((e) => e.ch === 'pi-web/v1/tool-card' && e.data.tool === 'deepstack_status'));

  const tempRepo = makeTempRepo();
  try {
    let customProps = null;
    let customLines = null;
    await cmds.get('deepstack').handler('', {
      mode: 'tui',
      cwd: tempRepo,
      sessionId: 'sess-wb-1',
      ui: {
        custom: async (factory) => {
          const comp = factory(
            { requestRender: () => {} },
            {},
            {},
            () => {},
          );
          customLines = comp.render();
          const claim = emitted.find((e) => e.ch === 'pi-web/v1/claim-ui');
          assert.ok(claim);
          assert.equal(claim.data.placement, 'panel');
          assert.equal(claim.data.entry, './extensions/deepstack-pi/web/workbench.js');
          customProps = claim.data.props();
          claim.data.onMessage({ type: 'set-advisor-mode', mode: 'bounded-auto' });
          claim.data.onMessage({ type: 'toggle-search-rewrite' });
          claim.data.onMessage({ type: 'advisor-consult', question: 'Check lease safety' });
          await new Promise((r) => setTimeout(r, 80));
          const updatedProps = claim.data.props();
          assert.equal(updatedProps.advisor.mode, 'bounded-auto');
          assert.equal(updatedProps.searchRewrite.enabled, true);
          // Unbound advisor requests are rejected locally and must not consume the task budget.
          assert.ok(updatedProps.advisor.history.some((h) => h.status === 'REJECTED'));
          assert.equal(updatedProps.advisor.callsUsed, 0);
          comp.handleInput('q');
        },
      },
    });

    assert.ok(customProps);
    assert.equal(customProps.verification.formalAcceptance, 'NOT_QUALIFIED');
    assert.ok(Array.isArray(customLines) && customLines.length >= 3);
  } finally {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  }

  // Verify web modules are self-contained (zero external imports)
  for (const rel of ['extensions/deepstack-pi/web/workbench.js', 'extensions/deepstack-pi/web/tool-card.js']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(/\bimport\s+/.test(src), false, `${rel} must be self-contained without imports`);
  }

  // Verify MiniMax Code adapter manifests stay aligned with canonical plugin.json version
  const canonicalVersion = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
  for (const rel of [
    'adapters/minimax-code/deepstack-console/.minimax-plugin/plugin.json',
    'adapters/minimax-code/deepstack-console/package.json',
  ]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    assert.equal(manifest.version, canonicalVersion, `${rel} version must match plugin.json`);
  }
});
