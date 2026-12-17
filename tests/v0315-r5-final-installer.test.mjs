import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireWriter, releaseWriter } from '../lib/writer-lease.mjs';
import { beginUpgradeTransaction } from '../lib/installer.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'deepstack.mjs');
const isWin = process.platform === 'win32';
const MANAGED_MARKER = '.deepstack-managed.json';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function runCli(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', shell: false, timeout: 120_000, env: { ...process.env, ...env },
  });
}

function parseStdout(res) {
  assert.equal(res.status, 0, 'cli failed (status ' + res.status + '): ' + (res.stderr || res.stdout));
  return JSON.parse(res.stdout);
}

function parseJson(res) {
  try { return JSON.parse(res.stdout || 'null'); } catch { return null; }
}

function cloneSource(t, { version = '0.3.14' } = {}) {
  const dir = path.join(tmpDir(t, 'ds-p103-clone-'), 'src');
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['skills', 'docs', 'evals', 'lib', 'adapters', 'scripts', 'extensions']) {
    fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  }
  for (const file of ['package.json', 'plugin.json']) fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  const bump = (rel) => {
    const p = path.join(dir, rel);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.version = version;
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
  };
  for (const rel of [
    'package.json', 'plugin.json', 'extensions/deepstack-pi/package.json',
    'adapters/minimax-code/deepstack-console/.minimax-plugin/plugin.json',
    'adapters/minimax-code/deepstack-console/package.json',
  ]) bump(rel);
  return dir;
}

function makeRepo(t, { evidence = true } = {}) {
  const repo = tmpDir(t, 'ds-p103-repo-');
  const init = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8', shell: false });
  assert.equal(init.status, 0, init.stderr);
  if (evidence) {
    const ds = path.join(repo, '.git', 'deepstack');
    const taskDir = path.join(ds, 'envelopes', 'T-evidence');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, '1.dispatched.json'), JSON.stringify({ taskId: 'T-evidence', attempt: 1 }) + '\n');
    fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ taskId: 'T-evidence', attempt: 1 }) + '\n');
    fs.writeFileSync(path.join(ds, 'acceptance-evidence.json'), JSON.stringify({ accepted: true }) + '\n');
    const reviewFile = path.join(repo, 'docs', 'evidence', 'review.md');
    fs.mkdirSync(path.dirname(reviewFile), { recursive: true });
    fs.writeFileSync(reviewFile, 'independent review evidence\n');
  }
  return repo;
}

function snapshotTree(dir) {
  const out = {};
  const walk = (cur, rel) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const next = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) { out[next] = 'l:' + fs.readlinkSync(full); continue; }
      if (entry.isDirectory()) { out[next] = 'd'; walk(full, next); continue; }
      if (entry.isFile()) out[next] = 'f:' + crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function addPendingTask(repo, taskId, { lock = false, unfinished = true, corrupt = false } = {}) {
  const dir = path.join(repo, '.git', 'deepstack', 'envelopes', taskId);
  fs.mkdirSync(dir, { recursive: true });
  if (lock) fs.writeFileSync(path.join(dir, '.tx.lock'), 'lock\n');
  fs.writeFileSync(path.join(dir, '1.dispatched.json'), JSON.stringify({ taskId, attempt: 1 }) + '\n');
  if (!unfinished) fs.writeFileSync(path.join(dir, '1.terminal.json'), JSON.stringify({ taskId, attempt: 1 }) + '\n');
  if (corrupt) fs.writeFileSync(path.join(dir, '2.claimed.json'), '{corrupt');
  return dir;
}

function addActiveOp(repo) {
  const dir = path.join(repo, '.git', 'deepstack', 'writer.active');
  fs.mkdirSync(dir, { recursive: true });
  const op = path.join(dir, '12345.23e4567-e89b-12d3-a456-426614174000.op');
  fs.writeFileSync(op, JSON.stringify({ pid: 12345, startedAt: new Date().toISOString() }) + '\n');
  return op;
}

function statusOf(host, agentDir) {
  return parseStdout(runCli(['status', '--host', host, '--agent-dir', agentDir, '--compact']));
}

