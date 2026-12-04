import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireWriter, verifyWriter, releaseWriter, inspectWriter, breakWriter } from '../lib/writer-lease.mjs';

// Every race here is exercised by real OS processes. Fault injection (holding or killing inside a
// specific fs call) is done with `--import` preload modules, so production code has no test hooks.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'writer-lease.mjs');
const LIB = path.join(ROOT, 'lib', 'writer-lease.mjs');

const HOLD_UNLINK = `
import fs from 'node:fs';
const original = fs.unlinkSync;
const holdMs = Number(process.env.DEEPSTACK_TEST_HOLD_MS || 0);
const marker = process.env.DEEPSTACK_TEST_HOLD_READY;
let held = false;
fs.unlinkSync = function (...args) {
  if (!held && holdMs > 0 && String(args[0]).includes('writer.lock')) {
    held = true;
    if (marker) fs.writeFileSync(marker, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  }
  return original.apply(fs, args);
};`;
const KILL_AT = `
import fs from 'node:fs';
const step = process.env.DEEPSTACK_TEST_KILL_STEP;
const inLease = (target) => String(target).includes('writer.lock');
const kill = () => process.kill(process.pid, 'SIGKILL');
const { mkdirSync, openSync, writeFileSync, closeSync, writeSync } = fs;
let leaseFd = null;
fs.mkdirSync = function (...args) {
  const out = mkdirSync.apply(fs, args);
  if (step === 'mkdir' && inLease(args[0])) kill();
  return out;
};
fs.openSync = function (...args) {
  const fd = openSync.apply(fs, args);
  if (inLease(args[0])) leaseFd = fd;
  if (step === 'open' && inLease(args[0])) kill();
  return fd;
};
fs.writeFileSync = function (file, data, ...rest) {
  if (step === 'write' && file === leaseFd) {
    const text = String(data);
    writeSync(file, text.slice(0, Math.floor(text.length / 2)));
    kill();
  }
  return writeFileSync.call(fs, file, data, ...rest);
};
fs.closeSync = function (fd) {
  const out = closeSync.call(fs, fd);
  if (step === 'close' && fd === leaseFd) kill();
  return out;
};
const { linkSync } = fs;
fs.linkSync = function (...args) {
  const out = linkSync.apply(fs, args);
  // The member is published by link(): killing here leaves a COMPLETE member behind.
  if (step === 'link' && inLease(args[1])) kill();
  return out;
};`;
const CHURN = `
// A Windows absolute path (D:\\...) is not a valid ESM specifier; only file URLs are.
import { acquireWriter, verifyWriter, releaseWriter } from ${JSON.stringify(pathToFileURL(LIB).href)};
const [repo, name, iterationsText] = process.argv.slice(2);
let acquired = 0;
const violations = [];
// Safety is the invariant under test; fairness is not. Each acquire spawns git, so on a small
// Windows runner one child can lose every race for several seconds while the others churn.
const deadline = Date.now() + 20_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let index = 0;
while (index < Number(iterationsText) || (acquired === 0 && Date.now() < deadline)) {
  index += 1;
  const lease = acquireWriter(repo, name);
  if (lease.status === 'PASS') {
    acquired += 1;
    if (verifyWriter(repo, lease.token).status !== 'PASS') violations.push('lost-lease-while-held');
    if (releaseWriter(repo, lease.token).status !== 'PASS') violations.push('release-failed');
  } else {
    if (lease.reason === 'acquire-interrupted-retry') violations.push('unexpected-unknown');
    // Break lockstep so the holder can finish instead of all contenders retrying at once.
    Atomics.wait(sleeper, 0, 0, 1 + (index % 3));
  }
}
console.log(JSON.stringify({ name, acquired, attempts: index, violations }));
`;

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-lease-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const repo = path.join(root, 'work');
  git(root, 'init', '-q', '-b', 'main', repo);
  const dir = path.join(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'deepstack', 'writer.lock');
  return { root, repo, dir };
}
function preload(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
function members(dir) {
  try { return fs.readdirSync(dir).filter((name) => !name.startsWith('.')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
function cli(repo, args, options = {}) {
  const result = spawnSync(process.execPath, [...(options.import ?? []).flatMap((p) => ['--import', pathToFileURL(p).href]), CLI, ...args], {
    encoding: 'utf8', env: { ...process.env, ...options.env },
  });
  return { code: result.status, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}
function startCli(repo, args, options = {}) {
  const child = spawn(process.execPath, [...(options.import ?? []).flatMap((p) => ['--import', pathToFileURL(p).href]), CLI, ...args], {
    env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (data) => { out += data; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out: out.trim() })));
  return { child, done };
}
const json = (result) => JSON.parse(result.out);
async function waitFor(file, ms = 10_000) {
  const until = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const recover = (repo) => breakWriter(repo, { force: true, reason: 'manual recovery after crash', expectId: 'unknown' });

test('lease basics: single holder, token is the only ownership proof', (t) => {
  const { repo } = fixture(t);
  assert.deepEqual(inspectWriter(repo), { status: 'UNLOCKED', held: false });
  assert.equal(acquireWriter(repo, 'bad owner!').status, 'FAIL');
  assert.equal(acquireWriter(repo, 'one-agent').status, 'PASS');
  assert.equal(acquireWriter(repo, 'other-agent').status, 'BLOCKED');
  assert.equal(verifyWriter(repo, 'wrong-token').status, 'FAIL');
  assert.equal(verifyWriter(repo, undefined).status, 'FAIL');
  assert.equal(releaseWriter(repo, 'wrong-token').status, 'FAIL');
  assert.equal(inspectWriter(repo).owner, 'one-agent');
  const held = inspectWriter(repo);
  assert.equal(held.status, 'LOCKED');
  assert.equal(held.held, true);
  assert.equal(held.pid, process.pid);
  assert.equal(held.acquirePidAlive, true);
  assert.equal('token' in held, false);
  assert.equal(breakWriter(repo, { force: true, reason: 'no id given' }).status, 'FAIL');
  assert.equal(breakWriter(repo, { force: true, reason: 'wrong id', expectId: 'not-the-lease' }).reason, 'lease-changed-reinspect');
  assert.equal(inspectWriter(repo).id, held.id);
});
test('release is idempotently refused once the lease is gone and the slot is reusable', (t) => {
  const { repo } = fixture(t);
  const a = acquireWriter(repo, 'one-agent');
  assert.equal(releaseWriter(repo, a.token).status, 'PASS');
  assert.equal(releaseWriter(repo, a.token).reason, 'writer-lease-not-held');
  assert.deepEqual(inspectWriter(repo), { status: 'UNLOCKED', held: false });
  assert.equal(breakWriter(repo, { force: true, reason: 'nothing to break', expectId: 'unknown' }).broken, false);
  assert.equal(acquireWriter(repo, 'next-agent').status, 'PASS');
});
test('a foreign file or junk inside the lease path is never stolen, only broken by a human', (t) => {
  const { repo, dir } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(acquireWriter(repo, 'bystander').status, 'BLOCKED');
  assert.equal(inspectWriter(repo).status, 'EMPTY');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'junk');
  assert.equal(acquireWriter(repo, 'bystander').status, 'BLOCKED');
  assert.equal(inspectWriter(repo).status, 'CORRUPT');
  assert.equal(recover(repo).status, 'PASS');
  assert.equal(acquireWriter(repo, 'one-agent').status, 'PASS');
  const held = inspectWriter(repo);
  fs.writeFileSync(path.join(dir, '.DS_Store'), 'finder metadata');
  assert.equal(inspectWriter(repo).status, 'LOCKED');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'junk');
  assert.equal(inspectWriter(repo).status, 'CORRUPT');
  assert.equal(breakWriter(repo, { force: true, reason: 'clear junk', expectId: 'unknown' }).status, 'FAIL');
  assert.equal(breakWriter(repo, { force: true, reason: 'clear junk', expectId: held.id }).previousOwner, 'one-agent');
});
test('a v0.3.6 file lock is fail-closed and recoverable through break --expect-id unknown', (t) => {
  const { repo, dir } = fixture(t);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, JSON.stringify({ schema: 1, owner: 'v036-agent', pid: 1, token: 'legacy-secret' }));
  const status = inspectWriter(repo);
  assert.equal(status.status, 'CORRUPT');
  assert.equal(status.held, true);
  assert.equal(status.id, 'unknown');
  assert.equal(acquireWriter(repo, 'bystander').status, 'BLOCKED');
  assert.equal(verifyWriter(repo, 'legacy-secret').status, 'FAIL');
  assert.equal(recover(repo).broken, true);
  assert.equal(acquireWriter(repo, 'next-agent').status, 'PASS');
});
test('status describes the short-lived acquiring CLI and never reads as "holder is dead"', (t) => {
  const { repo } = fixture(t);
  const acquired = json(cli(repo, ['acquire', repo, 'cli-agent']));
  const result = cli(repo, ['status', repo]);
  const status = json(result);
  assert.equal(result.code, 0);
  assert.equal(status.owner, 'cli-agent');
  assert.equal(status.id, acquired.id);
  assert.equal(status.pid, acquired.pid);
  // The CLI that created the lease has exited; that carries no information about the owning agent session.
  assert.equal(status.acquirePidAlive, false);
  assert.equal(typeof status.ppid, 'number');
  assert.match(status.pidSemantics, /never transfers ownership/);
  assert.equal(status.break, `--force --reason <text> --expect-id ${acquired.id}`);
  assert.equal(result.out.includes(acquired.token), false);
  assert.equal(json(cli(repo, ['verify', repo], { env: { DEEPSTACK_WRITER_TOKEN: acquired.token } })).status, 'PASS');
  assert.equal(cli(repo, ['status', path.join(repo, 'not-a-repo')]).code, 3);
});
test('sixteen processes race for one lease: exactly one wins and the winner keeps it', async (t) => {
  const { repo, dir } = fixture(t);
  const racers = Array.from({ length: 16 }, (_, index) => startCli(repo, ['acquire', repo, `racer-${index}`]));
  const results = await Promise.all(racers.map((racer) => racer.done));
  const winners = results.map((result) => json(result)).filter((lease) => lease.status === 'PASS');
  const losers = results.map((result) => json(result)).filter((lease) => lease.status !== 'PASS');
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.out)));
  assert.equal(losers.length, 15);
  assert.ok(losers.every((lease) => lease.status === 'BLOCKED' && lease.reason === 'other-or-stale-writer-lease'));
  assert.equal(members(dir).length, 1);
  assert.equal(inspectWriter(repo).owner, winners[0].owner);
  assert.equal(verifyWriter(repo, winners[0].token).status, 'PASS');
  assert.equal(acquireWriter(repo, 'late-agent').status, 'BLOCKED');
});
test('a stale release racing with break + reacquire never deletes the replacement lease', async (t) => {
  const { repo, dir, root } = fixture(t);
  const hold = preload(root, 'hold-unlink.mjs', HOLD_UNLINK);
  const marker = path.join(root, 'held');
  const a = acquireWriter(repo, 'agent-A');
  // A believes it still holds the lease and starts releasing: token check passed, unlink pending.
  const stale = startCli(repo, ['release', repo], {
    import: [hold], env: { DEEPSTACK_WRITER_TOKEN: a.token, DEEPSTACK_TEST_HOLD_MS: 800, DEEPSTACK_TEST_HOLD_READY: marker },
  });
  await waitFor(marker);
  assert.equal(breakWriter(repo, { force: true, reason: 'confirmed takeover', expectId: a.id }).broken, true);
  const b = acquireWriter(repo, 'agent-B');
  assert.equal(b.status, 'PASS');
  const released = json(await stale.done);
  assert.equal(released.status, 'PASS');
  assert.equal(released.replacedBy, b.id);
  // B still owns the lease and no third writer can get in.
  assert.equal(verifyWriter(repo, b.token).status, 'PASS');
  assert.equal(acquireWriter(repo, 'agent-C').status, 'BLOCKED');
  assert.deepEqual(members(dir), [`${b.id}.json`]);
});
test('break held inside unlink blocks contenders until the directory is actually gone', async (t) => {
  const { repo, dir, root } = fixture(t);
  const hold = preload(root, 'hold-unlink.mjs', HOLD_UNLINK);
  const marker = path.join(root, 'held');
  const a = acquireWriter(repo, 'agent-A');
  const breaking = startCli(repo, ['break', repo, '--force', '--reason', 'confirmed takeover', '--expect-id', a.id], {
    import: [hold], env: { DEEPSTACK_TEST_HOLD_MS: 800, DEEPSTACK_TEST_HOLD_READY: marker },
  });
  await waitFor(marker);
  assert.equal(acquireWriter(repo, 'agent-C').status, 'BLOCKED');
  assert.equal(json(await breaking.done).broken, true);
  assert.deepEqual(members(dir), []);
  assert.equal(acquireWriter(repo, 'agent-C').status, 'PASS');
});
test('old token replay cannot release or disturb the next writer', async (t) => {
  const { repo, dir } = fixture(t);
  const a = acquireWriter(repo, 'agent-A');
  assert.equal(releaseWriter(repo, a.token).status, 'PASS');
  assert.equal(releaseWriter(repo, a.token).status, 'FAIL');
  const b = acquireWriter(repo, 'agent-B');
  const replays = [
    ...Array.from({ length: 6 }, () => startCli(repo, ['release', repo], { env: { DEEPSTACK_WRITER_TOKEN: a.token } })),
    ...Array.from({ length: 6 }, () => startCli(repo, ['verify', repo], { env: { DEEPSTACK_WRITER_TOKEN: a.token } })),
  ];
  const results = await Promise.all(replays.map((replay) => replay.done));
  assert.ok(results.every((result) => result.code === 1 && json(result).reason === 'writer-lease-not-held'));
  assert.equal(verifyWriter(repo, b.token).status, 'PASS');
  assert.equal(acquireWriter(repo, 'agent-C').status, 'BLOCKED');
  assert.deepEqual(members(dir), [`${b.id}.json`]);
});
test('break is bound to the lease a human actually inspected', (t) => {
  const { repo } = fixture(t);
  const a = acquireWriter(repo, 'agent-A');
  const observed = inspectWriter(repo).id;
  assert.equal(releaseWriter(repo, a.token).status, 'PASS');
  const b = acquireWriter(repo, 'agent-B');
  // The human looked at A's lease minutes ago; B has acquired since.
  const staleObservation = breakWriter(repo, { force: true, reason: 'confirmed dead agent', expectId: observed });
  assert.equal(staleObservation.status, 'FAIL');
  assert.equal(staleObservation.reason, 'lease-changed-reinspect');
  assert.equal(staleObservation.id, b.id);
  assert.equal(verifyWriter(repo, b.token).status, 'PASS');
  assert.equal(breakWriter(repo, { force: true, reason: 'confirmed dead agent' }).reason, 'expect-id-required');
  assert.equal(verifyWriter(repo, b.token).status, 'PASS');
  assert.equal(breakWriter(repo, { force: true, reason: 'confirmed dead agent', expectId: b.id }).previousOwner, 'agent-B');
  assert.deepEqual(inspectWriter(repo), { status: 'UNLOCKED', held: false });
});
test('the lease spans every worktree of one Git common dir', (t) => {
  const { root, repo } = fixture(t);
  const other = path.join(root, 'wt2');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', other);
  fs.mkdirSync(path.join(other, 'sub'));
  const a = acquireWriter(repo, 'wt1-agent');
  assert.equal(a.status, 'PASS');
  assert.equal(acquireWriter(other, 'wt2-agent').status, 'BLOCKED');
  assert.equal(acquireWriter(path.join(other, 'sub'), 'wt2-agent').status, 'BLOCKED');
  assert.equal(verifyWriter(other, a.token).status, 'PASS');
  assert.equal(inspectWriter(path.join(other, 'sub')).id, a.id);
  assert.equal(releaseWriter(other, a.token).status, 'PASS');
  assert.equal(acquireWriter(path.join(other, 'sub'), 'wt2-agent').status, 'PASS');
  assert.equal(acquireWriter(repo, 'wt1-agent').status, 'BLOCKED');
});
test('SIGKILL at every acquire boundary leaves a fail-closed state that only a human can clear', async (t) => {
  const { repo, dir, root } = fixture(t);
  const killAt = preload(root, 'kill-at.mjs', KILL_AT);
  // The publish is tmp -> fsync -> link: kills before `link` leave the directory EMPTY (a
  // dot-named temporary is not a member); a kill after `link` leaves a COMPLETE member.
  const steps = ['mkdir', 'open', 'write', 'close', 'link'];
  for (const step of steps) {
    const result = cli(repo, ['acquire', repo, 'crashed-agent'], { import: [killAt], env: { DEEPSTACK_TEST_KILL_STEP: step } });
    assert.notEqual(result.code, 0, `${step}: process must be killed`);
    const status = inspectWriter(repo);
    // No surviving process ever received a token, and nobody may steal the slot automatically.
    assert.equal(acquireWriter(repo, 'bystander').status, 'BLOCKED', step);
    assert.equal(verifyWriter(repo, 'any').status, 'FAIL', step);
    if (step === 'mkdir') {
      assert.equal(status.status, 'EMPTY', step);
      assert.equal(status.held, false);
      assert.equal(status.id, 'unknown');
      assert.equal(recover(repo).broken, true);
    } else if (step === 'link') {
      assert.equal(status.status, 'LOCKED', step);
      assert.equal(status.owner, 'crashed-agent');
      assert.equal(status.acquirePidAlive, false);
      assert.equal(breakWriter(repo, { force: true, reason: 'clear orphan', expectId: 'unknown' }).status, 'FAIL');
      assert.equal(breakWriter(repo, { force: true, reason: 'clear orphan', expectId: status.id }).previousOwner, 'crashed-agent');
    } else {
      // The member is published atomically (tmp + fsync + link), so a kill between open and link
      // can only leave the lease directory EMPTY (a dot-named temporary is not a member). The old
      // half-written CORRUPT member — unreadable to concurrent readers and clearable only by a
      // human — can no longer exist at these boundaries. Fail-closed is unchanged: the bystander
      // is still blocked and recovery is still explicit.
      assert.equal(status.status, 'EMPTY', step);
      assert.equal(status.held, false, step);
      assert.equal(status.id, 'unknown', step);
      assert.equal(recover(repo).broken, true, step);
    }
    assert.deepEqual(members(dir), [], step);
    const recovered = acquireWriter(repo, 'after-recovery');
    assert.equal(recovered.status, 'PASS', step);
    assert.equal(releaseWriter(repo, recovered.token).status, 'PASS', step);
  }
});
test('six processes churning acquire/verify/release never share the lease', async (t) => {
  const { repo, dir, root } = fixture(t);
  const script = preload(root, 'churn.mjs', CHURN);
  const workers = 6;
  const iterations = Number(process.env.DEEPSTACK_LEASE_SOAK) ? 300 : 60;
  const children = Array.from({ length: workers }, (_, index) => {
    const child = spawn(process.execPath, [script, repo, `churn-${index}`, String(iterations)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { err += data; });
    return { child, out: () => out, err: () => err };
  });
  let samples = 0;
  let maxMembers = 0;
  const observer = (async () => {
    while (children.some((entry) => entry.child.exitCode === null)) {
      try { maxMembers = Math.max(maxMembers, members(dir).length); } catch { /* directory being removed */ }
      samples += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  const reports = await Promise.all(children.map((entry) => new Promise((resolve, reject) => {
    entry.child.on('close', (code) => (code === 0 ? resolve(JSON.parse(entry.out())) : reject(new Error(`churn exited ${code}: ${entry.out()}${entry.err()}`))));
  })));
  await observer;
  for (const report of reports) {
    assert.deepEqual(report.violations, [], report.name);
    assert.ok(report.acquired >= 1, `${report.name} never obtained the lease after ${report.attempts} attempts; state=${JSON.stringify(inspectWriter(repo))}`);
  }
  assert.ok(samples > 10, 'observer must actually sample during the churn');
  assert.equal(maxMembers, 1, 'two live lease members were observed at once');
  assert.deepEqual(inspectWriter(repo), { status: 'UNLOCKED', held: false });
});
test('token at rest: the lock member holds only a SHA-256 digest, never the raw token', (t) => {
  const { repo, dir } = fixture(t);
  const lease = acquireWriter(repo, 'digest-agent');
  assert.equal(lease.status, 'PASS');
  const [name] = members(dir);
  const body = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  // The raw token exists only in the acquire result; a disk read must not yield a usable credential.
  assert.equal('token' in body, false);
  assert.equal(body.schema, 3);
  assert.match(body.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(body.tokenHash, crypto.createHash('sha256').update(lease.token).digest('hex'));
});
test('a disk-only reader cannot impersonate the writer: the digest is not a credential', (t) => {
  const { repo, dir } = fixture(t);
  const lease = acquireWriter(repo, 'honest-agent');
  const [name] = members(dir);
  const diskBody = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  // Everything an independent same-UID session can obtain is on disk; none of it verifies,
  // while the real token (environment only) does.
  assert.equal(verifyWriter(repo, diskBody.tokenHash).status, 'FAIL');
  assert.equal(verifyWriter(repo, diskBody.id).status, 'FAIL');
  assert.equal(verifyWriter(repo, JSON.stringify(diskBody)).status, 'FAIL');
  assert.equal(releaseWriter(repo, diskBody.tokenHash).status, 'FAIL');
  assert.equal(verifyWriter(repo, lease.token).status, 'PASS');
  assert.equal(releaseWriter(repo, lease.token).status, 'PASS');
});
test('a v0.3.7 plaintext member (schema 2) is fail-closed and recoverable through break', (t) => {
  const { repo, dir } = fixture(t);
  const legacyId = '1b3f9c2a-4d5e-6f70-8a9b-0c1d2e3f4a5b';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${legacyId}.json`), JSON.stringify({
    schema: 2, id: legacyId, owner: 'v037-agent', token: 'legacy-plaintext-secret', pid: 1, ppid: 1,
    cwd: repo, acquiredAt: new Date().toISOString(), scope: 'local-git-common-dir',
  }));
  const status = inspectWriter(repo);
  assert.equal(status.status, 'CORRUPT');
  assert.equal(status.id, 'unknown');
  assert.match(status.hint, /pre-0\.3\.8/, 'the CORRUPT hint must warn about old binaries one-step breaking healthy leases');
  assert.equal(acquireWriter(repo, 'bystander').status, 'BLOCKED');
  // The plaintext of a foreign-format lease is not honored as a credential — not for verify,
  // and not for release either: a holder that upgraded mid-lease can only recover through break.
  assert.equal(verifyWriter(repo, 'legacy-plaintext-secret').status, 'FAIL');
  assert.equal(releaseWriter(repo, 'legacy-plaintext-secret').reason, 'writer-lease-not-held');
  assert.equal(recover(repo).broken, true);
  assert.equal(acquireWriter(repo, 'next-agent').status, 'PASS');
});
test('a mixed schema-2 + schema-3 directory recovers in two steps and never blindly deletes the valid lease', (t) => {
  const { repo, dir } = fixture(t);
  // A valid v0.3.8 lease, then a v0.3.7-style plaintext member lands next to it (mixed directory).
  const held = acquireWriter(repo, 'v038-agent');
  assert.equal(held.status, 'PASS');
  const legacyId = '2a4e8c6b-4d5e-6f70-8a9b-0c1d2e3f4a5c';
  fs.writeFileSync(path.join(dir, `${legacyId}.json`), JSON.stringify({
    schema: 2, id: legacyId, owner: 'v037-agent', token: 'legacy-plaintext-secret', pid: 1, ppid: 1,
    cwd: repo, acquiredAt: new Date().toISOString(), scope: 'local-git-common-dir',
  }));
  assert.equal(inspectWriter(repo).status, 'CORRUPT');
  assert.equal(inspectWriter(repo).reason, 'multiple-lease-members');
  // Step 1 (--expect-id unknown): only the foreign schema-2 member is removed; the valid lease
  // survives and its real id surfaces for the human's second, inspected break.
  const step1 = breakWriter(repo, { force: true, reason: 'mixed-version recovery step 1', expectId: 'unknown' });
  assert.equal(step1.status, 'FAIL');
  assert.equal(step1.reason, 'lease-changed-reinspect');
  assert.equal(step1.id, held.id, 'step 1 must surface the surviving valid lease id');
  assert.deepEqual(members(dir), [`${held.id}.json`], 'step 1 removes only the schema-2 member');
  assert.equal(inspectWriter(repo).status, 'LOCKED');
  assert.equal(verifyWriter(repo, held.token).status, 'PASS', 'the valid lease still verifies after step 1');
  // Step 2: the human breaks exactly the id step 1 surfaced.
  const step2 = breakWriter(repo, { force: true, reason: 'mixed-version recovery step 2', expectId: held.id });
  assert.equal(step2.status, 'PASS');
  assert.equal(step2.previousOwner, 'v038-agent');
  assert.deepEqual(members(dir), []);
  assert.equal(acquireWriter(repo, 'next-agent').status, 'PASS');
});
test('after a v0.3.7 release empties the directory, the current schema takes over with no plaintext residue', (t) => {
  const { repo, dir } = fixture(t);
  const legacyId = '3b5f9d7c-4d5e-6f70-8a9b-0c1d2e3f4a5d';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${legacyId}.json`), JSON.stringify({
    schema: 2, id: legacyId, owner: 'v037-agent', token: 'legacy-plaintext-secret', pid: 1, ppid: 1,
    cwd: repo, acquiredAt: new Date().toISOString(), scope: 'local-git-common-dir',
  }));
  // The v0.3.7 release semantics: unlink the member, then rmdir when empty.
  fs.rmSync(path.join(dir, `${legacyId}.json`));
  fs.rmdirSync(dir);
  const lease = acquireWriter(repo, 'post-upgrade-agent');
  assert.equal(lease.status, 'PASS');
  const [name] = members(dir);
  const body = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  assert.equal(body.schema, 3);
  assert.equal('token' in body, false);
  const deepstackDir = path.dirname(dir);
  const files = [];
  const stack = [deepstackDir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
      else files.push(path.join(current, entry.name));
    }
  }
  assert.ok(files.length >= 1, 'the deepstack state directory must exist after a schema-3 acquire');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('legacy-plaintext-secret'), false, `${file} must not contain the legacy plaintext`);
  }
  assert.equal(verifyWriter(repo, lease.token).status, 'PASS');
  assert.equal(releaseWriter(repo, lease.token).released, true);
});

