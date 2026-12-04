import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// DS-PAR: multi-executor identity and authorization boundaries, workspace-vs-integration-right
// separation, cross-workspace relay with verifiable evidence, and the current-version host
// parallel capability matrix. Every rejected case asserts the specific reason: a non-zero exit
// alone would also pass on any unrelated error. The fixtures are REAL git repositories and REAL
// envelopes in a temporary directory — nothing here is mocked.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB_URL = pathToFileURL(path.join(ROOT, 'lib', 'task-envelope.mjs')).href;
const LEASE_URL = pathToFileURL(path.join(ROOT, 'lib', 'writer-lease.mjs')).href;
const BASE = 'a'.repeat(40);
const TREE_A = 'b'.repeat(40);
const TREE_B = 'c'.repeat(40);
const HEAD_B = 'd'.repeat(40);
const LATER = '2037-01-01T00:00:00.000Z';
const PAST = '2020-01-01T00:00:00.000Z';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-dspar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  return { root, git, head: git(['rev-parse', 'HEAD']).stdout.trim(), tree: git(['rev-parse', 'HEAD^{tree}']).stdout.trim() };
}

function rejected(name, outcome, reason, extra = {}) {
  assert.equal(outcome?.status, 'FAIL', `${name}: expected FAIL, got ${JSON.stringify(outcome)}`);
  assert.equal(outcome.reason, reason, `${name}: wrong reason`);
  for (const [key, value] of Object.entries(extra)) assert.deepEqual(outcome[key], value, `${name}: ${key}`);
}

const dispatch = (taskId, over = {}) => ({
  taskId, authorityKind: 'current', authorityRef: 'CURRENT.md', authorityRevision: 'rev-7',
  expectedRevision: BASE, baselineHeadSha: BASE, authorizationRef: 'auth:manual-2026-12-01',
  authorizationExpiresAt: LATER, dispatchedBy: 'coordinator', ...over,
});

const pkg = (over = {}) => ({
  packageId: 'pkg-a',
  roles: ['implementer', 'reviewer'],
  issuer: 'coordinator',
  workspace: 'workspace-a',
  expiresAt: LATER,
  ...over,
});

// -- DS-PAR-1: execution package identity and authorization boundary -----------------------

test('DS-PAR-1: a packaged task is claimed by the lease bound to its package, and the binding is recorded', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-pkg'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(lease.status, 'PASS');
  const claimed = env.claimTask(fx.root, 't-pkg', { attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id });
  assert.equal(claimed.status, 'PASS', JSON.stringify(claimed));
  const view = env.showEnvelope(fx.root, 't-pkg').view;
  assert.equal(view.package.packageId, 'pkg-a');
  assert.deepEqual(view.package.roles, ['implementer', 'reviewer']);
  assert.equal(view.package.issuer, 'coordinator');
  assert.equal(view.package.workspace, 'workspace-a');
  // The identity is a caller DECLARATION, never an attested credential.
  assert.equal(view.package.identityTrust, 'caller-declared');
  assert.match(view.package.note, /cannot attest/);
  assert.equal(view.binding.packageId, 'pkg-a');
  assert.equal(view.binding.workspace, 'workspace-a');
  assert.equal(view.binding.source, 'task');
  // The claim event records which execution package actually drove the attempt.
  assert.equal(view.claim.packageId, 'pkg-a');
  assert.equal(view.claim.role, 'implementer');
  assert.equal(view.claim.workspace, 'workspace-a');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-pkg');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, '1.claimed.json'), 'utf8'));
  assert.equal(stored.packageId, 'pkg-a');
  assert.ok(!fs.readFileSync(path.join(dir, '1.claimed.json'), 'utf8').includes(lease.token),
    'the lease token must never be written into the envelope');
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
});

test('DS-PAR-1: cross-package impersonation is refused with a stable reason', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-cross'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  // Another execution package holds the lease: it may not drive this task.
  const foreign = acquireWriter(fx.root, 'w-foreign', { packageId: 'pkg-b', role: 'implementer', workspace: 'workspace-a' });
  rejected('cross-package-claim', env.claimTask(fx.root, 't-cross', {
    attempt: 1, expectedRevision: BASE, owner: 'w-foreign', leaseId: foreign.id }), 'package-mismatch',
    { expected: 'pkg-a', actual: 'pkg-b' });
  assert.equal(releaseWriter(fx.root, foreign.token).status, 'PASS');
  // The right package, but a role the task does not authorize.
  const wrongRole = acquireWriter(fx.root, 'w-role', { packageId: 'pkg-a', role: 'builder', workspace: 'workspace-a' });
  rejected('unauthorized-role', env.claimTask(fx.root, 't-cross', {
    attempt: 1, expectedRevision: BASE, owner: 'w-role', leaseId: wrongRole.id }), 'package-role-unauthorized');
  assert.equal(releaseWriter(fx.root, wrongRole.token).status, 'PASS');
  // The right package and role, but no declared role at all.
  const noRole = acquireWriter(fx.root, 'w-norole', { packageId: 'pkg-a', workspace: 'workspace-a' });
  rejected('undeclared-role', env.claimTask(fx.root, 't-cross', {
    attempt: 1, expectedRevision: BASE, owner: 'w-norole', leaseId: noRole.id }), 'package-role-undeclared');
  assert.equal(releaseWriter(fx.root, noRole.token).status, 'PASS');
  assert.equal(env.showEnvelope(fx.root, 't-cross').view.state, 'dispatched',
    'no refused claim may leave a claim event behind');
});