function targetMarker(host, agentDir) {
  const file = host === 'minimax-code'
    ? path.join(agentDir, 'plugins', 'deepstack', MANAGED_MARKER)
    : path.join(agentDir, 'extensions', 'deepstack-pi', MANAGED_MARKER);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function backupMarker(host, agentDir) {
  const file = host === 'minimax-code'
    ? path.join(agentDir, '.deepstack.previous', MANAGED_MARKER)
    : path.join(agentDir, '.deepstack-pi.previous', MANAGED_MARKER);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function installLeftovers(agentDir) {
  try {
    return fs.readdirSync(agentDir).filter((name) => name.startsWith('.deepstack-installer'));
  } catch { return []; }
}

function journalExists(agentDir) {
  return fs.existsSync(path.join(agentDir, '.deepstack-installer.txn.json'));
}

function installHost(host, agentDir, source) {
  const res = runCli(['install', '--host', host, '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact']);
  return parseStdout(res);
}

function chmodSafe(target, mode) {
  if (!isWin) fs.chmodSync(target, mode);
}

test('P1-03 unified CLI blocks upgrade on locked writer lease for pi and minimax-code', (t) => {
  for (const host of ['pi', 'minimax-code']) {
    const sourceA = cloneSource(t, { version: '0.3.14' });
    const sourceB = cloneSource(t, { version: '0.3.15' });
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-' + host);
    assert.equal(installHost(host, agentDir, sourceA).ok, true);
    const lease = acquireWriter(repo, 'p103-test');
    assert.equal(lease.status, 'PASS');
    try {
      const before = snapshotTree(repo);
      const res = runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
      assert.equal(res.status, 1, host + ' upgrade must be blocked while writer lease is held');
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.status, 'BLOCKED');
      assert.ok(payload.plan.blockers.includes('writer-locked'), 'blockers: ' + JSON.stringify(payload.plan.blockers));
      assert.equal(statusOf(host, agentDir).version, '0.3.14');
      assert.equal(fs.existsSync(path.join(agentDir, host === 'minimax-code' ? '.deepstack.previous' : '.deepstack-pi.previous')), false);
      assert.deepEqual(snapshotTree(repo), before, 'repo evidence and lease state must be untouched');
    } finally {
      releaseWriter(repo, lease.token);
    }
    const upgraded = parseStdout(runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
    assert.equal(upgraded.ok, true);
    assert.equal(statusOf(host, agentDir).version, '0.3.15');
  }
});

test('P1-03 unified CLI blocks mutations on active writer ops and pending tasks/locks', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-pending');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);

  const op = addActiveOp(repo);
  const opRes = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(opRes.status, 1);
  const opPayload = parseJson(opRes);
  assert.equal(opPayload.status, 'BLOCKED');
  assert.ok(opPayload.plan.blockers.includes('writer-active-ops'), 'blockers: ' + JSON.stringify(opPayload.plan.blockers));
  assert.equal(statusOf('pi', agentDir).version, '0.3.15');
  fs.rmSync(op);

  const taskDir = addPendingTask(repo, 'T-pending', { lock: true, unfinished: true });
  const before = snapshotTree(repo);
  const pendingRes = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(pendingRes.status, 1);
  const pendingPayload = parseJson(pendingRes);
  assert.equal(pendingPayload.status, 'BLOCKED');
  assert.ok(pendingPayload.plan.blockers.includes('pending-task-locks'), 'blockers: ' + JSON.stringify(pendingPayload.plan.blockers));
  assert.ok(pendingPayload.plan.blockers.includes('pending-tasks'), 'blockers: ' + JSON.stringify(pendingPayload.plan.blockers));
  assert.equal(statusOf('pi', agentDir).version, '0.3.15');
  assert.deepEqual(snapshotTree(repo), before);
  fs.rmSync(path.join(taskDir, '.tx.lock'), { force: true });
  const unfinishedRes = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(unfinishedRes.status, 1);
  assert.ok(parseJson(unfinishedRes).plan.blockers.includes('pending-tasks'));
  // complete the task cleanly, then rollback succeeds
  fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ taskId: 'T-pending', attempt: 1 }) + '\n');
  const rolled = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(rolled.ok, true);
  assert.equal(statusOf('pi', agentDir).version, '0.3.14');
});

