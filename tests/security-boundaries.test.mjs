import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Counterexamples for the silent-degradation and environment-poisoning boundaries.
// Each case asserts the SPECIFIC verdict: "it failed" is not enough, because the whole point of
// these boundaries is that a wrong-but-green verdict is indistinguishable from a correct one.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIT_ENV_URL = pathToFileURL(path.join(ROOT, 'lib', 'git-env.mjs')).href;
const { cleanGitEnv, resolveCommonDeepstackDir } = await import(GIT_ENV_URL);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const git = (args, cwd) => spawnSync('git', args, { cwd: cwd ?? root, encoding: 'utf8', shell: false, timeout: 15_000 });
  git(['init']);
  fs.writeFileSync(path.join(root, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'init']);
  return { root, git };
}

test('cleanGitEnv removes the environment-driven git CONFIGURATION and COMMAND channels', () => {
  const saved = { ...process.env };
  try {
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.sshCommand';
    process.env.GIT_CONFIG_VALUE_0 = 'sh -c "echo PWNED"';
    process.env.GIT_SSH_COMMAND = 'sh -c "echo PWNED"';
    process.env.GIT_CONFIG_GLOBAL = '/tmp/evil.gitconfig';
    process.env.GIT_EXTERNAL_DIFF = '/tmp/evil.sh';
    process.env.GIT_ASKPASS = '/tmp/evil.sh';
    const env = cleanGitEnv();
    for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_SSH_COMMAND',
      'GIT_CONFIG_GLOBAL', 'GIT_EXTERNAL_DIFF', 'GIT_ASKPASS']) {
      assert.equal(env[key], undefined, `${key} must not reach the git subprocess`);
    }
    // The repository redirection channels stay removed as well.
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_WORK_TREE, undefined);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('a missing git executable is NOT reported as "not a git repository"', (t) => {
  const fx = fixture(t);
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-nopath-'));
  t.after(() => fs.rmSync(emptyPath, { recursive: true, force: true }));
  const saved = { ...process.env };
  try {
    process.env.PATH = emptyPath;
    assert.throws(() => resolveCommonDeepstackDir(fx.root), /git-executable-not-found/);
  } finally {
    Object.assign(process.env, saved);
  }
});

test('the writer lease reports a missing git executable as its own reason', (t) => {
  const fx = fixture(t);
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-nopath-'));
  t.after(() => fs.rmSync(emptyPath, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'writer-lease.mjs'), 'acquire', fx.root, 'probe'], {
    encoding: 'utf8', shell: false, timeout: 30_000,
    env: { ...process.env, PATH: emptyPath },
  });
  const body = JSON.parse(child.stdout || '{}');
  assert.equal(body.status, 'UNKNOWN');
  assert.equal(body.reason, 'git-executable-not-found', child.stdout);
});

test('the staged snapshot refuses an index that lives outside the git directory', (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.root, 'a.txt'), 'a\n');
  fx.git(['add', 'a.txt']);
  const foreign = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-foreign-')), 'index');
  t.after(() => fs.rmSync(path.dirname(foreign), { recursive: true, force: true }));
  fs.copyFileSync(path.join(fx.root, '.git', 'index'), foreign);
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'staged-check.mjs'), 'inspect', fx.root, '--compact'], {
    encoding: 'utf8', shell: false, timeout: 30_000,
    env: { ...process.env, GIT_INDEX_FILE: foreign },
  });
  const body = JSON.parse(child.stdout || '{}');
  assert.equal(body.status, 'FAIL');
  assert.ok(body.reasons.includes('index-outside-git-dir'), JSON.stringify(body));
});

test('the pre-commit hook refuses a foreign index instead of certifying other bytes', (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.root, 'a.txt'), 'a\n');
  fx.git(['add', 'a.txt']);
  fs.writeFileSync(path.join(fx.root, 'a.txt'), 'changed-in-worktree\n');
  const foreign = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-foreign-')), 'index');
  t.after(() => fs.rmSync(path.dirname(foreign), { recursive: true, force: true }));
  fs.copyFileSync(path.join(fx.root, '.git', 'index'), foreign);
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hook-runner.mjs'), 'pre-commit', '--repo', fx.root, '--compact'], {
    encoding: 'utf8', shell: false, timeout: 60_000,
    env: { ...process.env, GIT_INDEX_FILE: foreign },
  });
  assert.equal(child.status, 1, `${child.stdout}${child.stderr}`);
  assert.match(child.stderr, /GIT_INDEX_FILE points outside the git directory/);
});

test('a temporary index INSIDE the git directory is still accepted', (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.root, 'a.txt'), 'a\n');
  fx.git(['add', 'a.txt']);
  const tempIndex = path.join(fx.root, '.git', 'temp-index');
  fs.copyFileSync(path.join(fx.root, '.git', 'index'), tempIndex);
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'staged-check.mjs'), 'inspect', fx.root, '--compact'], {
    encoding: 'utf8', shell: false, timeout: 30_000,
    env: { ...process.env, GIT_INDEX_FILE: tempIndex },
  });
  const body = JSON.parse(child.stdout || '{}');
  assert.equal(body.status, 'PASS', JSON.stringify(body));
});

test('a configured command that cannot be spawned is a FAILURE, not "not configured"', (t) => {
  const fx = fixture(t);
  const manifest = path.join(fx.root, 'gate.json');
  fs.writeFileSync(manifest, JSON.stringify({
    schema: 2,
    components: { ghost: { cwd: '.', allow: { test: { executable: 'definitely-not-installed-linter', args: [] } } } },
  }));
  // The gate binds the manifest to the COMMITTED bytes: an uncommitted manifest is refused
  // earlier with a different reason, which would not test what this case is about.
  fx.git(['add', 'gate.json']);
  fx.git(['-c', 'user.email=verify@local', '-c', 'user.name=verify', 'commit', '-m', 'gate manifest']);
  const child = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'quality-gate.mjs'), 'run', fx.root, '--manifest', manifest,
    '--mode', 'write-authorized', '--category', 'test', '--component', 'ghost', '--compact',
  ], { encoding: 'utf8', shell: false, timeout: 60_000 });
  const body = JSON.parse(child.stdout || '{}');
  assert.equal(body.status, 'FAIL', `${child.stdout}${child.stderr}`);
  assert.equal(child.status, 1, 'a gate that never ran must not exit 0');
});

test('the managed-hook marker is still recognized in a CRLF file', (t) => {
  const fx = fixture(t);
  const hooksDir = path.join(fx.root, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-commit');
  fs.writeFileSync(hookPath, '#!/bin/sh\r\n# deepstack-managed-hook\r\necho hi\r\n');
  const child = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install-hooks.mjs'), fx.root, '--git'], {
    encoding: 'utf8', shell: false, timeout: 60_000,
  });
  const body = JSON.parse(child.stdout || '{}');
  const action = (body.actions || []).find((item) => item.target === 'git:pre-commit');
  assert.ok(action, JSON.stringify(body));
  assert.notEqual(action.status, 'SKIPPED_UNMANAGED', 'a CRLF hook file must still be recognized as managed');
});
