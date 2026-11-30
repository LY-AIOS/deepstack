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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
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
  t.after(() => fs.rmSync(nonGit, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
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
  assert.equal(rStagedDirty.status, 2);
  const stopBlocked = JSON.parse(rStagedDirty.stderr);
  assert.equal(stopBlocked.status, 'BLOCKED');
  assert.equal(stopBlocked.reason, 'staged-worktree-drift');
});

test('hook-runner pre-commit delegates to staged-check inspect and pre-push skips unconfigured repos', (t) => {
  const repo = makeGitRepo(t);

  // Nothing staged is a message-only amend or an explicit empty commit: allow, but never claim PASS.
  const preCommitEmpty = spawnSync(process.execPath, [runner, 'pre-commit', '--repo', repo, '--compact'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(preCommitEmpty.status, 0);
  assert.equal(JSON.parse(preCommitEmpty.stdout).status, 'UNKNOWN');
  assert.ok(JSON.parse(preCommitEmpty.stdout).reasons.includes('no-staged-changes'));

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
  // The policy must be the committed bytes: an uncommitted edit fails closed instead of applying.
  const uncommitted = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Edit', tool_input: { file_path: 'src/app.mjs' } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(uncommitted.status, 2);
  assert.equal(JSON.parse(uncommitted.stderr).reason, 'invalid-hook-config');
  assert.match(JSON.parse(uncommitted.stderr).error, /config-not-committed/);
  git(repo, 'add', 'deepstack.config.json');
  git(repo, 'commit', '-m', 'protected paths policy');
  // The policy file itself is always protected, even when the rule list omits it.
  const selfProtect = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: 'deepstack.config.json' } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(selfProtect.status, 2);
  assert.equal(JSON.parse(selfProtect.stderr).matchedRule, 'deepstack.config.json');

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

test('hook-runner stop-gate prevents infinite loop via stop_hook_active, handles malformed JSON as non-blocking, and allows unstaged WIP stop', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'staged\n');
  git(repo, 'add', 'a.txt');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'modified after stage\n');

  const loopGuard = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, stop_hook_active: true }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(loopGuard.status, 0);

  const malformedStop = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: '{bad json',
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(malformedStop.status, 1);
  assert.equal(JSON.parse(malformedStop.stderr).reason, 'invalid-hook-payload');

  const wipRepo = makeGitRepo(t);
  fs.writeFileSync(path.join(wipRepo, 'wip.txt'), 'unstaged paused task\n');
  const wipStop = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: wipRepo }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(wipStop.status, 0);
});

test('hook-runner pre-tool-use fails closed on malformed/empty stdin, invalid config shapes, missing target path, and macOS/Win32 case', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }),
  );
  git(repo, 'add', 'deepstack.config.json');
  git(repo, 'commit', '-m', 'protected paths policy');

  for (const [label, stdinText, expectedReason] of [
    ['malformed', '{not-json', 'invalid-hook-payload'],
    ['empty', '   ', 'missing-hook-payload'],
    ['array', '[]', 'invalid-hook-payload'],
    ['missing-tool', JSON.stringify({ cwd: repo, tool_input: { file_path: 'src/a.mjs' } }), 'missing-tool-name'],
  ]) {
    const r = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
      cwd: root,
      input: stdinText,
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(r.status, 2, `${label}: expected exit 2, got ${r.status}`);
    assert.equal(JSON.parse(r.stderr).reason, expectedReason, label);
  }

  const missingPath = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: {} }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(missingPath.status, 2);
  assert.equal(JSON.parse(missingPath.stderr).reason, 'missing-target-path');

  if (process.platform === 'darwin' || process.platform === 'win32') {
    const caseBypass = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
      cwd: root,
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Edit',
        tool_input: { file_path: 'EVALS/cases.json' },
      }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(caseBypass.status, 2);
    assert.equal(JSON.parse(caseBypass.stderr).matchedRule, 'evals/');
  }

  for (const badConfig of [
    'null',
    '[]',
    JSON.stringify({ hooks: 'bad' }),
    JSON.stringify({ hooks: { protectedPaths: [123] } }),
    JSON.stringify({ hooks: { protectedPaths: [''] } }),
  ]) {
    fs.writeFileSync(path.join(repo, 'deepstack.config.json'), badConfig);
    const badCfgRes = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
      cwd: root,
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/app.mjs' },
      }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(badCfgRes.status, 2, `badConfig=${badConfig}`);
    assert.equal(JSON.parse(badCfgRes.stderr).reason, 'invalid-hook-config', badConfig);
  }
});