test('P1-03 safe uninstall requires verified repo and blocks on corrupt/unlocked-conflict writer states', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const repo = makeRepo(t);
  for (const host of ['pi', 'minimax-code']) {
    const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-uninstall-' + host);
    assert.equal(installHost(host, agentDir, source).ok, true);
    const noRepo = runCli(['uninstall', '--host', host, '--agent-dir', agentDir, '--apply', '--compact']);
    assert.equal(noRepo.status, 1, host + ' safe uninstall without --repo must be blocked');
    const noRepoPayload = parseJson(noRepo);
    assert.equal(noRepoPayload.status, 'BLOCKED');
    assert.ok(noRepoPayload.plan.blockers.includes('repo-not-checked'), 'blockers: ' + JSON.stringify(noRepoPayload.plan.blockers));
    assert.equal(fs.existsSync(path.join(agentDir, host === 'minimax-code' ? 'plugins' : 'extensions', host === 'minimax-code' ? 'deepstack' : 'deepstack-pi')), true);
  }
  const piDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-uninstall-pi-locked');
  assert.equal(installHost('pi', piDir, source).ok, true);
  const lease = acquireWriter(repo, 'p103-test');
  try {
    const res = runCli(['uninstall', '--host', 'pi', '--agent-dir', piDir, '--repo', repo, '--apply', '--compact']);
    assert.equal(res.status, 1);
    const payload = parseJson(res);
    assert.equal(payload.status, 'BLOCKED');
    assert.ok(payload.plan.blockers.includes('writer-locked'));
    assert.equal(statusOf('pi', piDir).installed, true);
  } finally {
    releaseWriter(repo, lease.token);
  }
  // EMPTY writer.lock state must fail closed
  fs.mkdirSync(path.join(repo, '.git', 'deepstack', 'writer.lock'), { recursive: true });
  const emptyRes = runCli(['uninstall', '--host', 'pi', '--agent-dir', piDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(emptyRes.status, 1);
  assert.ok(parseJson(emptyRes).plan.blockers.includes('writer-lease-empty'), JSON.stringify(parseJson(emptyRes).plan?.blockers));
  fs.rmdirSync(path.join(repo, '.git', 'deepstack', 'writer.lock'));
});

test('P1-03 force-remove uninstall preserves lock, active op, pending task, envelopes and evidence', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-force');
  assert.equal(installHost('pi', agentDir, source).ok, true);
  addPendingTask(repo, 'T-locked', { lock: true, unfinished: true });
  addActiveOp(repo);
  const lease = acquireWriter(repo, 'p103-test');
  try {
    const before = snapshotTree(repo);
    const res = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--force-remove', '--repo', repo, '--compact']));
    assert.equal(res.ok, true);
    assert.equal(res.removed, true);
    assert.equal(res.locksUntouched, true);
    assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi')), false);
    assert.deepEqual(snapshotTree(repo), before, 'force-remove must not delete or modify locks/envelopes/evidence');
    assert.equal(installLeftovers(agentDir).length, 0);
  } finally {
    releaseWriter(repo, lease.token);
  }
});

test('P1-03 owned-only uninstall preserves unowned agent resources, backup and repo evidence', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-owned');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
  const unownedSkill = path.join(agentDir, 'skills', 'user-skill');
  fs.mkdirSync(unownedSkill, { recursive: true });
  fs.writeFileSync(path.join(unownedSkill, 'SKILL.md'), 'user owned skill\n');
  const userNote = path.join(agentDir, 'docs', 'USER-NOTE.md');
  fs.writeFileSync(userNote, 'user note\n');
  const before = snapshotTree(repo);
  const res = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(res.ok, true);
  assert.equal(res.removed, true);
  assert.equal(res.locksUntouched, true);
  assert.equal(res.backupRetained, true);
  assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi')), false);
  assert.equal(fs.existsSync(path.join(agentDir, 'skills', 'deepstack')), false);
  assert.equal(fs.readFileSync(path.join(unownedSkill, 'SKILL.md'), 'utf8'), 'user owned skill\n');
  assert.equal(fs.readFileSync(userNote, 'utf8'), 'user note\n');
  assert.deepEqual(snapshotTree(repo), before);
  assert.equal(journalExists(agentDir), false);

  const mcodeDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-mcode-owned');
  assert.equal(installHost('minimax-code', mcodeDir, sourceA).ok, true);
  const mcodeRepo = makeRepo(t);
  const mcodeBefore = snapshotTree(mcodeRepo);
  const mcodeRes = parseStdout(runCli(['uninstall', '--host', 'minimax-code', '--agent-dir', mcodeDir, '--repo', mcodeRepo, '--apply', '--compact']));
  assert.equal(mcodeRes.ok, true);
  assert.equal(mcodeRes.removed, true);
  assert.equal(fs.existsSync(path.join(mcodeDir, 'plugins', 'deepstack')), false);
  assert.deepEqual(snapshotTree(mcodeRepo), mcodeBefore);
});