test('DS-PAR-1: an undeclared package and an unbound executor are both refused', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  // A packaged task needs a packaged executor.
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-undeclared'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const plain = acquireWriter(fx.root, 'w-plain');
  rejected('undeclared-package', env.claimTask(fx.root, 't-undeclared', {
    attempt: 1, expectedRevision: BASE, owner: 'w-plain', leaseId: plain.id }), 'package-undeclared');
  assert.equal(releaseWriter(fx.root, plain.token).status, 'PASS');
  // A packaged executor may not act on a task that declares no package.
  assert.equal(env.createTask(fx.root, { ...dispatch('t-unbound'), baselineHeadSha: fx.head }).status, 'PASS');
  const packaged = acquireWriter(fx.root, 'w-pkg', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  rejected('unbound-executor', env.claimTask(fx.root, 't-unbound', {
    attempt: 1, expectedRevision: BASE, owner: 'w-pkg', leaseId: packaged.id }), 'package-unbound');
  assert.equal(releaseWriter(fx.root, packaged.token).status, 'PASS');
});

test('DS-PAR-1: an expired package cannot enter, and a workspace must match', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-expired-pkg'), baselineHeadSha: fx.head, package: pkg({ expiresAt: PAST }),
  }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  rejected('expired-package', env.claimTask(fx.root, 't-expired-pkg', {
    attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }), 'package-expired');
  // An expired package also cannot open a new attempt.
  rejected('expired-package-redispatch', env.redispatchTask(fx.root, 't-expired-pkg', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }), 'package-expired');
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  // The bound workspace must match the executor's workspace.
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-ws'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const other = acquireWriter(fx.root, 'w-ws', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-z' });
  rejected('workspace-mismatch', env.claimTask(fx.root, 't-ws', {
    attempt: 1, expectedRevision: BASE, owner: 'w-ws', leaseId: other.id }), 'workspace-mismatch');
  assert.equal(releaseWriter(fx.root, other.token).status, 'PASS');
  const noWorkspace = acquireWriter(fx.root, 'w-nows', { packageId: 'pkg-a', role: 'implementer' });
  rejected('workspace-undeclared', env.claimTask(fx.root, 't-ws', {
    attempt: 1, expectedRevision: BASE, owner: 'w-nows', leaseId: noWorkspace.id }), 'workspace-undeclared');
  assert.equal(releaseWriter(fx.root, noWorkspace.token).status, 'PASS');
});

test('DS-PAR-1: the package block is part of the task identity and a malformed one is refused', async (t) => {
  const fx = fixture(t);
  const env = await import(LIB_URL);
  const created = env.createTask(fx.root, { ...dispatch('t-identity'), baselineHeadSha: fx.head, package: pkg() });
  assert.equal(created.status, 'PASS');
  // The same payload replays; a different package is a different task identity.
  const replay = env.createTask(fx.root, { ...dispatch('t-identity'), baselineHeadSha: fx.head, package: pkg() });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('package-identity-change', env.createTask(fx.root, {
    ...dispatch('t-identity'), baselineHeadSha: fx.head, package: pkg({ packageId: 'pkg-b' }),
  }), 'duplicate-dispatch');
  // Malformed package blocks never reach the envelope.
  rejected('bad-package-id', env.createTask(fx.root, {
    ...dispatch('t-bad-pkg'), baselineHeadSha: fx.head, package: pkg({ packageId: 'not a package id' }),
  }), 'invalid-package-id');
  rejected('bad-package-roles', env.createTask(fx.root, {
    ...dispatch('t-bad-pkg'), baselineHeadSha: fx.head, package: pkg({ roles: [] }),
  }), 'invalid-package-roles');
  rejected('bad-package-issuer', env.createTask(fx.root, {
    ...dispatch('t-bad-pkg'), baselineHeadSha: fx.head, package: pkg({ issuer: '' }),
  }), 'invalid-package-issuer');
  rejected('bad-package-expiry', env.createTask(fx.root, {
    ...dispatch('t-bad-pkg'), baselineHeadSha: fx.head, package: pkg({ expiresAt: 'never' }),
  }), 'invalid-package-expiry');
  assert.equal(env.showEnvelope(fx.root, 't-bad-pkg').status, 'FAIL');
});

// -- DS-PAR-2: workspace and formal integration rights stay separate ------------------------

test('DS-PAR-2: the envelope records candidates and evidence but never integration rights', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, { ...dispatch('t-int'), baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  assert.equal(env.claimTask(fx.root, 't-int', {
    attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id }).status, 'PASS');
  assert.equal(env.completeTask(fx.root, 't-int', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id }).status, 'PASS');
  const view = env.showEnvelope(fx.root, 't-int').view;
  // The derived view states the separation explicitly instead of leaving it to prose.
  assert.equal(view.integration.rights, 'none');
  assert.equal(view.integration.granted, false);
  assert.equal(view.integration.authority, 'project-authority-side-integrator');
  assert.match(view.integration.note, /never expressed or granted/);
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
});

