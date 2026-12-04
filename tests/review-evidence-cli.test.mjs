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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const remote = path.join(dir, 'remote.git');
  spawnSync('git', ['init', '--bare', '-q', '-b', 'main', remote], { encoding: 'utf8' });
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
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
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
  try { out = JSON.parse(result.stdout); } catch { out = { __unparsed: `${result.stdout.slice(0, 300)} | STDERR: ${result.stderr.slice(0, 300)}` }; }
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
  assert.equal(laundering.code, 1, `${JSON.stringify(laundering.out)} STDERR=${laundering.stderr}`);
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
  assert.equal(result.out.baselineSource, 'merge-base(main@remote)');
  assert.equal(result.out.baseBranch, 'main');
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
  // A shallow clone cannot prove the baseline: it either lacks the remote-tracking ref or the
  // merge-base, and both paths are fail-closed with a fetch/--base instruction.
  assert.ok(
    ['default-branch-ref-out-of-sync', 'baseline-unavailable-provide---base'].includes(result.out.reason),
    JSON.stringify(result.out),
  );
});

test('moving the local default-branch ref cannot launder policy weakening', { skip: posixOnly }, (t) => {
  const { repo, bin, write } = fixture(t);
  write('deepstack.config.json', JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: 'none' },
    verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
  }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: weaken');
  const weak = git(repo, 'rev-parse', 'HEAD');
  write('docs/note.md', 'unrelated\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c3: unrelated');
  const head = git(repo, 'rev-parse', 'HEAD');
  // The baseline comes from the remote default branch, so a moved local ref is irrelevant.
  git(repo, 'branch', '-f', 'main', weak);
  const result = run(repo, bin, head);
  assert.equal(result.code, 1, JSON.stringify(result.out));
  assert.ok(result.out.reasons.includes('verification-policy-weakened'), JSON.stringify(result.out));
  assert.equal(result.out.baselineRef, git(repo, 'rev-parse', 'origin/main'));
});
test('a stale remote-tracking default ref is blocked instead of silently used', { skip: posixOnly }, (t) => {
  const { repo, bin, write, dir } = fixture(t);
  write('src/app.mjs', 'export const value = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c2: feature');
  const head = git(repo, 'rev-parse', 'HEAD');
  // Remote advances, but the local remote-tracking ref is not fetched.
  const other = path.join(dir, 'other');
  spawnSync('git', ['clone', '-q', path.join(dir, 'remote.git'), other], { encoding: 'utf8' });
  spawnSync('git', ['-C', other, 'config', 'user.email', 'fixture@example.test'], { encoding: 'utf8' });
  spawnSync('git', ['-C', other, 'config', 'user.name', 'fixture'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(other, 'README.md'), 'remote advanced\n');
  spawnSync('git', ['-C', other, 'add', '-A'], { encoding: 'utf8' });
  spawnSync('git', ['-C', other, 'commit', '-q', '-m', 'remote advance'], { encoding: 'utf8' });
  spawnSync('git', ['-C', other, 'push', 'origin', 'main'], { encoding: 'utf8' });
  const result = run(repo, bin, head);
  assert.equal(result.code, 1, JSON.stringify(result.out));
  assert.equal(result.out.reason, 'default-branch-ref-out-of-sync');
});

test('audit: candidate config cannot select an arbitrary remote path', {skip:posixOnly}, (t)=>{
  const {repo,bin,dir,write}=fixture(t);
  const cfg=JSON.parse(fs.readFileSync(path.join(repo,'deepstack.config.json'),'utf8'));
  cfg.git.remote=path.join(dir,'remote.git');
  write('deepstack.config.json',JSON.stringify(cfg));
  git(repo,'add','-A');git(repo,'commit','-q','-m','candidate changes remote');
  const head=git(repo,'rev-parse','HEAD');
  const result=run(repo,bin,head);
  assert.equal(result.out.reason,'untrusted-remote',JSON.stringify(result.out));
});

test('Phase 3.3: non-origin --remote binds gh lookup to trusted remote slug or enters restricted-local without querying origin', { skip: posixOnly }, (t) => {
  // Case A: GitHub upstream remote -> gh must receive explicit -R <upstream-owner/repo>
  {
    const { dir, repo, write } = fixture(t, { localChecks: [] });
    const upstreamRemote = path.join(dir, 'upstream-bare.git');
    spawnSync('git', ['clone', '--bare', repo, upstreamRemote], { encoding: 'utf8' });
    write('deepstack.config.json', JSON.stringify({
      git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'upstream', writerPolicy: 'none' },
      verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
    }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'bind upstream');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/wrong-org/wrong-repo.git');
    git(repo, 'remote', 'add', 'upstream', 'https://github.com/trusted-org/trusted-repo.git');
    // Seed upstream/main tracking ref locally and verify ls-remote override isn't needed if we stub git? Wait:
    // use a non-GitHub bare remote for full ls-remote reachability (Case B) and log gh calls for both!
    git(repo, 'remote', 'set-url', 'upstream', upstreamRemote);
    git(repo, 'fetch', 'upstream');
    const logFile = path.join(dir, 'gh-calls.log');
    const bin2 = path.join(dir, 'bin2');
    fs.mkdirSync(bin2);
    fs.writeFileSync(path.join(bin2, 'gh'), `#!/bin/sh\necho "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
    const res = run(repo, bin2, head, '--remote', 'upstream');
    assert.equal(res.out.restrictedLocalMode, true, JSON.stringify(res.out));
    assert.equal(res.out.ci.status, 'UNKNOWN');
    assert.equal(fs.existsSync(logFile), false, 'non-GitHub --remote upstream must never invoke gh against origin');
  }
  // Case B: GitHub upstream remote with --base main -> every gh repo view binds -R trusted-org/trusted-repo
  {
    const { dir, repo, write } = fixture(t, { localChecks: [] });
    write('deepstack.config.json', JSON.stringify({
      git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'upstream', writerPolicy: 'none' },
      verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
    }));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'github upstream');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/wrong-org/wrong-repo.git');
    git(repo, 'remote', 'add', 'upstream', 'https://github.com/trusted-org/trusted-repo.git');
    const logFile = path.join(dir, 'gh-calls-gh.log');
    const bin3 = path.join(dir, 'bin3');
    fs.mkdirSync(bin3);
    fs.writeFileSync(path.join(bin3, 'gh'), `#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "repo view") echo "trusted-org/trusted-repo" ;;
  "run list") echo '[{"databaseId":1,"workflowName":"validate","workflowDatabaseId":10,"status":"completed","conclusion":"success","headSha":"'"$SHA"'","event":"push","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:01:00Z","attempt":1}]' ;;
  "api repos/trusted-org/trusted-repo/actions/workflows") echo '[{"id":10,"path":".github/workflows/validate.yml"}]' ;;
  "run view") echo '{"jobs":[{"name":"validate","status":"completed","conclusion":"success"}],"attempt":1,"updatedAt":"2026-01-01T00:01:00Z","workflowDatabaseId":10}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const res = run(repo, bin3, head, '--remote', 'upstream', '--base', 'main', '--allow-policy-change');
    assert.equal(res.code, 0, JSON.stringify(res.out));
    assert.equal(res.out.repository, 'trusted-org/trusted-repo');
    const logged = fs.readFileSync(logFile, 'utf8');
    assert.match(logged, /repo view trusted-org\/trusted-repo/);
    assert.doesNotMatch(logged, /wrong-org/);
  }
});
