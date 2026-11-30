import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The CLI needs a real Git history and a `gh` binary. A PATH stub keeps the test offline and hermetic.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'review-evidence.mjs');
const posixOnly = process.platform === 'win32';

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function fixture(t, { localChecks = [{ component: 'backend', category: 'test' }] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-review-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'fixture');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  write('deepstack.config.json', JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: 'none' },
    verification: { requiredWorkflows: ['validate'], requiredLocalChecks: localChecks },
  }));
  write('README.md', 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c1: baseline with local checks');
  // Feature branch: main stays at c1, so the merge-base is the real review baseline.
  git(repo, 'switch', '-q', '-c', 'feature/review');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const gh = path.join(bin, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
  "repo view") case "$*" in *defaultBranchRef*) echo "main" ;; *) echo "fixture/repo" ;; esac ;;
  "run list") echo '[{"databaseId":1,"workflowName":"validate","workflowDatabaseId":10,"status":"completed","conclusion":"success","headSha":"'"$SHA"'","event":"push","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:01:00Z","attempt":1}]' ;;
  "api repos/fixture/repo/actions/workflows") echo '[{"id":10,"path":".github/workflows/validate.yml"}]' ;;
  "run view") echo '{"jobs":[{"name":"validate","status":"completed","conclusion":"success"}],"attempt":1,"updatedAt":"2026-01-01T00:01:00Z","workflowDatabaseId":10}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  return { dir, repo, bin, write };
}

function run(repo, bin, sha, ...args) {
  const result = spawnSync(process.execPath, [script, repo, sha, ...args], {
    cwd: repo, encoding: 'utf8', shell: false,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SHA: sha },
  });
  let out = null;
  try { out = JSON.parse(result.stdout); } catch { /* keep null */ }
  return { code: result.status, out, stderr: result.stderr };
}

test('the baseline is the merge-base with the base branch, so a weakened gate cannot be laundered by a later commit', { skip: posixOnly }, (t) => {
  const { repo, bin, write } = fixture(t);
  // c2 weakens the verification policy.
  write('deepstack.config.json', JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: 'none' },
    verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: drop local checks');
  const weakened = git(repo, 'rev-parse', 'HEAD');
  // c3 is an unrelated commit on top of the weakened policy.
  write('docs/note.md', 'unrelated\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c3: unrelated');
  const head = git(repo, 'rev-parse', 'HEAD');

  const laundering = run(repo, bin, head);
  assert.equal(laundering.code, 1, JSON.stringify(laundering.out));
  assert.equal(laundering.out.status, 'BLOCKED');
  assert.ok(laundering.out.reasons.includes('verification-policy-weakened'), JSON.stringify(laundering.out));
  assert.ok(laundering.out.reasons.includes('acceptance-criteria-modified'));
  assert.equal(laundering.out.checksTrust, 'not-collected');

  // Reviewing c2 itself with an explicit ancestor base is likewise blocked.
  const direct = run(repo, bin, weakened, '--base', 'main');
  assert.equal(direct.out.status, 'BLOCKED');

  // A base that is not an ancestor, or is the commit itself, is rejected before any comparison.
  const notAncestor = run(repo, bin, weakened, '--base', head);
  assert.equal(notAncestor.code, 2);
  assert.equal(notAncestor.out.reason, 'base-ref-not-ancestor');
  const selfBase = run(repo, bin, weakened, '--base', weakened);
  assert.equal(selfBase.code, 2);
  assert.equal(selfBase.out.reason, 'base-ref-must-precede-commit');

  // Option injection is not accepted as a ref and cannot write files.
  const injected = run(repo, bin, weakened, '--base', `--output=${path.join(repo, 'x')}`);
  assert.equal(injected.code, 2);
  assert.equal(fs.existsSync(path.join(repo, 'x')), false);
});
test('an unrelated change on top of the baseline is review-ready', { skip: posixOnly }, (t) => {
  const { repo, bin, write } = fixture(t, { localChecks: [] });
  write('src/app.mjs', 'export const value = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: feature');
  const head = git(repo, 'rev-parse', 'HEAD');
  const result = run(repo, bin, head);
  assert.equal(result.code, 0, JSON.stringify(result.out));
  assert.equal(result.out.status, 'READY_FOR_HUMAN_REVIEW');
  assert.equal(result.out.ownerVerdict, 'WAIT_HUMAN');
  assert.equal(result.out.baselineRef, git(repo, 'rev-parse', 'main'));
  assert.deepEqual(result.out.changedFiles, ['src/app.mjs']);
  assert.deepEqual(result.out.policyAudit.modifiedAcceptanceFiles, []);
});

test('a commit cannot pick its own baseline by rewriting git.baseBranch', { skip: posixOnly }, (t) => {
  const { repo, bin, write } = fixture(t);
  // c2 weakens the policy and points git.baseBranch at the branch under review.
  write('deepstack.config.json', JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'feature/review', remote: 'origin', writerPolicy: 'none' },
    verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: weaken and self-baseline');
  write('docs/note.md', 'unrelated\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c3: unrelated');
  const head = git(repo, 'rev-parse', 'HEAD');
  const result = run(repo, bin, head);
  assert.equal(result.code, 1, JSON.stringify(result.out));
  assert.equal(result.out.status, 'BLOCKED');
  assert.ok(result.out.reasons.includes('verification-policy-weakened'), JSON.stringify(result.out));
  assert.ok(result.out.warnings.some((w) => w.startsWith('committed-base-branch-ignored')), JSON.stringify(result.out.warnings));
  assert.equal(result.out.baselineSource, 'merge-base(main)');
});
test('a shallow clone without ---base is blocked instead of guessing a parent', { skip: posixOnly }, (t) => {
  const { dir, repo, bin, write } = fixture(t);
  write('src/app.mjs', 'export const value = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: feature');
  const head = git(repo, 'rev-parse', 'HEAD');
  const shallow = path.join(dir, 'shallow');
  const clone = spawnSync('git', ['clone', '--depth', '1', `file://${repo}`, shallow], { encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  const result = run(shallow, bin, head);
  assert.equal(result.code, 1, JSON.stringify(result.out));
  assert.equal(result.out.reason, 'baseline-unavailable-provide---base');
});
