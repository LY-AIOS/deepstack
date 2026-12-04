import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectWorkflow, issuePreflight, verifyPreflight, checkPush, loadWorkflowConfig } from '../lib/scm-workflow.mjs';
import { acquireWriter, inspectWriter, breakWriter } from '../lib/writer-lease.mjs';
import { canonicalPath } from '../lib/path-utils.mjs';

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-scm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(root, 'init', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), 'first\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'first');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'main');
  return { root, repo, remote };
}
const main = { workflow: 'main-only', baseBranch: 'main' };
const pr = { workflow: 'branch-pr', baseBranch: 'main' };

test('main-only clean synchronized main passes', (t) => {
  const { repo } = fixture(t);
  const result = inspectWorkflow(repo, main);
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(result.branch, 'main');
});
test('main-only rejects non-main while branch-pr accepts tracked feature branch', (t) => {
  const { repo } = fixture(t);
  git(repo, 'switch', '-c', 'feature/one');
  git(repo, 'push', '-u', 'origin', 'feature/one');
  assert.equal(inspectWorkflow(repo, main).status, 'FAIL');
  assert.equal(inspectWorkflow(repo, pr).status, 'PASS');
});
test('detached HEAD, dirty and ahead are not admitted', (t) => {
  const { repo } = fixture(t);
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty');
  assert.equal(inspectWorkflow(repo, main).status, 'FAIL');
  fs.unlinkSync(path.join(repo, 'dirty.txt'));
  fs.appendFileSync(path.join(repo, 'README.md'), 'ahead\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'ahead');
  assert.equal(inspectWorkflow(repo, main).status, 'FAIL');
  git(repo, 'switch', '--detach');
  assert.equal(inspectWorkflow(repo, main).status, 'FAIL');
});
test('missing origin is UNKNOWN and cannot issue a passing stamp', (t) => {
  const { repo } = fixture(t);
  git(repo, 'remote', 'remove', 'origin');
  assert.equal(inspectWorkflow(repo, main).status, 'UNKNOWN');
  assert.equal(issuePreflight(repo, main).status, 'UNKNOWN');
  assert.equal(verifyPreflight(repo, main).status, 'FAIL');
});
test('preflight success becomes invalid when content or flags are altered', (t) => {
  const { repo } = fixture(t);
  const lease = acquireWriter(repo, 'test-agent');
  assert.equal(lease.status, 'PASS');
  const opts = { writerToken: lease.token };
  // UNKNOWN means "could not determine" (a slow machine, a git timeout) — it is not a contract
  // violation, so a transient UNKNOWN is retried once before the assertion below decides.
  const expectStatus = (fn, expected, label) => {
    const first = fn().status;
    if (first === 'UNKNOWN') {
      const second = fn().status;
      assert.notEqual(second, 'UNKNOWN', `${label}: still UNKNOWN after a retry`);
      assert.equal(second, expected);
      return;
    }
    assert.equal(first, expected, label);
  };
  expectStatus(() => issuePreflight(repo, main, opts), 'PASS', 'issuePreflight');
  expectStatus(() => verifyPreflight(repo, main, opts), 'PASS', 'verifyPreflight');
  const file = path.join(repo, '.git', 'deepstack', 'preflight.json');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  payload.guardOk = false;
  fs.writeFileSync(file, JSON.stringify(payload));
  assert.equal(verifyPreflight(repo, main, opts).status, 'FAIL');
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');
  fs.appendFileSync(path.join(repo, 'README.md'), 'changed\n');
  assert.equal(verifyPreflight(repo, main, opts).status, 'FAIL');
});
test('invalid config never silently defaults to an allowed workflow', (t) => {
  const { repo } = fixture(t);
  assert.equal(inspectWorkflow(repo, { workflow: 'unknown' }).status, 'FAIL');
});

test('main-only preflight requires writer ownership', (t) => {
  const { repo } = fixture(t);
  assert.equal(issuePreflight(repo, main).status, 'UNKNOWN');
  const a = acquireWriter(repo, 'one-agent');
  assert.equal(issuePreflight(repo, main, { writerToken: a.token }).status, 'PASS');
  assert.equal(verifyPreflight(repo, main, { writerToken: 'wrong' }).status, 'FAIL');
});

test('push check accepts descendant commit while origin baseline stays unchanged', (t) => {
  const { repo } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');
  fs.appendFileSync(path.join(repo, 'README.md'), 'local-next\n');
  assert.equal(checkPush(repo, main, opts).status, 'FAIL'); // dirty stage
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'local-next');
  assert.equal(checkPush(repo, main, opts).status, 'PASS');
  assert.equal(checkPush(repo, main, { writerToken: 'invalid' }).status, 'FAIL');
});
test('push check detects remote main changed after preflight', (t) => {
  const { repo, root, remote } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  assert.equal(issuePreflight(repo, main, { writerToken: a.token }).status, 'PASS');
  const other = path.join(root, 'other');
  git(root, 'clone', remote, other);
  git(other, 'config', 'user.email', 'fixture@example.test');
  git(other, 'config', 'user.name', 'fixture');
  fs.appendFileSync(path.join(other, 'README.md'), 'remote advanced\n');
  git(other, 'add', 'README.md');
  git(other, 'commit', '-m', 'another writer');
  git(other, 'push', 'origin', 'main');
  assert.equal(checkPush(repo, main, { writerToken: a.token }).status, 'FAIL');
});