test('DS-PAR-2: any field or event that claims integration rights is refused', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, { ...dispatch('t-int-claim'), baselineHeadSha: fx.head }).status, 'PASS');
  const lease = acquireWriter(fx.root, 'w1');
  // Every mutation boundary refuses a payload that claims formal integration rights.
  rejected('create-claims-integration', env.createTask(fx.root, {
    ...dispatch('t-int-claim-2'), baselineHeadSha: fx.head, integrationRight: 'granted',
  }), 'integration-right-claimed', { field: 'integrationRight' });
  rejected('claim-claims-integration', env.claimTask(fx.root, 't-int-claim', {
    attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: lease.id, mayPush: true,
  }), 'integration-right-claimed', { field: 'mayPush' });
  rejected('complete-claims-integration', env.completeTask(fx.root, 't-int-claim', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: lease.id,
    integration: { push: true },
  }), 'integration-right-claimed', { field: 'integration' });
  rejected('handoff-claims-integration', env.handoffTask(fx.root, 't-int-claim', {
    attempt: 1, stopReason: 'stopping here', workspaceClean: true, leaseReleased: true,
    leaseId: lease.id, mergeRight: 'granted',
  }), 'integration-right-claimed', { field: 'mergeRight' });
  rejected('review-claims-integration', env.recordReview(fx.root, 't-int-claim', {
    attempt: 1, reviewRef: `review:r@${TREE_B}`, independence: 'same-session',
    adjudication: 'no-blockers', recordedBy: 'coordinator', integrator: 'someone',
  }), 'integration-right-claimed', { field: 'integrator' });
  assert.equal(releaseWriter(fx.root, lease.token).status, 'PASS');
  // A stored event that claims integration rights is not a valid event: verification fails.
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-int-claim');
  fs.writeFileSync(path.join(dir, '1.terminal.json'), JSON.stringify({
    schema: 1, attempt: 1, class: 'terminal', at: LATER, terminal: 'executed',
    candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', nextStep: null,
    stopReason: null, pushRight: 'granted',
  }));
  const verdict = env.verifyTask(fx.root, 't-int-claim');
  assert.equal(verdict.status, 'FAIL');
  assert.match(verdict.reason, /^integration-right-claimed/);
});

test('DS-PAR-2: a task identity that claims integration rights is refused', async (t) => {
  const fx = fixture(t);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, { ...dispatch('t-int-header'), baselineHeadSha: fx.head }).status, 'PASS');
  const headerPath = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-int-header', 'task.json');
  const header = JSON.parse(fs.readFileSync(headerPath, 'utf8'));
  header.integration = { mayMerge: true };
  fs.writeFileSync(headerPath, JSON.stringify(header));
  const verdict = env.verifyTask(fx.root, 't-int-header');
  assert.equal(verdict.status, 'FAIL');
  assert.equal(verdict.reason, 'integration-right-claimed');
  // Mutations refuse the polluted identity instead of acting on it.
  const mutation = env.claimTask(fx.root, 't-int-header', {
    attempt: 1, expectedRevision: BASE, owner: 'w1', leaseId: '00000000-0000-4000-8000-000000000001' });
  assert.equal(mutation.status, 'UNKNOWN');
  assert.equal(mutation.reason, 'task-header-invalid');
});

// -- DS-PAR-3: cross-workspace relay with verifiable evidence --------------------------------