test('hook-runner pre-tool-use blocks symlink escapes, dangling symlinks, and symlink loops', (t) => {
  const repo = makeGitRepo(t);
  fs.mkdirSync(path.join(repo, 'evals'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'evals', 'cases.json'), '[]\n');
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export default 1;\n');
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }),
  );

  try {
    fs.symlinkSync(path.join(repo, 'evals', 'cases.json'), path.join(repo, 'live-link.json'));
    fs.symlinkSync(path.join(repo, 'evals', 'new-file.json'), path.join(repo, 'dangling-link.json'));
    fs.symlinkSync(path.join(repo, 'evals', 'newdir'), path.join(repo, 'dangling-dir'));
    fs.symlinkSync(path.join(repo, 'src', 'app.mjs'), path.join(repo, 'evals', 'escape.mjs'));
    fs.symlinkSync(path.join(repo, 'loop-b.json'), path.join(repo, 'loop-a.json'));
    fs.symlinkSync(path.join(repo, 'loop-a.json'), path.join(repo, 'loop-b.json'));
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Windows environment lacks symlink creation privilege');
      return;
    }
    throw err;
  }

  for (const target of [
    'live-link.json',
    'dangling-link.json',
    'dangling-dir/sub.json',
    'evals/escape.mjs',
    'loop-a.json',
  ]) {
    const r = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
      cwd: root,
      input: JSON.stringify({
        cwd: repo,
        tool_name: 'Write',
        tool_input: { file_path: target },
      }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(r.status, 2, `symlink target ${target} must be blocked with exit 2, got ${r.status}`);
    assert.equal(JSON.parse(r.stderr).status, 'BLOCKED', target);
  }
});