for (const host of ['pi', 'pi-web']) {
  test('P1-03 ' + host + ' rollback resource-restore failure fully recovers', (t) => {
    if (isWin) { t.skip('POSIX permission failure injection'); return; }
    const sourceA = cloneSource(t, { version: '0.3.14' });
    const sourceB = cloneSource(t, { version: '0.3.15' });
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-rollback-res');
    assert.equal(installHost(host, agentDir, sourceA).ok, true);
    assert.equal(parseStdout(runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
    const skillsDir = path.join(agentDir, 'skills');
    const skillFile = path.join(skillsDir, 'deepstack', 'SKILL.md');
    const docFile = path.join(agentDir, 'docs', 'HOST-CAPABILITIES.md');
    const newSkill = shaFile(skillFile);
    const newDoc = shaFile(docFile);
    chmodSafe(skillsDir, 0o555);
    try {
      const res = runCli(['rollback', '--host', host, '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
      assert.equal(res.status, 1, res.stdout);
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.recovered, true);
      assert.equal(statusOf(host, agentDir).status, 'INSTALLED_HEALTHY');
      assert.equal(statusOf(host, agentDir).version, '0.3.15');
      assert.equal(backupMarker(host, agentDir).version, '0.3.14');
      assert.equal(shaFile(skillFile), newSkill);
      assert.equal(shaFile(docFile), newDoc);
      assert.equal(journalExists(agentDir), false);
      assert.deepEqual(installLeftovers(agentDir), []);
    } finally {
      chmodSafe(skillsDir, 0o755);
    }
    const rolled = parseStdout(runCli(['rollback', '--host', host, '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
    assert.equal(rolled.ok, true);
    assert.equal(rolled.restoredVersion, '0.3.14');
    assert.equal(statusOf(host, agentDir).version, '0.3.14');
  });

  test('P1-03 ' + host + ' rollback target-rename failure recovers with nothing changed', (t) => {
    if (isWin) { t.skip('POSIX permission failure injection'); return; }
    const sourceA = cloneSource(t, { version: '0.3.14' });
    const sourceB = cloneSource(t, { version: '0.3.15' });
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-rollback-rename');
    assert.equal(installHost(host, agentDir, sourceA).ok, true);
    assert.equal(parseStdout(runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
    const parent = path.join(agentDir, 'extensions');
    const skillSha = shaFile(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md'));
    chmodSafe(parent, 0o555);
    try {
      const res = runCli(['rollback', '--host', host, '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
      assert.equal(res.status, 1, res.stdout);
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.recovered, true);
      assert.equal(statusOf(host, agentDir).status, 'INSTALLED_HEALTHY');
      assert.equal(statusOf(host, agentDir).version, '0.3.15');
      assert.equal(backupMarker(host, agentDir).version, '0.3.14');
      assert.equal(shaFile(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md')), skillSha);
      assert.equal(journalExists(agentDir), false);
      assert.deepEqual(installLeftovers(agentDir), []);
    } finally {
      chmodSafe(parent, 0o755);
    }
    const rolled = parseStdout(runCli(['rollback', '--host', host, '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
    assert.equal(rolled.ok, true);
  });

  test('P1-03 ' + host + ' upgrade failure rolls back the previous managed install', (t) => {
    if (isWin) { t.skip('POSIX permission failure injection'); return; }
    const sourceA = cloneSource(t, { version: '0.3.14' });
    const sourceB = cloneSource(t, { version: '0.3.15' });
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-upgrade-fail');
    assert.equal(installHost(host, agentDir, sourceA).ok, true);
    const skillDir = path.join(agentDir, 'skills', 'deepstack');
    const oldSkillSha = shaFile(path.join(skillDir, 'SKILL.md'));
    const oldDocSha = shaFile(path.join(agentDir, 'docs', 'HOST-CAPABILITIES.md'));
    chmodSafe(skillDir, 0o555);
    try {
      const res = runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
      assert.equal(res.status, 1, res.stdout);
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.rolledBackOnFailure, true, JSON.stringify(payload));
      assert.equal(payload.restoreReason, null);
      const status = statusOf(host, agentDir);
      assert.equal(status.status, 'INSTALLED_HEALTHY');
      assert.equal(status.version, '0.3.14');
      assert.equal(shaFile(path.join(skillDir, 'SKILL.md')), oldSkillSha);
      assert.equal(shaFile(path.join(agentDir, 'docs', 'HOST-CAPABILITIES.md')), oldDocSha);
      assert.equal(fs.existsSync(path.join(agentDir, '.deepstack-pi.previous')), false);
      assert.equal(journalExists(agentDir), false);
      assert.deepEqual(installLeftovers(agentDir), []);
    } finally {
      chmodSafe(skillDir, 0o755);
      chmodSafe(path.join(agentDir, 'skills', 'deepstack'), 0o755);
    }
  });
}

test('P1-03 rollback fails closed before mutation when backup resource payload is missing', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-missing-payload');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
  const backupSkillFile = path.join(agentDir, '.deepstack-pi.previous.agent-resources', 'skills', 'deepstack', 'SKILL.md');
  assert.equal(fs.existsSync(backupSkillFile), true, 'backup payload expected');
  fs.rmSync(backupSkillFile);
  const currentSkillSha = shaFile(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md'));
  const res = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(res.status, 1);
  const payload = parseJson(res);
  assert.equal(payload.ok, false);
  assert.match(String(payload.reason), /backup-resource-payload-missing/);
  assert.equal(statusOf('pi', agentDir).status, 'INSTALLED_HEALTHY');
  assert.equal(statusOf('pi', agentDir).version, '0.3.15');
  assert.equal(backupMarker('pi', agentDir).version, '0.3.14');
  assert.equal(shaFile(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md')), currentSkillSha);
  assert.equal(journalExists(agentDir), false);
});

test('P1-03 interrupted upgrade is recovered on the next CLI start', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-interrupt');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  const helper = path.join(tmpDir(t, 'ds-p103-helper-'), 'crash.mjs');
  fs.writeFileSync(helper, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { beginUpgradeTransaction } from " + JSON.stringify('file://' + path.join(ROOT, 'lib', 'installer.mjs')) + ";",
    "const agentDir = process.argv[2];",
    "const started = beginUpgradeTransaction({ host: 'pi', agentDir });",
    "if (!started.ok) process.exit(3);",
    "const target = path.join(agentDir, 'extensions', 'deepstack-pi');",
    "fs.rmSync(target, { recursive: true, force: true });",
    "fs.mkdirSync(target, { recursive: true });",
    "fs.writeFileSync(path.join(target, 'partial-crash.txt'), 'interrupted mid install');",
    "process.kill(process.pid, 'SIGKILL');",
    "",
  ].join('\n'));
  const child = spawnSync(process.execPath, [helper, agentDir], { encoding: 'utf8', shell: false, timeout: 60_000 });
  assert.notEqual(child.status, 0, 'child must be killed by SIGKILL');
  assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi', 'partial-crash.txt')), true);
  assert.equal(journalExists(agentDir), true);
  const before = snapshotTree(repo);
  const resumed = parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
  assert.equal(resumed.ok, true);
  assert.equal(resumed.recovery?.found, true);
  assert.equal(resumed.recovery?.recovered, true);
  assert.equal(statusOf('pi', agentDir).status, 'INSTALLED_HEALTHY');
  assert.equal(statusOf('pi', agentDir).version, '0.3.15');
  assert.equal(backupMarker('pi', agentDir).version, '0.3.14');
  assert.equal(journalExists(agentDir), false);
  assert.deepEqual(installLeftovers(agentDir), []);
  assert.deepEqual(snapshotTree(repo), before);
});

test('P1-03 pending transaction recovery failure blocks mutation', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-recovery-fail');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  // Create a genuine interrupted upgrade state, then break its backup marker so recovery cannot verify it.
  const helper = path.join(tmpDir(t, 'ds-p103-helper-'), 'crash2.mjs');
  fs.writeFileSync(helper, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { beginUpgradeTransaction } from " + JSON.stringify('file://' + path.join(ROOT, 'lib', 'installer.mjs')) + ";",
    "const agentDir = process.argv[2];",
    "if (!beginUpgradeTransaction({ host: 'pi', agentDir }).ok) process.exit(3);",
    "process.kill(process.pid, 'SIGKILL');",
    "",
  ].join('\n'));
  const child = spawnSync(process.execPath, [helper, agentDir], { encoding: 'utf8', shell: false, timeout: 60_000 });
  assert.notEqual(child.status, 0);
  assert.equal(journalExists(agentDir), true);
  fs.rmSync(path.join(agentDir, '.deepstack-pi.previous', MANAGED_MARKER));
  const res = runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
  assert.equal(res.status, 1);
  const payload = parseJson(res);
  assert.equal(payload.ok, false);
  assert.equal(payload.reason, 'transaction-recovery-failed');
  assert.equal(statusOf('pi', agentDir).version, '0.3.14');
  assert.equal(journalExists(agentDir), true, 'journal must remain for a later recovery attempt');
});

test('P1-03 uninstall target/resource failure injection recovers completely', (t) => {
  if (isWin) { t.skip('POSIX permission failure injection'); return; }
  const source = cloneSource(t, { version: '0.3.14' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-uninstall-fail');
  assert.equal(installHost('pi', agentDir, source).ok, true);
  const parent = path.join(agentDir, 'extensions');
  chmodSafe(parent, 0o555);
  try {
    const res = runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--force-remove', '--compact']);
    assert.equal(res.status, 1, res.stdout);
    const payload = parseJson(res);
    assert.equal(payload.ok, false);
    assert.equal(statusOf('pi', agentDir).status, 'INSTALLED_HEALTHY');
    assert.equal(statusOf('pi', agentDir).version, '0.3.14');
    assert.equal(journalExists(agentDir), false);
    assert.deepEqual(installLeftovers(agentDir), []);
  } finally {
    chmodSafe(parent, 0o755);
  }
  const skillsDir = path.join(agentDir, 'skills');
  const skillSha = shaFile(path.join(skillsDir, 'deepstack', 'SKILL.md'));
  chmodSafe(skillsDir, 0o555);
  try {
    const res = runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
    assert.equal(res.status, 1, res.stdout);
    const payload = parseJson(res);
    assert.equal(payload.ok, false);
    assert.equal(payload.recovered, true);
    assert.equal(statusOf('pi', agentDir).status, 'INSTALLED_HEALTHY');
    assert.equal(statusOf('pi', agentDir).version, '0.3.14');
    assert.equal(shaFile(path.join(skillsDir, 'deepstack', 'SKILL.md')), skillSha);
    assert.equal(journalExists(agentDir), false);
    assert.deepEqual(installLeftovers(agentDir), []);
  } finally {
    chmodSafe(skillsDir, 0o755);
  }
  const removed = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(path.join(agentDir, 'extensions', 'deepstack-pi')), false);
});

test('P1-03 interrupted rollback journal is reverted on the next CLI start', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-rollback-interrupt');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
  const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
  const backupDir = path.join(agentDir, '.deepstack-pi.previous');
  const asideDir = path.join(agentDir, '.deepstack-installer.aside-sim');
  const asideResourcesDir = path.join(agentDir, '.deepstack-installer-res-aside-sim');
  fs.renameSync(targetDir, asideDir);
  fs.renameSync(backupDir, targetDir);
  fs.writeFileSync(path.join(agentDir, '.deepstack-installer.txn.json'), JSON.stringify({
    schema: 1, op: 'rollback', host: 'pi', agentDir, targetDir, backupDir,
    backupAgentDir: null, allowUnmanagedTarget: false, force: false,
    asideDir, asideResourcesDir, movedResources: [], placedResources: [], stagedPaths: [],
    phase: 'target-restored', startedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  const res = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(res.ok, true);
  assert.equal(res.recovery?.result, 'reverted-interrupted-rollback');
  assert.equal(res.restoredVersion, '0.3.14');
  assert.equal(statusOf('pi', agentDir).status, 'INSTALLED_HEALTHY');
  assert.equal(statusOf('pi', agentDir).version, '0.3.14');
  assert.equal(journalExists(agentDir), false);
  assert.deepEqual(installLeftovers(agentDir), []);
});

test('P1-03 interrupted uninstall journal is reverted on the next CLI start', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-uninstall-interrupt');
  assert.equal(installHost('pi', agentDir, source).ok, true);
  const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
  const backupDir = path.join(agentDir, '.deepstack-pi.previous');
  const asideDir = path.join(agentDir, '.deepstack-installer.aside-sim');
  const asideResourcesDir = path.join(agentDir, '.deepstack-installer-res-aside-sim');
  fs.renameSync(targetDir, asideDir);
  fs.writeFileSync(path.join(agentDir, '.deepstack-installer.txn.json'), JSON.stringify({
    schema: 1, op: 'uninstall', host: 'pi', agentDir, targetDir, backupDir,
    backupAgentDir: null, asideDir, asideResourcesDir,
    movedResources: [], placedResources: [], stagedPaths: [],
    phase: 'target-aside', startedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  const res = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(res.ok, true);
  assert.equal(res.removed, true);
  assert.equal(res.recovery?.result, 'reverted-interrupted-uninstall');
  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(journalExists(agentDir), false);
  assert.deepEqual(installLeftovers(agentDir), []);
});

test('P1-03 preparing-phase crash keeps the previous rollback backup and dry-run does not mutate', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-p103-agent-'), 'agent-preparing-crash');
  assert.equal(installHost('pi', agentDir, sourceA).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
  const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
  const backupDir = path.join(agentDir, '.deepstack-pi.previous');
  const backupResDir = path.join(agentDir, '.deepstack-pi.previous.agent-resources');
  assert.equal(backupMarker('pi', agentDir).version, '0.3.14');
  const oldBackup = backupDir + '.old-sim';
  const oldRes = backupResDir + '.old-sim';
  // Simulate a crash inside createBackup after the uncommitted new backup was swapped into place but before backup-ready.
  fs.renameSync(backupDir, oldBackup);
  fs.cpSync(targetDir, backupDir, { recursive: true });
  fs.renameSync(backupResDir, oldRes);
  fs.mkdirSync(backupResDir, { recursive: true });
  fs.writeFileSync(path.join(backupResDir, 'resources.json'), JSON.stringify({ schema: 1, skills: [], files: [] }) + '\n');
  fs.writeFileSync(path.join(agentDir, '.deepstack-installer.txn.json'), JSON.stringify({
    schema: 1, op: 'upgrade', phase: 'preparing', host: 'pi', agentDir, targetDir, backupDir,
    backupAgentDir: backupResDir, startedAt: new Date().toISOString(),
  }, null, 2) + '\n');
  const before = snapshotTree(agentDir);
  // Dry-run must not recover or touch host state.
  const dry = parseJson(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--compact']));
  assert.equal(dry.recovery?.skipped, true);
  assert.deepEqual(snapshotTree(agentDir), before);
  assert.equal(journalExists(agentDir), true);
  // Applying recovery restores the previous 0.3.14 rollback slot instead of discarding it, then rolls back to 0.3.14.
  const res = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(res.ok, true);
  assert.equal(res.recovery?.result, 'discarded-incomplete-preparation');
  assert.equal(res.restoredVersion, '0.3.14');
  assert.equal(statusOf('pi', agentDir).version, '0.3.14');
  assert.equal(fs.existsSync(oldBackup), false);
  assert.equal(fs.existsSync(oldRes), false);
  assert.equal(journalExists(agentDir), false);
  assert.deepEqual(installLeftovers(agentDir), []);
});

test('P2-02 unified install refuses to overwrite an existing managed install for pi, pi-web and minimax-code', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeRepo(t);
  for (const host of ['pi', 'pi-web', 'minimax-code']) {
    const agentDir = path.join(tmpDir(t, 'ds-p202-agent-'), 'agent-' + host);
    const fresh = installHost(host, agentDir, sourceA);
    assert.equal(fresh.ok, true, host + ' first install must remain compatible');
    const backupDir = path.join(agentDir, host === 'minimax-code' ? '.deepstack.previous' : '.deepstack-pi.previous');
    const before = snapshotTree(agentDir);
    for (const extra of [[], ['--force']]) {
      const res = runCli(['install', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--apply', '--compact', ...extra]);
      assert.equal(res.status, 1, host + ' install over managed target must be blocked ' + JSON.stringify(extra));
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.status, 'BLOCKED');
      assert.equal(payload.plan.targetState, 'managed');
      assert.ok(payload.plan.blockers.includes('managed-target-use-upgrade'), 'blockers: ' + JSON.stringify(payload.plan.blockers));
      assert.deepEqual(snapshotTree(agentDir), before, 'managed install must be untouched');
      assert.equal(fs.existsSync(backupDir), false);
      assert.equal(targetMarker(host, agentDir).version, '0.3.14');
    }
    const upgraded = parseStdout(runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
    assert.equal(upgraded.ok, true);
    assert.equal(statusOf(host, agentDir).version, '0.3.15');
  }
});

test('recoverBeforeMutation does not bypass repo readiness on active writer, pending tasks or unknown state', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });

  // Active writer lease blocks startup recovery for all three hosts; clearing it lets recovery proceed.
  for (const host of ['pi', 'pi-web', 'minimax-code']) {
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p202-order-'), 'agent-writer-' + host);
    assert.equal(installHost(host, agentDir, sourceA).ok, true);
    assert.equal(beginUpgradeTransaction({ host, agentDir }).ok, true);
    assert.equal(journalExists(agentDir), true);
    const before = snapshotTree(agentDir);
    const lease = acquireWriter(repo, 'p202-order');
    assert.equal(lease.status, 'PASS');
    try {
      const res = runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
      assert.equal(res.status, 1, host + ' upgrade must be blocked while writer lease is held');
      const payload = parseJson(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.status, 'BLOCKED');
      assert.equal(payload.reason, 'recovery-blocked-repo-not-ready');
      assert.ok(payload.blockers.includes('writer-locked'), 'blockers: ' + JSON.stringify(payload.blockers));
      assert.equal(payload.recovery?.skipped, true);
      assert.deepEqual(snapshotTree(agentDir), before, 'startup recovery must not mutate host state while blocked');
      assert.equal(journalExists(agentDir), true);
      assert.equal(statusOf(host, agentDir).version, '0.3.14');
    } finally {
      releaseWriter(repo, lease.token);
    }
    const resumed = parseStdout(runCli(['upgrade', '--host', host, '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
    assert.equal(resumed.ok, true);
    assert.equal(resumed.recovery?.found, true);
    assert.equal(resumed.recovery?.recovered, true);
    assert.equal(statusOf(host, agentDir).version, '0.3.15');
  }

  // Unfinished task + task lock blocks recovery of an interrupted rollback; completing it lets rollback recover.
  {
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p202-order-'), 'agent-pending-rollback');
    assert.equal(installHost('pi', agentDir, sourceA).ok, true);
    assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
    const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
    const backupDir = path.join(agentDir, '.deepstack-pi.previous');
    const asideDir = path.join(agentDir, '.deepstack-installer.aside-sim');
    const asideResourcesDir = path.join(agentDir, '.deepstack-installer-res-aside-sim');
    fs.renameSync(targetDir, asideDir);
    fs.renameSync(backupDir, targetDir);
    fs.writeFileSync(path.join(agentDir, '.deepstack-installer.txn.json'), JSON.stringify({
      schema: 1, op: 'rollback', host: 'pi', agentDir, targetDir, backupDir,
      backupAgentDir: null, allowUnmanagedTarget: false, force: false,
      asideDir, asideResourcesDir, movedResources: [], placedResources: [], stagedPaths: [],
      phase: 'target-restored', startedAt: new Date().toISOString(),
    }, null, 2) + '\n');
    const taskDir = addPendingTask(repo, 'T-p202-pending', { lock: true, unfinished: true });
    const before = snapshotTree(agentDir);
    const blocked = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
    assert.equal(blocked.status, 1);
    const payload = parseJson(blocked);
    assert.equal(payload.status, 'BLOCKED');
    assert.equal(payload.reason, 'recovery-blocked-repo-not-ready');
    assert.ok(payload.blockers.includes('pending-task-locks'), 'blockers: ' + JSON.stringify(payload.blockers));
    assert.ok(payload.blockers.includes('pending-tasks'), 'blockers: ' + JSON.stringify(payload.blockers));
    assert.deepEqual(snapshotTree(agentDir), before, 'interrupted rollback must stay untouched while blocked');
    assert.equal(journalExists(agentDir), true);
    fs.writeFileSync(path.join(taskDir, '1.terminal.json'), JSON.stringify({ taskId: 'T-p202-pending', attempt: 1 }) + '\n');
    fs.rmSync(path.join(taskDir, '.tx.lock'), { force: true });
    const recovered = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
    assert.equal(recovered.ok, true);
    assert.equal(statusOf('pi', agentDir).version, '0.3.14');
    assert.equal(journalExists(agentDir), false);
  }

  // Unknown writer state (EMPTY lease) blocks recovery for minimax-code; removing it lets recovery proceed.
  {
    const repo = makeRepo(t);
    const agentDir = path.join(tmpDir(t, 'ds-p202-order-'), 'agent-unknown-mcode');
    assert.equal(installHost('minimax-code', agentDir, sourceA).ok, true);
    assert.equal(beginUpgradeTransaction({ host: 'minimax-code', agentDir }).ok, true);
    const before = snapshotTree(agentDir);
    fs.mkdirSync(path.join(repo, '.git', 'deepstack', 'writer.lock'), { recursive: true });
    try {
      const blocked = runCli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
      assert.equal(blocked.status, 1);
      const payload = parseJson(blocked);
      assert.equal(payload.status, 'BLOCKED');
      assert.equal(payload.reason, 'recovery-blocked-repo-not-ready');
      assert.ok(payload.blockers.includes('writer-lease-empty'), 'blockers: ' + JSON.stringify(payload.blockers));
      assert.deepEqual(snapshotTree(agentDir), before);
      assert.equal(journalExists(agentDir), true);
    } finally {
      fs.rmdirSync(path.join(repo, '.git', 'deepstack', 'writer.lock'));
    }
    const resumed = parseStdout(runCli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
    assert.equal(resumed.ok, true);
    assert.equal(resumed.recovery?.recovered, true);
    assert.equal(statusOf('minimax-code', agentDir).version, '0.3.15');
  }
});