test('DS-PAR-3: handoff -> transfer -> redispatch hands the task to the named package', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-relay'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const outgoing = acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(env.claimTask(fx.root, 't-relay', {
    attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 't-relay', {
    attempt: 1, stopReason: 'relaying to the second workspace', workspaceClean: true,
    leaseReleased: true, leaseId: outgoing.id }).status, 'PASS');
  const transfer = env.recordTransfer(fx.root, 't-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  });
  assert.equal(transfer.status, 'PASS', JSON.stringify(transfer));
  assert.equal(transfer.toPackageId, 'pkg-b');
  // The same payload replays; a different relay conflicts (one relay slot per attempt).
  const replay = env.recordTransfer(fx.root, 't-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  });
  assert.equal(replay.status, 'PASS');
  assert.equal(replay.replayed, true);
  rejected('second-different-relay', env.recordTransfer(fx.root, 't-relay', {
    attempt: 1, toPackageId: 'pkg-c', toWorkspace: 'workspace-c', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-2', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'transfer-conflict');
  assert.equal(releaseWriter(fx.root, outgoing.token).status, 'PASS');
  // The next attempt belongs to the receiving package.
  assert.equal(env.redispatchTask(fx.root, 't-relay', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator',
    failureRootCause: 'relayed to the second workspace' }).status, 'PASS');
  const wrong = acquireWriter(fx.root, 'w-b', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-b' });
  rejected('wrong-receiving-package', env.claimTask(fx.root, 't-relay', {
    attempt: 2, expectedRevision: BASE, owner: 'w-b', leaseId: wrong.id }), 'package-mismatch');
  assert.equal(releaseWriter(fx.root, wrong.token).status, 'PASS');
  const incoming = acquireWriter(fx.root, 'w-b', { packageId: 'pkg-b', role: 'implementer', workspace: 'workspace-b' });
  const claimed = env.claimTask(fx.root, 't-relay', {
    attempt: 2, expectedRevision: BASE, owner: 'w-b', leaseId: incoming.id });
  assert.equal(claimed.status, 'PASS', JSON.stringify(claimed));
  const view = env.showEnvelope(fx.root, 't-relay').view;
  assert.equal(view.inboundTransfer.toPackageId, 'pkg-b');
  assert.equal(view.inboundTransfer.toWorkspace, 'workspace-b');
  assert.equal(view.binding.source, 'transfer');
  assert.equal(view.transfers.length, 1);
  assert.equal(releaseWriter(fx.root, incoming.token).status, 'PASS');
});

test('DS-PAR-3: a forged relay, a missing relay order and a stale relay are all refused', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-forge-relay'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const outgoing = acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(env.claimTask(fx.root, 't-forge-relay', {
    attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: outgoing.id }).status, 'PASS');
  // A relay before the handoff does not exist yet: the order is handoff -> transfer.
  rejected('relay-before-handoff', env.recordTransfer(fx.root, 't-forge-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'illegal-transition', { state: 'claimed' });
  assert.equal(env.handoffTask(fx.root, 't-forge-relay', {
    attempt: 1, stopReason: 'relaying to the second workspace', workspaceClean: true,
    leaseReleased: true, leaseId: outgoing.id }).status, 'PASS');
  // A relay that claims another source package is a forgery.
  rejected('forged-relay-source', env.recordTransfer(fx.root, 't-forge-relay', {
    attempt: 1, fromPackageId: 'pkg-z', toPackageId: 'pkg-b', toWorkspace: 'workspace-b',
    candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'transfer-source-mismatch', { field: 'fromPackageId' });
  // The evidence must certify the tree that crosses the workspace boundary.
  rejected('relay-evidence-tree-mismatch', env.recordTransfer(fx.root, 't-forge-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_A}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'evidence-tree-mismatch');
  rejected('relay-without-evidence', env.recordTransfer(fx.root, 't-forge-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'evidence-required');
  // A relay that changes nothing is not a relay.
  rejected('relay-without-movement', env.recordTransfer(fx.root, 't-forge-relay', {
    attempt: 1, toPackageId: 'pkg-a', toWorkspace: 'workspace-a', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'transfer-not-a-relay');
  assert.equal(env.releaseWriter === undefined, true);
  assert.equal(releaseWriter(fx.root, outgoing.token).status, 'PASS');
});

test('DS-PAR-3: after the relay the old attempt can no longer write anything', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-stale-relay'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const outgoing = acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(env.claimTask(fx.root, 't-stale-relay', {
    attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 't-stale-relay', {
    attempt: 1, stopReason: 'relaying to the second workspace', workspaceClean: true,
    leaseReleased: true, leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.recordTransfer(fx.root, 't-stale-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }).status, 'PASS');
  assert.equal(releaseWriter(fx.root, outgoing.token).status, 'PASS');
  assert.equal(env.redispatchTask(fx.root, 't-stale-relay', {
    expectedRevision: BASE, baselineHeadSha: fx.head, dispatchedBy: 'coordinator' }).status, 'PASS');
  // The old executor may not补交 a receipt or a second relay on the finished attempt.
  rejected('stale-receipt-after-relay', env.completeTask(fx.root, 't-stale-relay', {
    attempt: 1, expectedRevision: BASE, candidateHeadSha: HEAD_B, candidateTreeSha: TREE_B,
    evidenceRefs: [`check:local@${TREE_B}`], resultStatus: 'completed', leaseId: outgoing.id,
  }), 'stale-attempt');
  rejected('stale-relay-after-relay', env.recordTransfer(fx.root, 't-stale-relay', {
    attempt: 1, toPackageId: 'pkg-c', toWorkspace: 'workspace-c', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-2', transferredBy: 'w-a', leaseId: outgoing.id,
  }), 'stale-attempt');
});

test('DS-PAR-3: a hand-edited relay that names another source package fails verification', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-edit-relay'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const outgoing = acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(env.claimTask(fx.root, 't-edit-relay', {
    attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 't-edit-relay', {
    attempt: 1, stopReason: 'relaying to the second workspace', workspaceClean: true,
    leaseReleased: true, leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.recordTransfer(fx.root, 't-edit-relay', {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  }).status, 'PASS');
  assert.equal(releaseWriter(fx.root, outgoing.token).status, 'PASS');
  // The relay file is rewritten by hand: the source package no longer matches the binding.
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-edit-relay');
  const relayPath = path.join(dir, '1.transfer.json');
  const relay = JSON.parse(fs.readFileSync(relayPath, 'utf8'));
  relay.fromPackageId = 'pkg-forged';
  fs.writeFileSync(relayPath, JSON.stringify(relay));
  const verdict = env.verifyTask(fx.root, 't-edit-relay');
  assert.equal(verdict.status, 'FAIL');
  assert.equal(verdict.reason, 'transfer-source-mismatch:1');
  // A relay whose evidence no longer names the carried tree is caught as well.
  const relay2 = JSON.parse(fs.readFileSync(relayPath, 'utf8'));
  relay2.fromPackageId = 'pkg-a';
  relay2.evidenceRefs = [`check:local@${TREE_A}`];
  fs.writeFileSync(relayPath, JSON.stringify(relay2));
  const verdict2 = env.verifyTask(fx.root, 't-edit-relay');
  assert.equal(verdict2.status, 'FAIL');
  assert.equal(verdict2.reason, 'stale-transfer-evidence:1');
});

test('DS-PAR-3: the relay is published under one exclusive name (atomic publish)', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  assert.equal(env.createTask(fx.root, {
    ...dispatch('t-atomic-relay'), baselineHeadSha: fx.head, package: pkg(),
  }).status, 'PASS');
  const outgoing = acquireWriter(fx.root, 'w-a', { packageId: 'pkg-a', role: 'implementer', workspace: 'workspace-a' });
  assert.equal(env.claimTask(fx.root, 't-atomic-relay', {
    attempt: 1, expectedRevision: BASE, owner: 'w-a', leaseId: outgoing.id }).status, 'PASS');
  assert.equal(env.handoffTask(fx.root, 't-atomic-relay', {
    attempt: 1, stopReason: 'relaying to the second workspace', workspaceClean: true,
    leaseReleased: true, leaseId: outgoing.id }).status, 'PASS');
  const payload = {
    attempt: 1, toPackageId: 'pkg-b', toWorkspace: 'workspace-b', candidateHeadSha: HEAD_B,
    candidateTreeSha: TREE_B, evidenceRefs: [`check:local@${TREE_B}`],
    transferRef: 'coordination:relay-1', transferredBy: 'w-a', leaseId: outgoing.id,
  };
  assert.equal(env.recordTransfer(fx.root, 't-atomic-relay', payload).status, 'PASS');
  assert.equal(env.recordTransfer(fx.root, 't-atomic-relay', payload).status, 'PASS');
  const dir = path.join(fx.root, '.git', 'deepstack', 'envelopes', 't-atomic-relay');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.transfer.json')).length, 1,
    'a replayed relay must not duplicate the relay event');
  assert.equal(releaseWriter(fx.root, outgoing.token).status, 'PASS');
});

// -- DS-PAR-4: current-version host parallel capability matrix --------------------------------

const CURRENT = '0.3.10';
const obs = (id, scope, outcome, pluginVersion, capabilities) => ({
  id, recordedAt: '2026-12-03', pluginVersion, hostVersion: '1.0.0', kind: 'host-manual',
  scope, outcome, ciAsserts: false, summary: id, capabilities,
});

function scenarioRegistry(hostObj, over = {}) {
  return {
    capabilities: ['parallel-agents', 'isolated-workspace', 'session-recovery'],
    skillGates: { arena: ['parallel-agents', 'isolated-workspace'], swarm: ['parallel-agents', 'isolated-workspace'] },
    parallelCapabilities: ['parallel-agents', 'isolated-workspace'],
    hosts: [hostObj],
    ...over,
  };
}

function scenarioHost(over = {}) {
  return {
    id: 'h',
    acceptance: { admission: 'experimental' },
    confirmed: ['parallel-agents', 'isolated-workspace'],
    unknown: ['session-recovery'],
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' },
    manualObservations: [],
    ...over,
  };
}

const pairCurrent = [obs('cur-pair', 'current', 'PASS', CURRENT, ['parallel-agents', 'isolated-workspace'])];

test('DS-PAR-4: the parallel scenario allows only when every capability has its own current PASS evidence', async () => {
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(ROOT, 'lib', 'host-gates.mjs')).href);
  const allowed = adjudicateSkillGates(scenarioRegistry(scenarioHost({ manualObservations: pairCurrent })), 'h');
  assert.equal(allowed.decision, 'ALLOW');
  assert.equal(allowed.parallelAllowed, true);
  assert.equal(allowed.parallelScenario.allowed, true);
  assert.deepEqual(allowed.parallelScenario.required, ['parallel-agents', 'isolated-workspace']);
  assert.deepEqual(allowed.parallelScenario.matrix.map((row) => row.verdict), ['CURRENT', 'CURRENT']);
  // The matrix names the capability that blocks the run, so a degradation statement can be honest.
  const half = adjudicateSkillGates(scenarioRegistry(scenarioHost({
    manualObservations: [obs('cur-one', 'current', 'PASS', CURRENT, ['parallel-agents'])],
  })), 'h');
  assert.equal(half.decision, 'DECLINE');
  assert.equal(half.parallelScenario.allowed, false);
  assert.equal(half.parallelScenario.reason, 'parallel-capability-not-current');
  assert.deepEqual(half.parallelScenario.stale, ['isolated-workspace']);
  assert.deepEqual(half.parallelScenario.matrix.map((row) => row.verdict), ['CURRENT', 'STALE']);
});

test('DS-PAR-4: historical, failed, drifted and unnamed evidence all degrade to sequential', async () => {
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(ROOT, 'lib', 'host-gates.mjs')).href);
  const cases = [
    ['historical', [obs('hist-pair', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace'])]],
    ['failed', [obs('bad-pair', 'current', 'BLOCKED', CURRENT, ['parallel-agents', 'isolated-workspace'])]],
    ['partial', [obs('part-pair', 'current', 'PARTIAL', CURRENT, ['parallel-agents', 'isolated-workspace'])]],
    ['drifted', [obs('old-pair', 'current', 'PASS', '0.3.9', ['parallel-agents', 'isolated-workspace'])]],
    ['unnamed', [obs('other-cap', 'current', 'PASS', CURRENT, ['session-recovery'])]],
  ];
  for (const [label, observations] of cases) {
    const declined = adjudicateSkillGates(scenarioRegistry(scenarioHost({ manualObservations: observations })), 'h');
    assert.equal(declined.parallelAllowed, false, `${label} evidence must not open the parallel door`);
    assert.equal(declined.decision, 'DECLINE', label);
    assert.equal(declined.parallelScenario.allowed, false, label);
    assert.deepEqual(declined.parallelScenario.stale, ['parallel-agents', 'isolated-workspace'], label);
  }
  // A capability that is not confirmed at all blocks the scenario as well.
  const unconfirmed = adjudicateSkillGates(scenarioRegistry(scenarioHost({
    confirmed: ['parallel-agents'], unknown: ['isolated-workspace', 'session-recovery'],
    manualObservations: pairCurrent,
  })), 'h');
  assert.equal(unconfirmed.parallelAllowed, false);
  assert.equal(unconfirmed.parallelScenario.reason, 'parallel-capability-unconfirmed');
  assert.deepEqual(unconfirmed.parallelScenario.missing, ['isolated-workspace']);
});

test('DS-PAR-4: the scenario requirement survives a skill gate that stops naming the capability', async () => {
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(ROOT, 'lib', 'host-gates.mjs')).href);
  // The skill gate no longer mentions the isolation capability: the parallel SCENARIO still
  // requires it, so the door stays closed instead of silently widening.
  const relaxed = adjudicateSkillGates(scenarioRegistry(scenarioHost({
    confirmed: ['parallel-agents'],
    unknown: ['isolated-workspace', 'session-recovery'],
    manualObservations: [obs('cur-one', 'current', 'PASS', CURRENT, ['parallel-agents'])],
  }), { skillGates: { arena: ['parallel-agents'], swarm: ['parallel-agents'] } }), 'h');
  assert.equal(relaxed.gates.every((gate) => gate.allowed), true, 'the relaxed skill gate passes on its own');
  assert.equal(relaxed.parallelAllowed, false, 'the scenario capability set still blocks the parallel door');
  assert.equal(relaxed.parallelScenario.allowed, false);
  assert.deepEqual(relaxed.parallelScenario.missing, ['isolated-workspace']);
  // A registry that does not declare the scenario set cannot answer the question at all.
  const missing = adjudicateSkillGates({
    capabilities: ['parallel-agents'], skillGates: { arena: ['parallel-agents'] },
    hosts: [scenarioHost()],
  }, 'h');
  assert.equal(missing.status, 'FAIL');
  assert.equal(missing.reason, 'parallel-scenario-missing');
  assert.equal(missing.parallelAllowed, false);
});

test('DS-PAR-4: the shipped registry declares the scenario set and the CLI agrees with the lib', async () => {
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(ROOT, 'lib', 'host-gates.mjs')).href);
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'evals', 'hosts.json'), 'utf8'));
  assert.deepEqual(registry.parallelCapabilities, ['parallel-agents', 'isolated-workspace'],
    'the registry is the single source of truth for the parallel scenario');
  for (const hostId of ['pi-agent', 'pi-web', 'claude-code']) {
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'host-acceptance.mjs'), 'skill-gate', hostId, '--compact'], {
      encoding: 'utf8', shell: false, cwd: ROOT,
    });
    const fromCli = JSON.parse(cli.stdout);
    const fromLib = adjudicateSkillGates(registry, hostId);
    assert.equal(fromCli.decision, fromLib.decision, `${hostId}: CLI decision must match lib`);
    assert.equal(fromCli.parallelAllowed, fromLib.parallelAllowed, `${hostId}: CLI parallelAllowed must match lib`);
    assert.equal(fromCli.parallelScenario.allowed, fromLib.parallelScenario.allowed, `${hostId}: scenario verdict must match`);
  }
});