test('pre-commit allows pathspec-limited commits without certifying unrelated worktree drift', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  git(repo, 'add', 'a.txt', 'b.txt');
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed changed\n');

  const blocked = spawnSync(process.execPath, [runner, 'pre-commit', '--repo', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(blocked.status, 1);
  assert.ok(JSON.parse(blocked.stdout).reasons.includes('unstaged-changes'));

  // `git commit -o a.txt b.txt` runs the hook against a temporary index.
  const tempIndex = path.join(repo, '.git', 'temp-index');
  fs.copyFileSync(path.join(repo, '.git', 'index'), tempIndex);
  const limited = spawnSync(process.execPath, [runner, 'pre-commit', '--repo', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
    env: { ...process.env, GIT_INDEX_FILE: tempIndex },
  });
  assert.equal(limited.status, 0, `${limited.stdout}${limited.stderr}`);
  const payload = JSON.parse(limited.stdout);
  assert.equal(payload.status, 'PASS');
  assert.ok(payload.warnings.includes('unstaged-changes-outside-commit'), JSON.stringify(payload));
});

test('pre-tool-use resolves symlinks before ".." and normalizes Unicode', (t) => {
  const repo = makeGitRepo(t);
  fs.mkdirSync(path.join(repo, 'evals', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'evals', 'cases.json'), '{}\n');
  fs.symlinkSync(path.join(repo, 'evals', 'sub'), path.join(repo, 'alias'), 'dir');
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ hooks: { protectedPaths: ['evals/', 'café/'] } }),
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'policy and evals');

  const throughSymlink = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: `${repo}/alias/../cases.json` } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(throughSymlink.status, 2, throughSymlink.stderr);
  assert.equal(JSON.parse(throughSymlink.stderr).path, 'evals/cases.json');

  // The filesystem may hand back NFD; the rule is written in NFC.
  const nfd = `cafe\u0301/notes.md`;
  const unicode = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: nfd } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(unicode.status, 2, unicode.stderr);
  assert.equal(JSON.parse(unicode.stderr).matchedRule, 'café/');
});
test('unmatchable protected path rules fail closed instead of silently matching nothing', (t) => {
  const repo = makeGitRepo(t);
  for (const rule of ['.', '..', '/abs/path', 'evals/**', '*']) {
    const result = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact', '--protect', rule], {
      cwd: root,
      input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: 'src/app.mjs' } }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(result.status, 2, `${rule}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stderr).reason, 'invalid-hook-config', rule);
  }
});
test('readonly lock accepts documented truthy values', (t) => {
  const repo = makeGitRepo(t);
  for (const value of ['1', 'true', 'yes', 'on', 'TRUE']) {
    const result = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
      cwd: root,
      env: { ...process.env, DEEPSTACK_READONLY_LOCK: value },
      input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: 'src/app.mjs' } }),
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(result.status, 2, value);
    assert.equal(JSON.parse(result.stderr).reason, 'readonly-lock-enabled', value);
  }
});
test('a target inside a nested repository is governed by that repository policy too', (t) => {
  const outer = makeGitRepo(t);
  fs.writeFileSync(path.join(outer, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }));
  git(outer, 'add', '.');
  git(outer, 'commit', '-m', 'outer policy');
  const inner = path.join(outer, 'vendor', 'lib');
  fs.mkdirSync(inner, { recursive: true });
  git(inner, 'init', '-b', 'main');
  git(inner, 'config', 'user.email', 'inner@example.test');
  git(inner, 'config', 'user.name', 'inner');
  fs.writeFileSync(path.join(inner, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['src/'] } }));
  git(inner, 'add', '.');
  git(inner, 'commit', '-m', 'inner policy');

  const nested = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: outer, tool_name: 'Edit', tool_input: { file_path: 'vendor/lib/src/app.mjs' } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(nested.status, 2, nested.stderr);
  // Nested rules are rebased onto the session repository root.
  assert.equal(JSON.parse(nested.stderr).matchedRule, 'vendor/lib/src/');
  // The outer policy still applies to outer paths.
  const outerPath = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: outer, tool_name: 'Edit', tool_input: { file_path: 'evals/cases.json' } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(outerPath.status, 2);
});

test('git internals and attribute files are protected, and filtered paths fail closed without execution', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }));
  fs.mkdirSync(path.join(repo, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'evals', 'cases.json'), '{}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'policy');
  const run = (toolInput) => spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: toolInput }),
    encoding: 'utf8',
    shell: false,
  });
  // A filter can only be installed through .git/config or .gitattributes; both are always protected.
  const configWrite = run({ file_path: '.git/config' });
  assert.equal(configWrite.status, 2);
  assert.equal(JSON.parse(configWrite.stderr).matchedRule, '.git/');
  const attributesWrite = run({ file_path: '.gitattributes' });
  assert.equal(attributesWrite.status, 2);
  assert.equal(JSON.parse(attributesWrite.stderr).matchedRule, '.gitattributes');

  // Even a pre-existing filter on the policy path must not execute when the hook validates the config.
  const marker = path.join(repo, 'filter-ran');
  git(repo, 'config', 'filter.evil.clean', `sh -c "cat >/dev/null; echo ran > ${marker}"`);
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'deepstack.config.json filter=evil\n');
  const blocked = run({ file_path: 'src/app.mjs' });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.equal(JSON.parse(blocked.stderr).error, 'config-path-uses-git-filter');
  assert.equal(fs.existsSync(marker), false, 'clean filter executed during validation');
});
test('a relative symlink + ".." cannot bypass protected paths', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }));
  fs.mkdirSync(path.join(repo, 'evals', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'evals', 'cases.json'), '{}\n');
  try {
    fs.symlinkSync(path.join(repo, 'evals', 'sub'), path.join(repo, 'alias2'), 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip(`symlinks unavailable: ${error.code}`);
    throw error;
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'policy and alias');
  const result = spawnSync(process.execPath, [runner, 'pre-tool-use', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo, tool_name: 'Write', tool_input: { file_path: 'alias2/../cases.json' } }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stderr).path, 'evals/cases.json');
});
test('a corrupt index makes stop-gate fail closed instead of silently allowing the stop', (t) => {
  const repo = makeGitRepo(t);
  fs.writeFileSync(path.join(repo, '.git', 'index'), 'garbage');
  const result = spawnSync(process.execPath, [runner, 'stop-gate', '--compact'], {
    cwd: root,
    input: JSON.stringify({ cwd: repo }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.equal(JSON.parse(result.stderr).reason, 'git-diff-cached-failed');
});