test('main-only mode cannot silently accept a non-main base branch', (t) => {
  const { repo } = fixture(t);
  assert.equal(inspectWorkflow(repo, { workflow: 'main-only', baseBranch: 'develop' }).status, 'FAIL');
});

test('push check rejects expired preflight stamp', (t) => {
  const { repo } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');
  const stampFile = path.join(repo, '.git', 'deepstack', 'preflight.json');
  const payload = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  payload.issuedAt = Date.now() - 120_000;
  payload.expiresAt = Date.now() - 1_000;
  fs.writeFileSync(stampFile, JSON.stringify(payload));
  const res = checkPush(repo, main, opts);
  assert.equal(res.status, 'FAIL');
  assert.ok(res.reasons.includes('preflight-expired'), JSON.stringify(res));
});

test('subdirectory invocation loads workflow config and passes push-check without repository-mismatch', (t) => {
  const { repo } = fixture(t);
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ git: main }));
  const sub = path.join(repo, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'index.js'), 'console.log(1);\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'add config and sub');
  git(repo, 'push', 'origin', 'main');

  assert.deepEqual(loadWorkflowConfig(sub), main);
  assert.equal(inspectWorkflow(sub, main).status, 'PASS');

  const a = acquireWriter(sub, 'sub-agent');
  assert.equal(a.status, 'PASS');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(sub, main, opts).status, 'PASS');

  fs.appendFileSync(path.join(sub, 'index.js'), 'console.log(2);\n');
  git(repo, 'add', 'packages/app/index.js');
  git(repo, 'commit', '-m', 'sub change');
  const pushRes = checkPush(sub, main, opts);
  assert.equal(pushRes.status, 'PASS', JSON.stringify(pushRes));
});

test('a broken lease invalidates the old writer and a new writer cannot reuse the old preflight stamp', (t) => {
  const { repo } = fixture(t);
  const a = acquireWriter(repo, 'agent-A');
  assert.equal(issuePreflight(repo, main, { writerToken: a.token }).status, 'PASS');
  // Human-confirmed takeover: A's lease is removed by its inspected id, B acquires a fresh lease.
  const observed = inspectWriter(repo).id;
  assert.equal(breakWriter(repo, { force: true, reason: 'confirmed dead agent', expectId: observed }).broken, true);
  const b = acquireWriter(repo, 'agent-B');
  assert.equal(b.status, 'PASS');
  assert.equal(verifyPreflight(repo, main, { writerToken: a.token }).status, 'FAIL');
  assert.equal(checkPush(repo, main, { writerToken: a.token }).status, 'FAIL');
  // The stamp still carries A's token digest, so B must issue its own preflight.
  assert.equal(checkPush(repo, main, { writerToken: b.token }).status, 'FAIL');
  assert.equal(issuePreflight(repo, main, { writerToken: b.token }).status, 'PASS');
  assert.equal(checkPush(repo, main, { writerToken: b.token }).status, 'PASS');
});

