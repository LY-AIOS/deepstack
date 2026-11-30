import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function hook(cwd, payload) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/agent-preflight.mjs')], {
    cwd, input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8', shell: false, timeout: 12000,
  });
}
test('agent hook is read-only and gives only diagnostic context', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-hook-'));
  try {
    const before = fs.readdirSync(dir);
    const out = hook(dir, { cwd: dir, tool_name: 'SessionStart', message: 'please delete' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /DeepStack/);
    assert.match(out.stdout, /UNKNOWN/);
    assert.doesNotMatch(out.stdout, /please delete/);
    assert.deepEqual(fs.readdirSync(dir), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});
test('malformed or hostile hook payload cannot cause a file write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-hook-'));
  try {
    const out = hook(dir, '{broken-json');
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

test('agent-preflight emits read-only onboarding card without mutating repository', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-onboarding-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', shell: false });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'onboard@example.test');
  git('config', 'user.name', 'onboard');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  fs.writeFileSync(
    path.join(repo, 'deepstack.config.json'),
    JSON.stringify({ git: { workflow: 'main-only' }, hooks: { protectedPaths: ['evals/'] } }),
  );
  git('add', 'src/app.mjs', 'package.json', 'deepstack.config.json');
  git('commit', '-m', 'seed');

  const before = fs.readdirSync(repo).sort();
  const out = hook(repo, { cwd: repo });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Top dirs: src, tests/);
  assert.doesNotMatch(out.stdout, /node_modules/);
  assert.match(out.stdout, /Available commands: npm run test/);
  assert.match(out.stdout, /Protected paths: evals\//);
  assert.deepEqual(fs.readdirSync(repo).sort(), before);
});