test('DS-0310-D: the real v0.3.7 client never steals a healthy schema-3 lease and its break deletes it (documented upgrade hazard)', async (t) => {
  // The old binary is not simulated: this imports the frozen v0.3.7 library itself.
  const old = await import(pathToFileURL(path.join(ROOT, 'fixtures', 'writer-lease-v0.3.7.mjs')).href);
  const { repo, dir } = fixture(t);

  // A v0.3.7-style release empties the directory, then the current client takes over cleanly.
  const legacy = old.acquireWriter(repo, 'v037-agent');
  assert.equal(legacy.status, 'PASS');
  assert.match(fs.readFileSync(path.join(dir, `${legacy.id}.json`), 'utf8'), /"token"/, 'v0.3.7 wrote the plaintext token member');
  assert.equal(old.releaseWriter(repo, legacy.token).status, 'PASS');
  const current = acquireWriter(repo, 'v0310-agent');
  assert.equal(current.status, 'PASS', 'the current schema takes over after a clean v0.3.7 release');

  // While the current client holds the lease, the old client sees CORRUPT (never UNLOCKED),
  // cannot verify or release, and cannot steal.
  assert.equal(old.inspectWriter(repo).status, 'CORRUPT', 'the old reader must fail closed on a schema-3 member, not read it as free');
  assert.equal(old.verifyWriter(repo, current.token).status, 'FAIL', 'the old client cannot act as the new writer');
  assert.equal(old.releaseWriter(repo, current.token).status, 'FAIL', 'the old client cannot release the new lease');
  const steal = old.acquireWriter(repo, 'v037-late');
  assert.equal(steal.status, 'BLOCKED', 'the old client must not steal the held directory');
  assert.equal(verifyWriter(repo, current.token).status, 'PASS', 'the failed old acquire left the healthy lease untouched');

  // The one documented hazard: the old break treats the healthy schema-3 lease as corruption
  // and removes it in a single step — hence the upgrade precondition "no active writer,
  // all collaborators upgraded", not a code guarantee.
  const broken = old.breakWriter(repo, { force: true, reason: 'old client broke the new lease', expectId: 'unknown' });
  assert.equal(broken.status, 'PASS');
  assert.equal(inspectWriter(repo).status, 'UNLOCKED', 'the old break deleted the healthy lease: cooperative hazard, not fail-open');

  // Rollback direction: a schema-3 member present when the old client acquires reads as corruption.
  const again = acquireWriter(repo, 'rollback-check');
  assert.equal(again.status, 'PASS');
  const oldState = old.inspectWriter(repo);
  assert.equal(oldState.status, 'CORRUPT', 'after rollback the old client sees the leftover lease honestly: corrupt, never free-without-a-break');
  assert.equal(releaseWriter(repo, again.token).status, 'PASS');
});