test('pre-push contract blocks non-current branch, wrong remote, multi-ref, tag, deletion, remote drift, and branch-pr main push', (t) => {
  const { repo, root, remote } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');

  const baseHead = git(repo, 'rev-parse', 'HEAD');
  fs.appendFileSync(path.join(repo, 'README.md'), 'commit-2\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'commit-2');
  const newHead = git(repo, 'rev-parse', 'HEAD');

  // Create another branch with its own commit and a tag
  git(repo, 'branch', 'other', newHead);
  git(repo, 'tag', 'v0.3.6-rc1', newHead);

  // Add second remote
  const remote2 = path.join(root, 'upstream.git');
  git(root, 'init', '--bare', '-b', 'main', remote2);
  git(repo, 'remote', 'add', 'upstream', remote2);

  // Valid main-only push passes
  const validLine = `refs/heads/main ${newHead} refs/heads/main ${baseHead}\n`;
  const okPush = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: validLine,
  });
  assert.equal(okPush.status, 'PASS', JSON.stringify(okPush));

  // Non-current branch push (pushing refs/heads/other while on main)
  const nonCurrent = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/heads/other ${newHead} refs/heads/main ${baseHead}\n`,
  });
  assert.equal(nonCurrent.status, 'FAIL');
  assert.ok(nonCurrent.reasons.includes('non-current-branch-push'), JSON.stringify(nonCurrent));

  // Different remote name or URL
  const wrongRemoteName = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'upstream',
    pushRemoteUrl: remote2,
    prePushStdin: validLine,
  });
  assert.equal(wrongRemoteName.status, 'FAIL');
  assert.ok(wrongRemoteName.reasons.includes('remote-mismatch'), JSON.stringify(wrongRemoteName));

  const wrongRemoteUrl = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote2,
    prePushStdin: validLine,
  });
  assert.equal(wrongRemoteUrl.status, 'FAIL');
  assert.ok(wrongRemoteUrl.reasons.includes('remote-mismatch'), JSON.stringify(wrongRemoteUrl));

  // Multi-ref push
  const multiRef = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `${validLine}refs/heads/other ${newHead} refs/heads/other ${'0'.repeat(40)}\n`,
  });
  assert.equal(multiRef.status, 'FAIL');
  assert.ok(multiRef.reasons.includes('multi-ref-push-blocked'), JSON.stringify(multiRef));

  // Tag push
  const tagPush = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/tags/v0.3.6-rc1 ${newHead} refs/tags/v0.3.6-rc1 ${'0'.repeat(40)}\n`,
  });
  assert.equal(tagPush.status, 'FAIL');
  assert.ok(tagPush.reasons.includes('tag-push-blocked'), JSON.stringify(tagPush));

  // Ref deletion
  const delPush = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `(delete) ${'0'.repeat(40)} refs/heads/main ${baseHead}\n`,
  });
  assert.equal(delPush.status, 'FAIL');
  assert.ok(delPush.reasons.includes('ref-deletion-blocked'), JSON.stringify(delPush));

  // Stale remoteOid in stdin even before live check
  const staleRemoteOid = checkPush(repo, main, {
    ...opts,
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/heads/main ${newHead} refs/heads/main ${'f'.repeat(40)}\n`,
  });
  assert.equal(staleRemoteOid.status, 'FAIL');
  assert.ok(staleRemoteOid.reasons.includes('remote-advanced-since-preflight'), JSON.stringify(staleRemoteOid));
});

test('branch-pr blocks direct push to baseBranch main while allowing tracked feature branch push', (t) => {
  const { repo, remote } = fixture(t);
  assert.equal(issuePreflight(repo, pr).status, 'PASS');
  const baseHead = git(repo, 'rev-parse', 'HEAD');
  fs.appendFileSync(path.join(repo, 'README.md'), 'direct-main\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'direct-main');
  const mainHead = git(repo, 'rev-parse', 'HEAD');

  const blockedDirectMain = checkPush(repo, pr, {
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/heads/main ${mainHead} refs/heads/main ${baseHead}\n`,
  });
  assert.equal(blockedDirectMain.status, 'FAIL');
  assert.ok(
    blockedDirectMain.reasons.includes('branch-pr-base-branch-push-blocked'),
    JSON.stringify(blockedDirectMain),
  );

  // Switch to tracked feature branch and verify branch-pr push passes
  git(repo, 'reset', '--hard', baseHead);
  git(repo, 'switch', '-c', 'feature/two');
  git(repo, 'push', '-u', 'origin', 'feature/two');
  assert.equal(issuePreflight(repo, pr).status, 'PASS');
  const featBase = git(repo, 'rev-parse', 'HEAD');
  fs.appendFileSync(path.join(repo, 'README.md'), 'feat-change\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'feat-change');
  const featHead = git(repo, 'rev-parse', 'HEAD');

  const okFeaturePush = checkPush(repo, pr, {
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/heads/feature/two ${featHead} refs/heads/feature/two ${featBase}\n`,
  });
  assert.equal(okFeaturePush.status, 'PASS', JSON.stringify(okFeaturePush));

  // Even on feature branch, pushing targeting refs/heads/main is blocked
  const sneakyMainTarget = checkPush(repo, pr, {
    prePush: true,
    pushRemoteName: 'origin',
    pushRemoteUrl: remote,
    prePushStdin: `refs/heads/feature/two ${featHead} refs/heads/main ${baseHead}\n`,
  });
  assert.equal(sneakyMainTarget.status, 'FAIL');
  assert.ok(
    sneakyMainTarget.reasons.includes('branch-pr-base-branch-push-blocked'),
    JSON.stringify(sneakyMainTarget),
  );
});

test('a decoy ref that ends with the base ref cannot fake a synchronized remote', (t) => {
  const { repo, root, remote } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  const preflightHead = git(repo, 'rev-parse', 'HEAD');
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');
  const other = path.join(root, 'other');
  git(root, 'clone', remote, other);
  git(other, 'config', 'user.email', 'fixture@example.test');
  git(other, 'config', 'user.name', 'fixture');
  fs.appendFileSync(path.join(other, 'README.md'), 'remote advanced\n');
  git(other, 'add', 'README.md');
  git(other, 'commit', '-m', 'remote advanced');
  git(other, 'push', 'origin', 'main');
  // Decoy: a longer ref that ends with refs/heads/main and sorts before it.
  git(other, 'push', 'origin', `${preflightHead}:refs/heads/a/refs/heads/main`);
  const inspected = inspectWorkflow(repo, main);
  assert.equal(inspected.status, 'FAIL', JSON.stringify(inspected));
  assert.ok(
    inspected.reasons.includes('remote-ref-ambiguous') || inspected.reasons.includes('remote-head-diverged'),
    JSON.stringify(inspected),
  );
  const pushed = checkPush(repo, main, opts);
  assert.equal(pushed.status, 'FAIL', JSON.stringify(pushed));
});
test('a skip-worktree edit of the project config cannot swap in a weaker writer policy', (t) => {
  const { repo } = fixture(t);
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ git: main }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'config');
  git(repo, 'push', 'origin', 'main');
  assert.equal(issuePreflight(repo, main).status, 'UNKNOWN'); // writerPolicy local needs a lease
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ git: { ...main, writerPolicy: 'none' } }));
  git(repo, 'update-index', '--skip-worktree', 'deepstack.config.json');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const inspected = inspectWorkflow(repo, main);
  assert.equal(inspected.status, 'FAIL', JSON.stringify(inspected));
  assert.ok(inspected.reasons.includes('config-differs-from-head'), JSON.stringify(inspected));
  assert.equal(issuePreflight(repo, main).status, 'FAIL');
  assert.equal(checkPush(repo, main, {}).status, 'FAIL');
  // An uncommitted config is refused for the same reason.
  git(repo, 'update-index', '--no-skip-worktree', 'deepstack.config.json');
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ git: { ...main, writerPolicy: 'none' } }));
  assert.ok(inspectWorkflow(repo, main).reasons.includes('config-differs-from-head'));
});
test('changing the push URL invalidates the preflight even when the SHA matches', (t) => {
  const { repo, root, remote } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(repo, main, opts).status, 'PASS');
  const mirror = path.join(root, 'mirror.git');
  git(root, 'clone', '--bare', remote, mirror);
  git(repo, 'remote', 'set-url', 'origin', mirror);
  assert.equal(inspectWorkflow(repo, main).status, 'PASS');
  const pushed = checkPush(repo, main, opts);
  assert.equal(pushed.status, 'FAIL', JSON.stringify(pushed));
  assert.ok(pushed.reasons.includes('remote-url-changed-since-preflight'), JSON.stringify(pushed));
  assert.equal(verifyPreflight(repo, main, opts).status, 'FAIL');
});
test('branch-pr issues preflight for a new branch and keeps working after the first push', (t) => {
  const { repo } = fixture(t);
  git(repo, 'switch', '-c', 'feature/new');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feature');
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  const inspected = inspectWorkflow(repo, pr);
  assert.equal(inspected.status, 'PASS', JSON.stringify(inspected));
  assert.equal(inspected.remoteSha, null);
  assert.ok(inspected.baseRemoteSha, JSON.stringify(inspected));
  assert.equal(issuePreflight(repo, pr, opts).status, 'PASS');
  const head = git(repo, 'rev-parse', 'HEAD');
  const firstPush = checkPush(repo, pr, {
    ...opts, pushRemoteName: 'origin',
    prePushStdin: `refs/heads/feature/new ${head} refs/heads/feature/new ${'0'.repeat(40)}\n`,
  });
  assert.equal(firstPush.status, 'PASS', JSON.stringify(firstPush));
  git(repo, 'push', 'origin', 'feature/new');
  assert.equal(inspectWorkflow(repo, pr).status, 'PASS');
  assert.equal(issuePreflight(repo, pr, opts).status, 'PASS');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'y\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'more');
  const head2 = git(repo, 'rev-parse', 'HEAD');
  const secondPush = checkPush(repo, pr, {
    ...opts, pushRemoteName: 'origin',
    prePushStdin: `refs/heads/feature/new ${head2} refs/heads/feature/new ${head}\n`,
  });
  assert.equal(secondPush.status, 'PASS', JSON.stringify(secondPush));
});
test('a new-branch preflight is invalidated when the base branch remote advances', (t) => {
  const { repo, root, remote } = fixture(t);
  git(repo, 'switch', '-c', 'feature/base-drift');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feature');
  const a = acquireWriter(repo, 'one-agent');
  const opts = { writerToken: a.token };
  assert.equal(issuePreflight(repo, pr, opts).status, 'PASS');
  const other = path.join(root, 'other');
  git(root, 'clone', remote, other);
  git(other, 'config', 'user.email', 'fixture@example.test');
  git(other, 'config', 'user.name', 'fixture');
  fs.appendFileSync(path.join(other, 'README.md'), 'main advanced\n');
  git(other, 'add', 'README.md');
  git(other, 'commit', '-m', 'main advanced');
  git(other, 'push', 'origin', 'main');
  const head = git(repo, 'rev-parse', 'HEAD');
  const pushed = checkPush(repo, pr, {
    ...opts, pushRemoteName: 'origin',
    prePushStdin: `refs/heads/feature/base-drift ${head} refs/heads/feature/base-drift ${'0'.repeat(40)}\n`,
  });
  assert.equal(pushed.status, 'FAIL', JSON.stringify(pushed));
  assert.ok(pushed.reasons.includes('base-remote-advanced-since-preflight'), JSON.stringify(pushed));
});

test('audit: SCM inspection stays in the requested worktree despite inherited Git env', (t) => {
  const target=fixture(t), foreign=fixture(t);
  git(foreign.repo,'switch','-c','other');
  const prior={GIT_DIR:process.env.GIT_DIR,GIT_WORK_TREE:process.env.GIT_WORK_TREE};
  process.env.GIT_DIR=path.join(foreign.repo,'.git');
  process.env.GIT_WORK_TREE=foreign.repo;
  try {
    const inspected=inspectWorkflow(target.repo,main);
    assert.equal(inspected.repo,canonicalPath(target.repo));
    assert.equal(inspected.branch,'main');
    assert.equal(inspected.status,'PASS');
  } finally {for(const [k,v] of Object.entries(prior)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});