// -- DS-PAR: the CLI surfaces (package binding, relay) work end to end ------------------------

test('DS-PAR: the CLI binds the lease to a package and relays the task across workspaces', async (t) => {
  const fx = fixture(t);
  const envelopeScript = path.join(ROOT, 'scripts', 'task-envelope.mjs');
  const leaseScript = path.join(ROOT, 'scripts', 'writer-lease.mjs');
  const cli = (script, args, env = {}) => spawnSync(process.execPath, [script, ...args], {
    cwd: fx.root, encoding: 'utf8', shell: false, timeout: 30_000, env: { ...process.env, ...env },
  });
  const body = (script, args, env = {}) => {
    const child = cli(script, args, env);
    let parsed = null;
    try { parsed = JSON.parse(child.stdout); } catch { /* asserted below */ }
    return { child, body: parsed };
  };
  // The lease CLI acquires a package-bound lease and returns the one-time token.
  const acquired = body(leaseScript, ['acquire', '.', 'w-a', '--package-id', 'pkg-a', '--role', 'implementer', '--workspace', 'workspace-a']);
  assert.equal(acquired.body.status, 'PASS', acquired.child.stderr);
  assert.equal(acquired.body.packageId, 'pkg-a');
  const token = acquired.body.token;
  assert.ok(token, 'the acquire result must deliver the one-time token');

  const created = body(envelopeScript, ['create', '.', '--task-id', 't-cli', '--authority-kind', 'current',
    '--authority-ref', 'CURRENT.md', '--authority-revision', 'rev-1', '--expected-revision', BASE,
    '--baseline-head', fx.head, '--authorization-ref', 'auth:manual', '--dispatched-by', 'coordinator',
    '--package-id', 'pkg-a', '--package-roles', 'implementer,reviewer', '--package-issuer', 'coordinator',
    '--package-workspace', 'workspace-a', '--package-expires-at', LATER]);
  assert.equal(created.body.status, 'PASS', created.child.stdout);
  assert.equal(created.child.status, 0);

  const claimed = body(envelopeScript, ['claim', '.', '--task-id', 't-cli', '--attempt', '1',
    '--expected-revision', BASE, '--owner', 'w-a'], { DEEPSTACK_WRITER_TOKEN: token });
  assert.equal(claimed.body.status, 'PASS', claimed.child.stdout);

  const handed = body(envelopeScript, ['handoff', '.', '--task-id', 't-cli', '--attempt', '1',
    '--stop-reason', 'relaying to the second workspace', '--workspace-clean', 'true', '--lease-released', 'true'],
  { DEEPSTACK_WRITER_TOKEN: token });
  assert.equal(handed.body.status, 'PASS', handed.child.stdout);

  const relayed = body(envelopeScript, ['transfer', '.', '--task-id', 't-cli', '--attempt', '1',
    '--to-package-id', 'pkg-b', '--to-workspace', 'workspace-b', '--candidate-head', HEAD_B,
    '--candidate-tree', TREE_B, '--evidence-ref', `check:local@${TREE_B}`,
    '--transfer-ref', 'coordination:relay-1', '--transferred-by', 'w-a'], { DEEPSTACK_WRITER_TOKEN: token });
  assert.equal(relayed.body.status, 'PASS', relayed.child.stdout);
  assert.equal(relayed.body.toPackageId, 'pkg-b');

  const shown = body(envelopeScript, ['show', '.', '--task-id', 't-cli']);
  assert.equal(shown.body.view.transfers.length, 1);
  assert.equal(shown.body.view.binding.packageId, 'pkg-a');
  assert.equal(shown.body.view.integration.granted, false);

  // The relay is refused without the live lease.
  const noLease = body(envelopeScript, ['transfer', '.', '--task-id', 't-cli', '--attempt', '1',
    '--to-package-id', 'pkg-c', '--to-workspace', 'workspace-c', '--candidate-head', HEAD_B,
    '--candidate-tree', TREE_B, '--evidence-ref', `check:local@${TREE_B}`,
    '--transfer-ref', 'coordination:relay-2', '--transferred-by', 'w-a'], { DEEPSTACK_WRITER_TOKEN: '00000000-0000-4000-8000-000000000009' });
  assert.equal(noLease.body.status, 'FAIL');
  assert.equal(noLease.body.reason, 'writer-lease-not-held');
  assert.notEqual(noLease.child.status, 0);

  // A package-bound lease cannot be acquired with a malformed binding.
  const badBinding = body(leaseScript, ['acquire', '.', 'w-b', '--package-id', 'not a package id']);
  assert.equal(badBinding.body.status, 'FAIL');
  assert.equal(badBinding.body.reason, 'invalid-package-id');
});

