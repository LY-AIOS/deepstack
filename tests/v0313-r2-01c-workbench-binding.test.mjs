// R2-01C §2C discrimination tests (v0.3.13 R2 Product Completion):
// - the displayed task must be the one the real bridge session is bound to, never
//   "the most recently modified envelope in the repo";
// - review evidence must satisfy the R2-01B gateway contract (task, attempt, candidate
//   SHA + tree) before it may display as the current verdict;
// - missing, stale, unbound and unverifiable evidence never displays as PASS;
// - external CI evidence keeps its sha-level R1 semantics (recorded status + flag).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectWorkbenchRuntimeSnapshotAsync } from '../extensions/deepstack-pi/lib/workbench-state.js';

const TREE_A = 'a'.repeat(40);
const TREE_B = 'b'.repeat(40);
const SHA_C1 = 'c'.repeat(40);
const SHA_C2 = 'd'.repeat(40);

function makeWorkspace() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r201c-'));
  const dsDir = path.join(repo, '.deepstack');
  fs.mkdirSync(path.join(dsDir, 'envelopes'), { recursive: true });
  fs.mkdirSync(path.join(dsDir, 'writer.active'), { recursive: true });
  return { repo, dsDir };
}

function writeEnvelope(dsDir, taskId, events = [], mtimeMs = null) {
  const taskDir = path.join(dsDir, 'envelopes', taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify({ taskId, package: { id: `pkg-${taskId}` } }), 'utf8');
  events.forEach((ev) => {
    // Canonical envelope layout: events are written FLAT inside the task directory as
    // <attempt>.<class>.json (lib/task-envelope.mjs appendEvent); no events/ subdirectory.
    fs.writeFileSync(path.join(taskDir, `${ev.attempt}.${ev.class}.json`), JSON.stringify(ev), 'utf8');
  });
  if (mtimeMs !== null) {
    const t = new Date(mtimeMs);
    fs.utimesSync(path.join(taskDir, 'task.json'), t, t);
  }
}

function writeJson(dsDir, name, obj) {
  fs.writeFileSync(path.join(dsDir, name), JSON.stringify(obj), 'utf8');
}

function cleanup(repo) {
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* sandboxed runners may refuse; leave the temp dir */ }
}

const snap = (repo) => collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });

test('R2-01C multi-task: the displayed task is the bridge-session task, not the newest envelope', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-old', [{ attempt: 1, class: 'terminal', candidateHeadSha: SHA_C1 }], 1_000_000);
    writeEnvelope(dsDir, 'task-new', [{ attempt: 1, class: 'claimed' }], 9_000_000); // strictly newer mtime
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-old', attempt: 1 });
    const s = await snap(repo);
    assert.equal(s.taskId, 'task-old', 'the session-bound task must win over the newer mtime envelope');
    assert.equal(s.envelopeStatus, 'terminal');
    assert.equal(s.candidateHead, SHA_C1);
    assert.equal(s.taskSessionBound, true);
    assert.ok(!s.recovery.problemCodes.includes('task-selection-not-session-bound'));
  } finally { cleanup(repo); }
});

test('R2-01C multi-session: switching the bridge session switches the displayed task', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-a', [{ attempt: 1, class: 'terminal' }], 1_000_000);
    writeEnvelope(dsDir, 'task-b', [{ attempt: 1, class: 'claimed' }], 9_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-a', attempt: 1 });
    assert.equal((await snap(repo)).taskId, 'task-a');
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-b', attempt: 1 });
    const s2 = await snap(repo);
    assert.equal(s2.taskId, 'task-b');
    assert.equal(s2.envelopeStatus, 'claimed');
  } finally { cleanup(repo); }
});

test('R2-01C a session bound to a missing task never falls back to another envelope', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-old', [{ attempt: 1, class: 'terminal' }], 1_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-ghost', attempt: 1 });
    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-old', attempt: 1, candidateSha: SHA_C1, candidateTree: TREE_A, status: 'PASS' });
    const s = await snap(repo);
    assert.equal(s.taskId, 'task-ghost');
    assert.equal(s.envelopeStatus, null, 'no envelope may impersonate the session task');
    assert.ok(s.recovery.problemCodes.includes('bridge-task-envelope-missing'));
    assert.equal(s.reviewStatus, 'UNKNOWN', 'the missing task\'s evidence must not display as the verdict');
    assert.equal(s.reviewEvidenceBinding, 'stale-task');
  } finally { cleanup(repo); }
});

test('R2-01C without a bridge session the mtime fallback is explicitly flagged', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-old', [{ attempt: 1, class: 'terminal' }], 1_000_000);
    writeEnvelope(dsDir, 'task-new', [{ attempt: 1, class: 'claimed' }], 9_000_000);
    const s = await snap(repo);
    assert.equal(s.taskId, 'task-new', 'legacy behaviour: newest envelope when no session exists');
    assert.equal(s.taskSessionBound, false);
    assert.ok(s.recovery.problemCodes.includes('task-selection-not-session-bound'),
      'a non-session-bound selection must never masquerade as session-verified');
  } finally { cleanup(repo); }
});

