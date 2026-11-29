import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { matchesProtectedRule } from '../lib/hook-runner.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'scripts/hook-runner.mjs');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'hook@example.test');
  git(dir, 'config', 'user.name', 'hook');
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'seed');
  return dir;
}

test('hook-runner stop-gate exits 0 for non-git dir or repo without staged changes, and inspects staged changes', (t) => {
  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-nongit-'));
  t.after(() => fs.rmSync(nonGit, { recursive: true, force: true }));
  const rNonGit = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: nonGit }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(rNonGit.status, 0);

  const repo = makeGitRepo(t);
  const rClean = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(rClean.status, 0);

  fs.writeFileSync(path.join(repo, 'a.txt'), 'staged\n');
  git(repo, 'add', 'a.txt');
  const rStagedClean = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(rStagedClean.status, 0, rStagedClean.stderr);
  assert.equal(JSON.parse(rStagedClean.stdout).status, 'PASS');

  fs.writeFileSync(path.join(repo, 'a.txt'), 'modified after stage\n');
  const rStagedDirty = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(rStagedDirty.status, 1);
  assert.equal(JSON.parse(rStagedDirty.stdout).status, 'FAIL');
});

test('hook-runner pre-commit delegates to staged-check inspect and pre-push skips unconfigured repos', (t) => {
  const repo = makeGitRepo(t);

  const preCommitFail = spawnSync(process.execPath, [runner, 'pre-commit', '--repo', repo, '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(preCommitFail.status, 3);
  assert.equal(JSON.parse(preCommitFail.stdout).status, 'UNKNOWN');

  fs.writeFileSync(path.join(repo, 'x.txt'), 'hello\n');
  git(repo, 'add', 'x.txt');
  const preCommitPass = spawnSync(process.execPath, [runner, 'pre-commit', '--repo', repo, '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(preCommitPass.status, 0);
  assert.equal(JSON.parse(preCommitPass.stdout).status, 'PASS');

  const prePushUnconfigured = spawnSync(process.execPath, [runner, 'pre-push', '--repo', repo, '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(prePushUnconfigured.status, 0);
});

test('hook-runner pre-tool-use enforces opt-in protectedPaths and readonlyLock', (t) => {
  const repo = makeGitRepo(t);

  // Without protectedPaths config, Edit is allowed.
  const allowNoConfig = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Edit',
      tool_input: { file_path: 'evals/cases.json' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(allowNoConfig.status, 0);

  // Configure hooks.protectedPaths in deepstack.config.json
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ hooks: { protectedPaths: ['evals/', 'deepstack-quality-gate.json'] } }),
  );

  // Protected path blocked with exit 2
  const blockedConfig = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'evals/cases.json') },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(blockedConfig.status, 2);
  const blockJson = JSON.parse(blockedConfig.stderr);
  assert.equal(blockJson.status, 'BLOCKED');
  assert.equal(blockJson.matchedRule, 'evals/');
  assert.equal(blockJson.path, 'evals/cases.json');

  // Protected via DEEPSTACK_PROTECTED_PATHS env var (including MultiEdit edits[])
  const blockedEnv = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    env: { ...process.env, DEEPSTACK_PROTECTED_PATHS: 'tests/fixtures' },
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'MultiEdit',
      tool_input: { edits: [{ file_path: 'src/ok.mjs' }, { file_path: 'tests/fixtures/seed.json' }] },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(blockedEnv.status, 2);
  assert.equal(JSON.parse(blockedEnv.stderr).matchedRule, 'tests/fixtures');

  // Normal source edit allowed even with protectedPaths active
  const allowNormal = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Edit',
      tool_input: { file_path: 'src/app.mjs' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(allowNormal.status, 0);

  // DEEPSTACK_READONLY_LOCK=1 blocks all write tools
  const blockedReadonly = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    env: { ...process.env, DEEPSTACK_READONLY_LOCK: '1' },
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Edit',
      tool_input: { file_path: 'src/app.mjs' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(blockedReadonly.status, 2);
  assert.equal(JSON.parse(blockedReadonly.stderr).reason, 'readonly-lock-enabled');

  // Read-only tools are never blocked even with DEEPSTACK_READONLY_LOCK=1
  const allowRead = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    env: { ...process.env, DEEPSTACK_READONLY_LOCK: '1' },
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Read',
      tool_input: { file_path: 'evals/cases.json' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(allowRead.status, 0);
});

test('hook-runner pre-tool-use fails closed on malformed config and enforces case-insensitive Windows rules', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), '{ invalid json');

  const blockedWrite = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: 'src/app.mjs' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(blockedWrite.status, 2);
  const blockJson = JSON.parse(blockedWrite.stderr);
  assert.equal(blockJson.status, 'BLOCKED');
  assert.equal(blockJson.reason, 'invalid-hook-config');

  const allowRead = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Read',
      tool_input: { file_path: 'src/app.mjs' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(allowRead.status, 0);

  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ hooks: { protectedPaths: 'evals/' } }),
  );
  const blockedBadShape = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({
      cwd: repo,
      tool_name: 'Edit',
      tool_input: { file_path: 'src/app.mjs' },
    }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(blockedBadShape.status, 2);
  assert.equal(JSON.parse(blockedBadShape.stderr).reason, 'invalid-hook-config');

  assert.equal(matchesProtectedRule('EVALS/cases.json', 'evals/', { caseInsensitive: true }), true);
  assert.equal(matchesProtectedRule('EVALS/cases.json', 'evals/', { caseInsensitive: false }), false);
});