test('audit: transfer target persists through a later ordinary retry and authority revision persists', async (t) => {
  const fx = fixture(t);
  const { acquireWriter, releaseWriter } = await import(LEASE_URL);
  const env = await import(LIB_URL);
  const id = 'audit-retry';
  assert.equal(env.createTask(fx.root, {...dispatch(id), baselineHeadSha: fx.head, package: pkg()}).status, 'PASS');
  const a = acquireWriter(fx.root, 'w-a', {packageId:'pkg-a', role:'implementer', workspace:'workspace-a'});
  assert.equal(env.claimTask(fx.root,id,{attempt:1,expectedRevision:BASE,owner:'w-a',leaseId:a.id}).status,'PASS');
  assert.equal(env.handoffTask(fx.root,id,{attempt:1,stopReason:'normal relay',workspaceClean:true,leaseReleased:true,leaseId:a.id}).status,'PASS');
  assert.equal(env.recordTransfer(fx.root,id,{attempt:1,toPackageId:'pkg-b',toWorkspace:'workspace-b',candidateHeadSha:HEAD_B,candidateTreeSha:TREE_B,evidenceRefs:[`check:local@${TREE_B}`],transferRef:'coordination:relay-1',transferredBy:'w-a',leaseId:a.id}).status,'PASS');
  assert.equal(releaseWriter(fx.root,a.token).status,'PASS');
  const retry = {expectedRevision:BASE,baselineHeadSha:fx.head,dispatchedBy:'coordinator'};
  assert.equal(env.redispatchTask(fx.root,id,{...retry,authorityRevision:'rev-8'}).status,'PASS');
  const b = acquireWriter(fx.root,'w-b',{packageId:'pkg-b',role:'implementer',workspace:'workspace-b'});
  assert.equal(env.claimTask(fx.root,id,{attempt:2,expectedRevision:BASE,owner:'w-b',leaseId:b.id}).status,'PASS');
  assert.equal(env.completeTask(fx.root,id,{attempt:2,expectedRevision:BASE,candidateHeadSha:HEAD_B,candidateTreeSha:TREE_B,evidenceRefs:[`check:local@${TREE_B}`],resultStatus:'stopped',stopReason:'retry needed',leaseId:b.id}).status,'PASS');
  assert.equal(releaseWriter(fx.root,b.token).status,'PASS');
  assert.equal(env.redispatchTask(fx.root,id,retry).status,'PASS');
  const view = env.showEnvelope(fx.root,id).view;
  const stored = JSON.parse(fs.readFileSync(path.join(fx.root,'.git','deepstack','envelopes',id,'3.dispatched.json'),'utf8'));
  assert.deepEqual({packageId:view.binding.packageId,workspace:view.binding.workspace,source:view.binding.source,transferRef:view.binding.transferRef,authority:stored.authority.revision},{packageId:'pkg-b',workspace:'workspace-b',source:'transfer',transferRef:'coordination:relay-1',authority:'rev-8'});
  const old = acquireWriter(fx.root,'w-a',{packageId:'pkg-a',role:'implementer',workspace:'workspace-a'});
  rejected('old-package',env.claimTask(fx.root,id,{attempt:3,expectedRevision:BASE,owner:'w-a',leaseId:old.id}),'package-mismatch');
  assert.equal(releaseWriter(fx.root,old.token).status,'PASS');
  const next = acquireWriter(fx.root,'w-b',{packageId:'pkg-b',role:'implementer',workspace:'workspace-b'});
  assert.equal(env.claimTask(fx.root,id,{attempt:3,expectedRevision:BASE,owner:'w-b',leaseId:next.id}).status,'PASS');
  assert.equal(releaseWriter(fx.root,next.token).status,'PASS');
});

