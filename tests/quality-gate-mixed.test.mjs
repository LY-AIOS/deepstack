import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.join(root, 'fixtures/quality-gate/mixed');
const posixOnlySkip = process.platform === 'win32'
  ? 'POSIX python3/npm executables require POSIX PATH without shell:true'
  : false;

function run(manifest, component = 'backend', category = 'test', extra = [], targetRepo = repo) {
  const result = spawnSync(process.execPath, [
    'scripts/quality-gate.mjs', 'run', targetRepo, '--manifest', path.join(targetRepo, manifest),
    '--component', component, '--category', category, ...extra,
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.ok(result.stdout.startsWith('{'), result.stderr);
  return JSON.parse(result.stdout);
}
test('mixed Python backend command succeeds', { skip: posixOnlySkip }, () => {
  assert.equal(run('deepstack-quality-gate.json').status, 'PASS');
});
test('mixed Node frontend command succeeds', { skip: posixOnlySkip }, () => {
  assert.equal(run('deepstack-quality-gate.json', 'frontend').status, 'PASS');
});
test('cross-platform schema-2 node component execution verifies PASS and FAIL', (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-qg-node-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', shell: false });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(tmpRepo, 'deepstack-quality-gate.json'), JSON.stringify({
    schema: 2,
    components: {
      pass_app: { cwd: '.', allow: { test: { executable: 'node', args: ['-e', 'process.exit(0)'] } } },
      fail_app: { cwd: '.', allow: { test: { executable: 'node', args: ['-e', 'process.exit(1)'] } } },
    },
  }));
  git('add', '.');
  git('commit', '-m', 'seed node schema-2 manifest');
  assert.equal(run('deepstack-quality-gate.json', 'pass_app', 'test', [], tmpRepo).status, 'PASS');
  assert.equal(run('deepstack-quality-gate.json', 'fail_app', 'test', [], tmpRepo).status, 'FAIL');
});
test('unconfigured optional check stays NOT_CONFIGURED', () => {
  assert.equal(run('deepstack-quality-gate.json', 'backend', 'lint').status, 'NOT_CONFIGURED');
});
test('invalid component and dynamic override are rejected', () => {
  assert.equal(run('deepstack-quality-gate.json', 'unknown').status, 'REJECTED');
  assert.equal(run('deepstack-quality-gate.json', 'backend', 'test', ['--allow-command','npm run danger:write']).status, 'REJECTED');
});
test('cwd escape and shell wrappers are rejected', () => {
  assert.equal(run('deepstack-quality-gate.escape.json').status, 'REJECTED');
  assert.equal(run('deepstack-quality-gate.shell.json').status, 'REJECTED');
});
test('missing runtime cannot be PASS', () => {
  assert.equal(run('deepstack-quality-gate.missing.json').status, 'NOT_CONFIGURED');
});
test('timeouts are not PASS', () => {
  assert.equal(run('deepstack-quality-gate.timeout.json', 'backend', 'test', ['--timeout-ms', '100']).status, 'TIMEOUT');
});
