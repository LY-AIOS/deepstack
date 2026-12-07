import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compactCiEvidence, extractFailureSummary } from '../lib/compact-output.mjs';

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
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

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
  assert.ok(typeof out.nextAction === 'string' && out.nextAction.length > 0);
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

test('project-doctor --compact outputs single-line compact JSON with preserved status and exit codes', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-compact-doctor-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(origin, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(origin, 'init', '--bare', '-b', 'main');
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Fixture\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: 'doctor-compact-fixture',
    version: '0.0.0',
    type: 'module',
    scripts: { verify: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  }));
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({
    git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: 'none' },
  }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'seed');
  git(repo, 'push', '-u', 'origin', 'HEAD:refs/heads/main');

  const full = spawnSync(process.execPath, ['scripts/project-doctor.mjs', repo], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  const compact = spawnSync(process.execPath, ['scripts/project-doctor.mjs', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(full.status, 0, full.stderr);
  assert.equal(compact.status, full.status);
  assert.equal(compact.stdout.trim().includes('\n'), false, 'expected single-line JSON');
  assert.ok(compact.stdout.length < full.stdout.length, 'compact output must be shorter than default');
  const fullObj = JSON.parse(full.stdout);
  const compactObj = JSON.parse(compact.stdout);
  assert.equal(fullObj.status, 'READONLY_READY');
  assert.equal(compactObj.status, fullObj.status);
  assert.deepEqual(compactObj.technologies, fullObj.technologies);
  assert.deepEqual(compactObj.authorityPaths, fullObj.authorityPaths);
});

test('staged-check --compact covers inspect PASS/FAIL and forwards failureSummary on run FAIL', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-compact-staged-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'fixture');

  fs.writeFileSync(path.join(repo, 'fail-script.mjs'), 'console.error("AssertionError: bad staged check"); process.exit(1);\n');
  fs.writeFileSync(path.join(repo, 'deepstack-quality-gate.json'), JSON.stringify({
    schema: 2,
    components: {
      app: { cwd: '.', allow: { test: { executable: 'node', args: ['fail-script.mjs'] } } },
    },
  }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'seed');

  const inspectFail = spawnSync(process.execPath, ['scripts/staged-check.mjs', 'inspect', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(inspectFail.status, 3);
  assert.equal(inspectFail.stdout.trim().includes('\n'), false);
  const failOut = JSON.parse(inspectFail.stdout);
  assert.equal(failOut.status, 'UNKNOWN');
  assert.equal(failOut.stagedCount, 0);
  assert.ok(failOut.reasons.includes('no-staged-changes'));
  assert.ok(failOut.nextAction.includes('git add'));

  fs.writeFileSync(path.join(repo, 'note.txt'), 'staged change\n');
  git(repo, 'add', 'note.txt');

  const inspectPass = spawnSync(process.execPath, ['scripts/staged-check.mjs', 'inspect', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(inspectPass.status, 0, inspectPass.stderr);
  assert.equal(inspectPass.stdout.trim().includes('\n'), false);
  const passOut = JSON.parse(inspectPass.stdout);
  assert.equal(passOut.status, 'PASS');
  assert.equal(passOut.stagedCount, 1);
  assert.equal(passOut.nextAction, undefined);

  const runFail = spawnSync(process.execPath, [
    'scripts/staged-check.mjs', 'run', repo,
    '--manifest', path.join(repo, 'deepstack-quality-gate.json'),
    '--component', 'app', '--category', 'test', '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(runFail.status, 1);
  assert.equal(runFail.stdout.trim().includes('\n'), false);
  const runOut = JSON.parse(runFail.stdout);
  assert.equal(runOut.status, 'FAIL');
  assert.equal(runOut.checkStatus, 'FAIL');
  assert.ok(runOut.failureSummary.includes('AssertionError: bad staged check'));
  assert.ok(typeof runOut.nextAction === 'string' && runOut.nextAction.length > 0);
});

test('ci-evidence and review-evidence --compact output single-line JSON with nextAction on failure', () => {
  const ci = spawnSync(process.execPath, [
    'scripts/ci-evidence.mjs', root, 'badsha', '--required', 'validate', '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(ci.status, 1);
  assert.equal(ci.stdout.trim().includes('\n'), false);
  const ciObj = JSON.parse(ci.stdout);
  assert.equal(ciObj.status, 'FAIL');
  assert.ok(ciObj.reasons.includes('invalid-full-sha'));
  assert.ok(ciObj.nextAction.includes('40'));

  const dummySha = '0'.repeat(40);
  const rev = spawnSync(process.execPath, [
    'scripts/review-evidence.mjs', root, dummySha, '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(rev.status, 3);
  assert.equal(rev.stdout.trim().includes('\n'), false);
  const revObj = JSON.parse(rev.stdout);
  assert.equal(revObj.status, 'INCOMPLETE');
  assert.equal(revObj.commitSha, dummySha.slice(0, 12));
  assert.equal(revObj.reason, 'committed-verification-policy-missing');
  assert.ok(typeof revObj.nextAction === 'string' && revObj.nextAction.length > 0);
});

test('host-acceptance suite and probe-live --compact output shorter single-line JSON', () => {
  const fullSuite = spawnSync(process.execPath, ['scripts/host-acceptance.mjs', 'suite'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  const compactSuite = spawnSync(process.execPath, ['scripts/host-acceptance.mjs', 'suite', '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(compactSuite.status, fullSuite.status);
  assert.equal(compactSuite.stdout.trim().includes('\n'), false);
  assert.ok(compactSuite.stdout.length < fullSuite.stdout.length);
  const suiteObj = JSON.parse(compactSuite.stdout);
  assert.equal(suiteObj.command, 'suite');
  assert.equal(suiteObj.ok, true);
  assert.equal(suiteObj.passed, suiteObj.ran);
  assert.equal(suiteObj.failed, 0);
  assert.equal(suiteObj.results, undefined);

  const probe = spawnSync(process.execPath, ['scripts/host-acceptance.mjs', 'probe-live', '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim().includes('\n'), false);
  const probeObj = JSON.parse(probe.stdout);
  assert.equal(probeObj.command, 'probe-live');
  assert.equal(probeObj.status, 'BLOCKED_NOT_CONFIGURED');
});

test('goal-state --compact supports adapter, init, and summary', (t) => {
  const adapterRes = spawnSync(process.execPath, ['scripts/goal-state.mjs', 'adapter', 'codex-cli', '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(adapterRes.status, 0, adapterRes.stderr);
  assert.equal(adapterRes.stdout.trim().includes('\n'), false);
  const adapterObj = JSON.parse(adapterRes.stdout);
  assert.equal(adapterObj.host, 'codex-cli');
  assert.equal(typeof adapterObj.nativeGoal, 'boolean');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-compact-goal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

  const initRes = spawnSync(process.execPath, [
    'scripts/goal-state.mjs', 'init', dir,
    '--goal', 'compact test milestone',
    '--acceptance', 'tests pass',
    '--compact',
  ], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.equal(initRes.stdout.trim().includes('\n'), false);
  const initObj = JSON.parse(initRes.stdout);
  assert.equal(initObj.ok, true);
  assert.equal(initObj.command, 'init');
  assert.equal(initObj.status, 'active');

  const summaryRes = spawnSync(process.execPath, ['scripts/goal-state.mjs', 'summary', dir, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(summaryRes.status, 0, summaryRes.stderr);
  assert.equal(summaryRes.stdout.trim().includes('\n'), false);
  const summaryObj = JSON.parse(summaryRes.stdout);
  assert.equal(summaryObj.ok, true);
  assert.equal(summaryObj.command, 'summary');
  assert.equal(summaryObj.goal, 'compact test milestone');
});

test('issue-governance --compact and check-plugin --compact emit compact single-line JSON', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-compact-issue-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ git: { workflow: 'main-only' } }));

  const issueRes = spawnSync(process.execPath, ['scripts/issue-governance.mjs', 'status', repo, '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(issueRes.status, 3);
  assert.equal(issueRes.stdout.trim().includes('\n'), false);
  const issueObj = JSON.parse(issueRes.stdout);
  assert.equal(issueObj.status, 'NOT_CONFIGURED');
  assert.equal(issueObj.reason, 'issue-index-policy-not-declared');
  assert.ok(issueObj.nextAction.includes('issueIndex'));

  const pluginRes = spawnSync(process.execPath, ['scripts/check-plugin.mjs', '--compact'], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  assert.equal(pluginRes.status, 0, pluginRes.stderr);
  assert.equal(pluginRes.stdout.trim().includes('\n'), false);
  const pluginObj = JSON.parse(pluginRes.stdout);
  assert.deepEqual(pluginObj, { ok: true, manifests: 3, skills: 14, routeCases: 10 });

  const ciPassCompact = compactCiEvidence({
    status: 'PASS',
    sha: 'a'.repeat(40),
    workflows: { validate: 'PASS', lint: 'PASS' },
    warnings: ['validate:rerun-attempt(2)'],
  });
  assert.equal(ciPassCompact.verifiedWorkflows, 2);
  assert.deepEqual(ciPassCompact.warnings, ['validate:rerun-attempt(2)']);
});