test('audit: partial task package flags never silently create an unbound task', async (t) => {
  const fx = fixture(t);
  const env = await import(LIB_URL);
  for (const [flag,value,id] of [['--package-workspace','workspace-a','partial-ws'],['--package-expires-at',LATER,'partial-expiry']]) {
    const result = spawnSync(process.execPath,[path.join(ROOT,'scripts','task-envelope.mjs'),'create',fx.root,'--task-id',id,'--authority-kind','current','--authority-ref','CURRENT.md','--authority-revision','rev-7','--expected-revision',BASE,'--baseline-head',fx.head,'--authorization-ref','auth:test','--dispatched-by','coordinator',flag,value],{encoding:'utf8'});
    assert.notEqual(result.status,0,result.stdout+result.stderr);
    assert.notEqual(env.showEnvelope(fx.root,id).status,'PASS');
  }
});

test('audit: deep integration claims fail closed at a public mutation boundary', async (t) => {
  const fx = fixture(t);
  const env = await import(LIB_URL);
  let nested = {integrationRights:'merge'};
  for(let i=0;i<9;i++) nested={nested};
  const result=env.createTask(fx.root,{...dispatch('deep-right'),baselineHeadSha:fx.head,extra:nested});
  assert.equal(result.status,'FAIL',JSON.stringify(result));
});

