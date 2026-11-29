import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractFailureSummary } from '../lib/compact-output.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mixedRepo = path.join(root, 'fixtures/quality-gate/mixed');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('extractFailureSummary strips ANSI and captures high-signal errors buried above long tail noise', () => {
  const ansiErr = '\x1b[31mAssertionError\x1b[0m: expected 1 to equal 2 at src/calc.mjs:42:5';
  const boilerplate = Array.from({ length: 20 }, (_, i) => `info noise line ${i} ${'x'.repeat(30)}`).join('\n');
  const summary = extractFailureSummary(`${ansiErr}\n${boilerplate}`, '');
  assert.ok(!summary.includes('\x1b['), 'ANSI escape codes must be stripped');
  assert.ok(summary.includes('AssertionError: expected 1 to equal 2 at src/calc.mjs:42:5'));

  const fallback = extractFailureSummary('just line 1\njust line 2\n', '');
  assert.equal(fallback, 'just line 1\njust line 2');
});

test('quality-gate run --compact omits log tails on PASS', () => {
  const res = spawnSync(process.execPath, [
    'scripts/quality-gate.mjs', 'run', mixedRepo,
    '--manifest', path.join(mixedRepo, 'deepstack-quality-gate.json'),
    '--component', 'backend', '--category', 'test', '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim().includes('\n'), false, 'expected single-line JSON');
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'PASS');
  assert.equal(out.stdoutTail, undefined);
  assert.equal(out.stderrTail, undefined);
  assert.equal(out.failureSummary, undefined);
});

test('quality-gate run --compact extracts failureSummary without ANSI on FAIL', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-compact-fail-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'fixture');

  fs.writeFileSync(path.join(repo, 'fail-script.mjs'), [
    'console.error("\\x1b[31mTypeError: boom in handler\\x1b[0m at app.mjs:12:3");',
    'for (let i = 0; i < 20; i++) console.log("trailing noise line " + i + " " + ".".repeat(35));',
    'process.exit(1);',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'deepstack-quality-gate.json'), JSON.stringify({
    schema: 2,
    components: {
      app: { cwd: '.', allow: { test: { executable: 'node', args: ['fail-script.mjs'] } } },
    },
  }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'seed fail');

  const res = spawnSync(process.execPath, [
    'scripts/quality-gate.mjs', 'run', repo,
    '--manifest', path.join(repo, 'deepstack-quality-gate.json'),
    '--component', 'app', '--category', 'test', '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });

  assert.equal(res.status, 1);
  assert.equal(res.stdout.trim().includes('\n'), false, 'expected single-line JSON');
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'FAIL');
  assert.equal(out.stdoutTail, undefined);
  assert.equal(out.stderrTail, undefined);
  assert.ok(typeof out.failureSummary === 'string');
  assert.ok(!out.failureSummary.includes('\x1b['), 'ANSI codes must be stripped');
  assert.ok(out.failureSummary.includes('TypeError: boom in handler at app.mjs:12:3'));
});

test('quality-gate plan --compact omits NOT_CONFIGURED categories', () => {
  const res = spawnSync(process.execPath, [
    'scripts/quality-gate.mjs', 'plan', mixedRepo,
    '--manifest', path.join(mixedRepo, 'deepstack-quality-gate.json'),
    '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim().includes('\n'), false, 'expected single-line JSON');
  const out = JSON.parse(res.stdout);
  assert.equal(out.schema, 2);
  assert.equal(out.components.backend.lint, undefined);
  assert.equal(out.components.backend.test?.status, 'NOT_RUN');
});

test('project-doctor --compact outputs single-line compact JSON with preserved status and exit codes', () => {
  const full = spawnSync(process.execPath, ['scripts/project-doctor.mjs', root], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  const compact = spawnSync(process.execPath, ['scripts/project-doctor.mjs', root, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(compact.status, full.status);
  assert.equal(compact.stdout.trim().includes('\n'), false, 'expected single-line JSON');
  assert.ok(compact.stdout.length < full.stdout.length, 'compact output must be shorter than default');
  const fullObj = JSON.parse(full.stdout);
  const compactObj = JSON.parse(compact.stdout);
  assert.equal(compactObj.status, fullObj.status);
  assert.deepEqual(compactObj.technologies, fullObj.technologies);
  assert.deepEqual(compactObj.authorityPaths, fullObj.authorityPaths);
});
