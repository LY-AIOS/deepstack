import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// DS-03 acceptance across both SCM workflows: a trusted start baseline, a candidate tree, and
// policy-change detection must hold for main-only (direct commits, parent baseline) and for
// branch-pr (feature branch, merge-base baseline). Everything runs offline against a local bare
// remote — GitHub is not required for the baseline protocol itself.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVIEW = path.join(ROOT, 'scripts', 'review-evidence.mjs');
const SCM = path.join(ROOT, 'scripts', 'scm-workflow.mjs');

function git(cwd, args) {
  const child = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, timeout: 15_000 });
  assert.equal(child.status, 0, `git ${args.join(' ')} failed: ${child.stderr}`);
  return child.stdout.trim();
}

function configFor(mode) {
  return JSON.stringify({
    git: mode === 'main-only'
      ? { workflow: 'main-only', baseBranch: 'main', remote: 'origin', writerPolicy: 'local' }
      : { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin' },
    verification: {
      requiredWorkflows: ['conformance'],
      requiredLocalChecks: [{ component: 'project-verify', category: 'all' }],
    },
  }, null, 2);
}

function fixture(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `deepstack-${mode}-`));
  const bare = path.join(path.dirname(root), `${path.basename(root)}-remote.git`);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    fs.rmSync(bare, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  fs.writeFileSync(path.join(root, 'deepstack.config.json'), `${configFor(mode)}\n`);
  // CI runners may default to master; the fixtures bind to main explicitly.
  git(root, ['-c', 'init.defaultBranch=main', 'init']);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'base']);
  spawnSync('git', ['init', '--bare', bare], { encoding: 'utf8', shell: false, timeout: 15_000 });
  git(root, ['remote', 'add', 'origin', bare]);
  git(root, ['push', 'origin', 'main']);
  return { root, bare, base: git(root, ['rev-parse', 'HEAD']) };
}

function commitFile(root, file, content, message) {
  fs.writeFileSync(path.join(root, file), content);
  git(root, ['add', file]);
  git(root, ['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

function review(root, sha) {
  const child = spawnSync(process.execPath, [REVIEW, root, sha], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { child, body: JSON.parse(child.stdout || '{}') };
}

function workflowCheck(root) {
  // The repo declares its workflow in deepstack.config.json; overriding is refused by design.
  const child = spawnSync(process.execPath, [SCM, 'check', root, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 60_000,
  });
  return { child, body: JSON.parse(child.stdout || '{}') };
}

test('main-only: parent on the default branch is the trusted baseline and policy weakening blocks', (t) => {
  const fx = fixture(t, 'main-only');
  // The main-only flow is head == remote default branch: push the clean candidate, then review it.
  const candidate = commitFile(fx.root, 'feature.txt', 'clean change\n', 'clean');
  git(fx.root, ['push', 'origin', 'main']);
  const verdict = review(fx.root, candidate);
  assert.equal(verdict.body.status, 'INCOMPLETE', `expected offline INCOMPLETE: ${JSON.stringify(verdict.body).slice(0, 400)}`);
  assert.equal(verdict.body.policyAudit?.baselineChecked, true, 'baseline policy must be checked');
  assert.equal(verdict.body.baselineSource, 'parent-on-default-branch');
  assert.equal(verdict.body.baselineRef, fx.base, 'baseline must be the pushed base commit');
  assert.ok(verdict.body.reasons.includes('exact-sha-ci-not-passing'), 'no CI evidence offline');
  assert.equal(verdict.body.restrictedLocalMode, true, 'local bare remote is honestly flagged');
  assert.equal(verdict.body.ci.status, 'UNKNOWN', 'CI stays UNKNOWN without GitHub');
  assert.equal(verdict.body.source, 'git-commit+committed-config+reachable-remote(ci-unknown)');

  // Structurally invalid policies are refused outright (required-verification-policy-missing);
  // a VALID policy that silently drops a required workflow must reach the weakening detector.
  // With head == remote default branch the workflow check passes; a topic branch is a violation.
  const cleanCheck = workflowCheck(fx.root);
  assert.equal(cleanCheck.body.status, 'PASS', `main on remote must pass: ${JSON.stringify(cleanCheck.body).slice(0, 300)}`);
  git(fx.root, ['checkout', '-b', 'feature/x']);
  const branchCheck = workflowCheck(fx.root);
  assert.equal(branchCheck.body.status, 'FAIL');
  assert.ok(branchCheck.body.reasons.includes('main-only-branch-violation'));
  git(fx.root, ['checkout', 'main']);

  const weakened = commitFile(fx.root, 'deepstack.config.json', `${JSON.stringify({
    git: { workflow: 'main-only', baseBranch: 'main', remote: 'origin', writerPolicy: 'local' },
    verification: { requiredWorkflows: ['lighter-check'], requiredLocalChecks: [{ component: 'project-verify', category: 'all' }] },
  }, null, 2)}\n`, 'swap required workflow');
  const blocked = review(fx.root, weakened);
  assert.equal(blocked.body.status, 'BLOCKED', `expected BLOCKED: ${JSON.stringify(blocked.body).slice(0, 400)}`);
  assert.ok(blocked.body.reasons.includes('verification-policy-weakened'));
  assert.ok(blocked.body.reasons.includes('acceptance-criteria-modified'));
});

test('branch-pr: merge-base with the remote default branch is the trusted baseline', (t) => {
  const fx = fixture(t, 'branch-pr');
  git(fx.root, ['checkout', '-b', 'feature/1']);
  const candidate = commitFile(fx.root, 'feature.txt', 'clean branch change\n', 'clean on branch');
  git(fx.root, ['push', 'origin', 'feature/1']);
  const verdict = review(fx.root, candidate);
  assert.equal(verdict.body.status, 'INCOMPLETE', `expected offline INCOMPLETE: ${JSON.stringify(verdict.body).slice(0, 400)}`);
  assert.equal(verdict.body.policyAudit?.baselineChecked, true, 'baseline policy must be checked');
  assert.match(verdict.body.baselineSource, /^merge-base\(main@remote\)$/);
  assert.equal(verdict.body.baselineRef, fx.base, 'merge-base must be the pushed base commit');
  assert.ok(verdict.body.reasons.includes('exact-sha-ci-not-passing'));

  const weakened = commitFile(fx.root, 'deepstack.config.json', `${JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin' },
    verification: { requiredWorkflows: ['conformance'], requiredLocalChecks: [] },
  }, null, 2)}\n`, 'drop local checks');
  const blocked = review(fx.root, weakened);
  assert.equal(blocked.body.status, 'BLOCKED', `expected BLOCKED: ${JSON.stringify(blocked.body).slice(0, 400)}`);
  assert.ok(blocked.body.reasons.includes('verification-policy-weakened'));

  const branchCheck = workflowCheck(fx.root);
  assert.equal(branchCheck.body.status, 'PASS', `pushed feature branch must pass: ${JSON.stringify(branchCheck.body).slice(0, 300)}`);
});