test('R2-01C same task, different attempts: stale attempt is UNKNOWN, current attempt displays', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-x', [
      { attempt: 1, class: 'dispatched' },
      { attempt: 2, class: 'claimed', candidateHeadSha: SHA_C2, candidateTreeSha: TREE_B },
    ], 1_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-x', attempt: 2 });
    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', attempt: 1, candidateSha: SHA_C2, candidateTree: TREE_A, status: 'PASS' });
    const s1 = await snap(repo);
    assert.equal(s1.attempt, 2);
    assert.equal(s1.reviewEvidenceBinding, 'stale-attempt');
    assert.equal(s1.reviewStatus, 'UNKNOWN');
    assert.ok(s1.recovery.problemCodes.includes('review-evidence-stale-attempt'));

    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', attempt: 2, candidateSha: SHA_C2, candidateTree: TREE_B, status: 'PASS', identityTrust: 'caller-declared' });
    const s2 = await snap(repo);
    assert.equal(s2.reviewEvidenceBinding, 'bound');
    assert.equal(s2.reviewStatus, 'PASS');
    assert.equal(s2.reviewIdentityTrust, 'caller-declared', 'identity stays caller-declared, never upgraded');
    assert.ok(s2.recovery.problemCodes.includes('review-identity-caller-declared'));
  } finally { cleanup(repo); }
});

test('R2-01C review evidence missing attempt/tree/candidate is unverifiable, never a displayed PASS', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-x', [{ attempt: 2, class: 'claimed', candidateHeadSha: SHA_C2 }], 1_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-x', attempt: 2 });

    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', attempt: 2, candidateSha: SHA_C2, status: 'PASS' });
    let s = await snap(repo);
    assert.equal(s.reviewEvidenceBinding, 'unverified-tree');
    assert.equal(s.reviewStatus, 'UNKNOWN');

    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', attempt: 2, candidateTree: TREE_B, status: 'PASS' });
    s = await snap(repo);
    assert.equal(s.reviewEvidenceBinding, 'unverified-candidate');
    assert.equal(s.reviewStatus, 'UNKNOWN');

    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', candidateSha: SHA_C2, candidateTree: TREE_B, status: 'PASS' });
    s = await snap(repo);
    assert.equal(s.reviewEvidenceBinding, 'unverified-attempt');
    assert.equal(s.reviewStatus, 'UNKNOWN');

    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-x', status: 'PASS' });
    s = await snap(repo);
    assert.equal(s.reviewEvidenceBinding, 'unverified-candidate', 'task-only evidence against a pinned candidate is unverifiable');
    assert.equal(s.reviewStatus, 'UNKNOWN');
  } finally { cleanup(repo); }
});

test('R2-01C external CI evidence keeps sha-level semantics; wrong candidate goes UNKNOWN', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    writeEnvelope(dsDir, 'task-x', [{ attempt: 1, class: 'claimed', candidateHeadSha: SHA_C2 }], 1_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-x', attempt: 1 });

    writeJson(dsDir, 'ci-evidence.json', { status: 'PASS' });
    let s = await snap(repo);
    assert.equal(s.ciStatus, 'UNKNOWN', 'unbound CI evidence is never the effective current verdict');
    assert.equal(s.ciRawStatus, 'PASS', 'external CI evidence keeps its recorded raw status (R1 P1-08)');
    assert.ok(s.recovery.problemCodes.includes('ci-evidence-unbound'));

    writeJson(dsDir, 'ci-evidence.json', { status: 'PASS', candidateSha: SHA_C1 });
    s = await snap(repo);
    assert.equal(s.ciEvidenceBinding, 'stale-candidate');
    assert.equal(s.ciStatus, 'UNKNOWN');
    assert.ok(s.recovery.problemCodes.includes('ci-evidence-stale-candidate'));
  } finally { cleanup(repo); }
});

test('R2-01C dispatch-only envelope: the dispatched baseline anchors the candidate until a receipt lands', async () => {
  const { repo, dsDir } = makeWorkspace();
  try {
    // The bridge exposes no claim/receipt tools, so a dispatched-but-unreceived task is the
    // normal shape when a reviewer submits via review_submit; its baseline must be the anchor.
    writeEnvelope(dsDir, 'task-d', [{ attempt: 1, class: 'dispatched', baselineHeadSha: SHA_C1 }], 1_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-d', attempt: 1 });
    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-d', attempt: 1, candidateSha: SHA_C1, candidateTree: TREE_A, status: 'PASS' });
    const s1 = await snap(repo);
    assert.equal(s1.candidateHead, SHA_C1, 'before any receipt the dispatched baseline is the current candidate');
    assert.equal(s1.reviewEvidenceBinding, 'unverified-tree', 'a dispatched baseline has no candidate tree to bind a review');
    assert.equal(s1.reviewStatus, 'UNKNOWN');

    // A later candidateHeadSha + candidateTreeSha receipt wins over the baseline.
    writeEnvelope(dsDir, 'task-e', [
      { attempt: 1, class: 'dispatched', baselineHeadSha: SHA_C1 },
      { attempt: 1, class: 'terminal', candidateHeadSha: SHA_C2, candidateTreeSha: TREE_B },
    ], 2_000_000);
    writeJson(dsDir, 'bridge-session.json', { schema: 1, status: 'CONNECTED', taskId: 'task-e', attempt: 1 });
    writeJson(dsDir, 'review-evidence.json', { taskId: 'task-e', attempt: 1, candidateSha: SHA_C1, candidateTree: TREE_A, status: 'PASS' });
    const s2 = await snap(repo);
    assert.equal(s2.candidateHead, SHA_C2, 'a later candidateHeadSha event wins over the dispatch baseline');
    assert.equal(s2.reviewEvidenceBinding, 'stale-candidate', 'review still pinned to the baseline is stale once a receipt candidate exists');
    assert.equal(s2.reviewStatus, 'UNKNOWN');
  } finally { cleanup(repo); }
});