test('audit: a released writer cannot replay a claim or suspended state', async (t) => {
  const fx=fixture(t);
  const env=await import(LIB_URL);
  const {acquireWriter,releaseWriter}=await import(LEASE_URL);
  const id='replay-audit';
  assert.equal(env.createTask(fx.root,{...dispatch(id),baselineHeadSha:fx.head}).status,'PASS');
  const lease=acquireWriter(fx.root,'w');
  const claim={attempt:1,expectedRevision:BASE,owner:'w',leaseId:lease.id};
  assert.equal(env.claimTask(fx.root,id,claim).status,'PASS');
  assert.equal(releaseWriter(fx.root,lease.token).status,'PASS');
  assert.equal(env.claimTask(fx.root,id,claim).status,'FAIL');
});

test('audit: Git environment cannot redirect a writer or envelope into a foreign repository', async (t) => {
  const fx=fixture(t), foreign=fixture(t);
  const env=await import(LIB_URL);
  const {acquireWriter,releaseWriter}=await import(LEASE_URL);
  const prior={GIT_DIR:process.env.GIT_DIR,GIT_WORK_TREE:process.env.GIT_WORK_TREE};
  process.env.GIT_DIR=path.join(foreign.root,'.git');
  process.env.GIT_WORK_TREE=foreign.root;
  try {
    const lease=acquireWriter(fx.root,'audit');
    assert.equal(lease.status,'PASS');
    assert.equal(env.createTask(fx.root,{...dispatch('git-env'),baselineHeadSha:fx.head}).status,'PASS');
    assert.equal(fs.existsSync(path.join(foreign.root,'.git','deepstack')),false);
    assert.equal(fs.existsSync(path.join(fx.root,'.git','deepstack','writer.lock')),true);
    assert.equal(fs.existsSync(path.join(fx.root,'.git','deepstack','envelopes','git-env','task.json')),true);
    assert.equal(releaseWriter(fx.root,lease.token).status,'PASS');
  } finally {
    for(const [key,value] of Object.entries(prior)) {if(value===undefined) delete process.env[key]; else process.env[key]=value;}
  }
});

test('audit: unknown writer CLI flag must not become the owner', async (t) => {
  const fx=fixture(t);
  const result=spawnSync(process.execPath,[path.join(ROOT,'scripts','writer-lease.mjs'),'acquire',fx.root,'--unknown-flag','not-an-owner'],{encoding:'utf8'});
  assert.notEqual(result.status,0,'unknown flag must not acquire a lease');
  assert.equal(fs.existsSync(path.join(fx.root,'.git','deepstack','writer.lock')),false);
});
