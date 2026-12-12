import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Crash and delay injection uses `--import` preload modules only; goal-state itself has no test hooks.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'goal-state.mjs');

const HOLD_FSYNC = `
import fs from 'node:fs';
const original = fs.fsyncSync;
const marker = process.env.DEEPSTACK_TEST_HOLD_READY;
const release = process.env.DEEPSTACK_TEST_RELEASE;
const timeoutMs = Number(process.env.DEEPSTACK_TEST_HOLD_TIMEOUT_MS || 15000);
let held = false;
fs.fsyncSync = function (fd) {
  if (!held && marker && release) {
    held = true;
    fs.writeFileSync(marker, '');
    const deadline = Date.now() + timeoutMs;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(release)) {
      if (Date.now() > deadline) throw new Error('test barrier timeout');
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  return original.call(fs, fd);
};`;
const KILL_SAVE = `
import fs from 'node:fs';
const step = process.env.DEEPSTACK_TEST_KILL_STEP;
const kill = () => process.kill(process.pid, 'SIGKILL');
const isTemporary = (target) => String(target).includes('.goal.');
const { openSync, writeFileSync, fsyncSync, renameSync, writeSync, linkSync } = fs;
let temporaryFd = null;
fs.openSync = function (...args) {
  const fd = openSync.apply(fs, args);
  if (isTemporary(args[0])) { temporaryFd = fd; if (step === 'tmp-open') kill(); }
  return fd;
};
fs.writeFileSync = function (file, data, ...rest) {
  if (step === 'tmp-partial' && file === temporaryFd) {
    const text = String(data);
    writeSync(file, text.slice(0, Math.floor(text.length / 2)));
    kill();
  }
  return writeFileSync.call(fs, file, data, ...rest);
};
fs.fsyncSync = function (fd) {
  const out = fsyncSync.call(fs, fd);
  if (step === 'tmp-written' && fd === temporaryFd) kill();
  return out;
};
fs.renameSync = function (...args) {
  const temporary = isTemporary(args[0]);
  if (step === 'pre-rename' && temporary) kill();
  const out = renameSync.apply(fs, args);
  if (step === 'post-rename' && temporary) kill();
  return out;
};
fs.linkSync = function (...args) {
  const out = linkSync.apply(fs, args);
  if (step === 'claim' && isTemporary(args[0])) kill();
  return out;
};`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-goalstate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return root;
}
function preload(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
function goal(args, options = {}) {
  const result = spawnSync(process.execPath, [...(options.import ?? []).flatMap((p) => ['--import', pathToFileURL(p).href]), SCRIPT, ...args], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...options.env },
  });
  return { code: result.status, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}
function startGoal(args, options = {}) {
  const child = spawn(process.execPath, [...(options.import ?? []).flatMap((p) => ['--import', pathToFileURL(p).href]), SCRIPT, ...args], {
    cwd: ROOT, env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (data) => { out += data; });
  child.stderr.on('data', (data) => { err += data; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() })));
  return { child, done };
}
const json = (result) => JSON.parse(result.out);
function fields(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const data = {};
  for (const line of lines.slice(1, lines.indexOf('---', 1))) {
    const index = line.indexOf(':');
    data[line.slice(0, index)] = JSON.parse(line.slice(index + 1));
  }
  return data;
}
function seeded(t, extra = []) {
  const repo = fixture(t);
  const result = goal(['init', repo, '--goal', 'ship a reversible migration', '--acceptance', 'tests pass', ...extra]);
  assert.equal(result.code, 0, result.err);
  return { repo, file: path.join(repo, '.deepstack', 'goal.md') };
}
const summaryOf = (repo, options) => json(goal(['summary', repo], options));
async function waitForFile(file, ms = 15_000) {
  const until = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('init, validate and summary agree on a schema 2 checkpoint with revision 1', (t) => {
  const { repo, file } = seeded(t, ['--acceptance', 'rollback works', '--non-goal', 'schema redesign', '--constraint', 'no downtime']);
  const data = fields(file);
  assert.equal(data.schema, 2);
  assert.equal(data.revision, 1);
  assert.equal(data.status, 'active');
  assert.deepEqual(data.acceptance, ['tests pass', 'rollback works']);
  assert.deepEqual(data.amendments, []);
  assert.match(fs.readFileSync(file, 'utf8'), /project authority .* wins over this file/);
  const summary = summaryOf(repo);
  assert.equal(summary.ok, true);
  assert.equal(summary.revision, 1);
  assert.equal(summary.evidence_count, 0);
  assert.equal('meaning' in summary, false);
  assert.equal(goal(['validate', repo]).code, 0);
  const compact = summaryOf(repo, {});
  const compactLine = goal(['summary', repo, '--compact']);
  assert.equal(compactLine.out.includes('\n'), false);
  assert.equal(json(compactLine).revision, 1);
});
test('update needs --expect-revision and rejects unknown, valueless, or repeated flags without touching the file', (t) => {
  const { repo, file } = seeded(t);
  const before = fs.readFileSync(file, 'utf8');
  for (const args of [
    ['--phase', '2'],
    ['--expect-revision', '1', '--phasee', '2'],
    ['--expect-revision', '1', '--evidence'],
    ['--expect-revision', '1', '--acceptance'],
    ['--expect-revision', '1', '--phase', '2', '--phase', '3'],
    ['--expect-revision', 'one', '--phase', '2'],
    ['--expect-revision', '1', '--status', 'compleet'],
    ['--expect-revision', '2', '--phase', '2'],
  ]) {
    const result = goal(['update', repo, ...args]);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(fs.readFileSync(file, 'utf8'), before, args.join(' '));
  }
  const compactConflict = json(goal(['update', repo, '--expect-revision', '9', '--phase', '2', '--compact']));
  assert.match(compactConflict.error, /^revision-conflict: expected 9/);
  assert.match(compactConflict.nextAction, /summary/);
  const update = json(goal(['update', repo, '--expect-revision', '1', '--phase', '2', '--evidence', 'phase 2 checks pass', '--next-step', 'run the rollback drill']));
  assert.equal(update.ok, true);
  assert.equal(update.revision, 2);
  assert.equal(fields(file).evidence.length, 1);
});
test('completion is a claim that costs evidence, carries no blockers, and is reported as EXECUTED only', (t) => {
  const { repo } = seeded(t);
  assert.match(goal(['update', repo, '--expect-revision', '1', '--status', 'complete']).err, /complete requires at least one evidence item/);
  assert.match(goal(['update', repo, '--expect-revision', '1', '--blocker', 'CI unavailable']).err, /add blockers together with --status blocked/);
  assert.equal(goal(['update', repo, '--expect-revision', '1', '--status', 'blocked', '--blocker', 'CI unavailable']).code, 0);
  assert.match(goal(['update', repo, '--expect-revision', '2', '--status', 'complete', '--evidence', 'x']).err, /blocked status requires at least one blocker|must have no open blockers/);
  assert.match(goal(['update', repo, '--expect-revision', '2', '--resolve-blocker', 'CI unavailable']).err, /resolving the last blocker requires --status active or complete/);
  assert.match(goal(['update', repo, '--expect-revision', '2', '--resolve-blocker', 'not open', '--status', 'active']).err, /not an open blocker/);
  assert.equal(goal(['update', repo, '--expect-revision', '2', '--resolve-blocker', 'CI unavailable', '--status', 'active']).code, 0);
  const done = json(goal(['update', repo, '--expect-revision', '3', '--status', 'complete', '--evidence', 'tests pass 12/12']));
  assert.match(done.meaning, /^EXECUTED only/);
  assert.match(done.meaning, /Not VERIFIED/);
  assert.match(done.meaning, /not ACCEPTED/);
  const summary = summaryOf(repo);
  assert.equal(summary.status, 'complete');
  assert.match(summary.meaning, /EXECUTED only/);
});
test('leaving complete is an explicit, reasoned reopen', (t) => {
  const { repo } = seeded(t);
  assert.equal(goal(['update', repo, '--expect-revision', '1', '--status', 'complete', '--evidence', 'tests pass']).code, 0);
  assert.match(goal(['update', repo, '--expect-revision', '2', '--status', 'active']).err, /leaving-complete-requires-reopen-reason/);
  assert.match(goal(['update', repo, '--expect-revision', '2', '--evidence', 'late evidence']).err, /only accepts reopening/);
  assert.equal(goal(['update', repo, '--expect-revision', '2', '--status', 'active', '--reopen', 'verification found a failing case']).code, 0);
  assert.equal(summaryOf(repo).status, 'active');
  assert.equal(goal(['update', repo, '--expect-revision', '3', '--status', 'complete', '--evidence', 'fixed and green']).code, 0);
  assert.match(goal(['update', repo, '--expect-revision', '4', '--status', 'blocked', '--reopen', 'regression reported']).err, /blocked status requires at least one blocker/);
  assert.equal(goal(['update', repo, '--expect-revision', '4', '--status', 'blocked', '--blocker', 'regression #7', '--reopen', 'regression reported']).code, 0);
});
test('goal, scope and acceptance changes need a recorded amendment reason', (t) => {
  const { repo } = seeded(t);
  for (const args of [['--goal', 'something else'], ['--scope', 'whole company'], ['--acceptance', 'anything'],
    ['--constraint', 'none'], ['--non-goal', 'quality']]) {
    assert.match(goal(['update', repo, '--expect-revision', '1', ...args]).err, /requires --amend <reason>/);
  }
  assert.equal(goal(['update', repo, '--expect-revision', '1', '--goal', 'ship the migration for service A only', '--amend', 'owner narrowed the target']).code, 0);
  const summary = summaryOf(repo);
  assert.equal(summary.amendments.length, 1);
  assert.match(summary.amendments[0], /^\d{4}-\d{2}-\d{2}T.* owner narrowed the target$/);
  const compact = summaryOf(repo);
  const line = json(goal(['summary', repo, '--compact']));
  assert.deepEqual(line.amendments, summary.amendments);
});
test('replaying the same update is idempotent and a stale session cannot regress a newer checkpoint', (t) => {
  const { repo } = seeded(t);
  for (const revision of ['1', '2']) {
    assert.equal(goal(['update', repo, '--expect-revision', revision, '--evidence', 'lint pass']).code, 0);
  }
  assert.equal(fields(path.join(repo, '.deepstack', 'goal.md')).evidence.length, 1);
  // Session A still believes revision 2 is current; session B has already moved the checkpoint on.
  const stale = goal(['update', repo, '--expect-revision', '2', '--status', 'active', '--phase', '1']);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /revision-conflict: expected 2 .* revision 3/);
  assert.equal(summaryOf(repo).phase, '1');
  assert.equal(goal(['update', repo, '--expect-revision', '3', '--status', 'active', '--phase', '3']).code, 0);
});
test('init --force resets a goal and never overwrites an unrelated file', (t) => {
  const repo = fixture(t);
  const source = path.join(repo, 'src', 'index.mjs');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const original = 'export const critical = 1;\n';
  fs.writeFileSync(source, original);
  const init = ['init', source, '--goal', 'x', '--acceptance', 'y'];
  assert.match(goal(init).err, /checkpoint exists/);
  assert.match(goal([...init, '--force']).err, /refusing to overwrite .* not a goal checkpoint/);
  assert.equal(fs.readFileSync(source, 'utf8'), original);
  const { file } = seeded(t);
  assert.equal(goal(['update', file === '' ? '' : path.dirname(path.dirname(file)), '--expect-revision', '1', '--phase', '5']).code, 0);
  assert.match(goal(['init', path.dirname(path.dirname(file)), '--goal', 'again', '--acceptance', 'z']).err, /checkpoint exists/);
  assert.match(goal(['init', path.dirname(path.dirname(file)), '--goal', 'again', '--acceptance', 'z', '--status', 'complete', '--force']).err, /cannot start complete/);
  // A reset keeps the revision monotonic so no stale session can match the new lineage by accident.
  const reset = json(goal(['init', path.dirname(path.dirname(file)), '--goal', 'again', '--acceptance', 'z', '--force']));
  assert.equal(reset.revision, 3);
  assert.equal(fields(file).current_phase, '1');
});
test('a v0.3.6 schema 1 checkpoint is reported honestly and migrates through init --force', (t) => {
  const repo = fixture(t);
  const file = path.join(repo, '.deepstack', 'goal.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '---\nschema: 1\nstatus: "active"\ngoal: "old"\n---\n# body\n');
  const validate = goal(['validate', repo]);
  assert.equal(validate.code, 1);
  assert.match(validate.err, /schema 1 checkpoints \(v0.3.6\) are not readable; re-init with --force/);
  assert.match(goal(['update', repo, '--expect-revision', '1', '--phase', '2']).err, /schema 1/);
  assert.equal(goal(['init', repo, '--goal', 'carried over', '--acceptance', 'tests pass', '--force']).code, 0);
  assert.equal(fields(file).schema, 2);
  // A corrupt edit is repaired from the immutable revision claim instead of surviving.
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.splice(1, 0, 'bogus: 1');
  fs.writeFileSync(file, lines.join('\n'));
  assert.equal(goal(['validate', repo]).code, 0);
  assert.equal(fs.readFileSync(file, 'utf8').includes('bogus'), false);
  // Without any claim the corruption is reported and needs an explicit reset.
  const corrupt = fixture(t);
  const corruptFile = path.join(corrupt, '.deepstack', 'goal.md');
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, '---\nbogus: 1\n---\n');
  assert.match(goal(['validate', corrupt]).err, /unknown frontmatter field: bogus/);
});
test('writers that commit late detect the newer revision instead of overwriting it', async (t) => {
  const repo = fixture(t);
  const hold = preload(repo, 'hold-fsync.mjs', HOLD_FSYNC);
  const marker = path.join(repo, 'held');
  const release = path.join(repo, 'release');
  assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
  // Writer 1 has read revision 1 and is parked immediately before publishing its claim.
  const slow = startGoal(['update', repo, '--expect-revision', '1', '--evidence', 'from writer-1'], {
    import: [hold], env: { DEEPSTACK_TEST_HOLD_READY: marker, DEEPSTACK_TEST_RELEASE: release },
  });
  await waitForFile(marker);
  let fast;
  try {
    fast = goal(['update', repo, '--expect-revision', '1', '--evidence', 'from writer-2']);
  } finally {
    fs.writeFileSync(release, '');
  }
  assert.equal(fast.code, 0, fast.err);
  const late = await slow.done;
  assert.equal(late.code, 1);
  assert.match(late.err, /revision-conflict: expected 1 .* revision 2/);
  assert.deepEqual(fields(path.join(repo, '.deepstack', 'goal.md')).evidence, ['from writer-2']);
  assert.equal(goal(['update', repo, '--expect-revision', '2', '--evidence', 'from writer-1']).code, 0);
  assert.deepEqual(fields(path.join(repo, '.deepstack', 'goal.md')).evidence, ['from writer-2', 'from writer-1']);
});
test('five processes committing the same revision: exactly one lands, the rest are told to re-read', async (t) => {
  const repo = fixture(t);
  const hold = preload(repo, 'hold-fsync.mjs', HOLD_FSYNC);
  assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
  // Park every writer before the claim, then release them together: the race is real,
  // but the invariant does not depend on which process wins or on startup timing.
  const barriers = Array.from({ length: 5 }, (_, index) => ({
    marker: path.join(repo, `held-${index}`),
    release: path.join(repo, `release-${index}`),
  }));
  const writers = barriers.map((barrier, index) => startGoal(['update', repo, '--expect-revision', '1', '--evidence', `writer-${index}`], {
    import: [hold], env: { DEEPSTACK_TEST_HOLD_READY: barrier.marker, DEEPSTACK_TEST_RELEASE: barrier.release },
  }));
  await Promise.all(barriers.map((barrier) => waitForFile(barrier.marker)));
  for (const barrier of barriers) fs.writeFileSync(barrier.release, '');
  const results = await Promise.all(writers.map((writer) => writer.done));
  const landed = results.filter((result) => result.code === 0);
  assert.equal(landed.length, 1, JSON.stringify(results));
  assert.ok(results.filter((result) => result.code !== 0).every((result) => /revision-conflict/.test(result.err)));
  const data = fields(path.join(repo, '.deepstack', 'goal.md'));
  assert.equal(data.revision, 2);
  assert.equal(data.evidence.length, 1);
});
test('SIGKILL at every save boundary always leaves the last complete checkpoint readable', (t) => {
  const killAt = preload(fixture(t), 'kill-save.mjs', KILL_SAVE);
  // Points before the atomic claim keep the old revision; once the claim exists the new revision is
  // recoverable even if goal.md was never renamed into place.
  const steps = ['tmp-open', 'tmp-partial', 'tmp-written', 'claim', 'pre-rename', 'post-rename'];
  const recovered = new Set(['claim', 'pre-rename', 'post-rename']);
  for (const step of steps) {
    const repo = fixture(t);
    const file = path.join(repo, '.deepstack', 'goal.md');
    assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
    const first = fs.readFileSync(file, 'utf8');
    const killed = goal(['update', repo, '--expect-revision', '1', '--phase', '2', '--evidence', 'phase 2 verified'], {
      import: [killAt], env: { DEEPSTACK_TEST_KILL_STEP: step },
    });
    assert.notEqual(killed.code, 0, step);
    const summary = summaryOf(repo);
    assert.equal(summary.ok, true, step);
    // The kill landed before or after the atomic claim; never in the middle of a torn write.
    if (recovered.has(step)) {
      assert.equal(summary.revision, 2, step);
      assert.equal(summary.phase, '2', step);
      assert.equal(summary.evidence_count, 1, step);
      assert.equal(goal(['update', repo, '--expect-revision', '1', '--phase', '3']).code, 1, step);
    } else {
      assert.equal(summary.revision, 1, step);
      assert.equal(fs.readFileSync(file, 'utf8'), first, step);
      // A replay of the interrupted update is safe and lands exactly once.
      assert.equal(goal(['update', repo, '--expect-revision', '1', '--phase', '2', '--evidence', 'phase 2 verified']).code, 0, step);
      assert.equal(summaryOf(repo).evidence_count, 1, step);
    }
    assert.equal(goal(['validate', repo]).code, 0, step);
  }
  // A kill while the very first checkpoint is written leaves no half checkpoint behind.
  const fresh = fixture(t);
  const killedInit = goal(['init', fresh, '--goal', 'g', '--acceptance', 'a'], { import: [killAt], env: { DEEPSTACK_TEST_KILL_STEP: 'tmp-partial' } });
  assert.notEqual(killedInit.code, 0);
  assert.equal(fs.existsSync(path.join(fresh, '.deepstack', 'goal.md')), false);
  assert.match(goal(['summary', fresh]).err, /checkpoint missing/);
  assert.equal(goal(['init', fresh, '--goal', 'g', '--acceptance', 'a']).code, 0);
});

test('a writer paused before its rename cannot overwrite a revision committed by another writer', async (t) => {
  const repo = fixture(t);
  const hold = preload(repo, 'hold-rename.mjs', `
import fs from 'node:fs';
const original = fs.renameSync;
const marker = process.env.DEEPSTACK_TEST_HOLD_READY;
const release = process.env.DEEPSTACK_TEST_RELEASE;
let held = false;
fs.renameSync = function (from, to) {
  if (!held && marker && release && String(to).endsWith('goal.md')) {
    held = true;
    fs.writeFileSync(marker, '');
    const deadline = Date.now() + 15000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(release)) {
      if (Date.now() > deadline) throw new Error('test barrier timeout');
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  return original.apply(fs, arguments);
};`);
  const marker = path.join(repo, 'held');
  const release = path.join(repo, 'release');
  assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
  const slow = startGoal(['update', repo, '--expect-revision', '1', '--evidence', 'from-A'], {
    import: [hold], env: { DEEPSTACK_TEST_HOLD_READY: marker, DEEPSTACK_TEST_RELEASE: release },
  });
  await waitForFile(marker);
  // While the first writer is paused after its atomic claim, the second cannot claim the same revision.
  let fast;
  try {
    fast = goal(['update', repo, '--expect-revision', '1', '--evidence', 'from-B']);
  } finally {
    fs.writeFileSync(release, '');
  }
  assert.equal(fast.code, 1, fast.err);
  assert.match(fast.err, /revision-conflict: expected 1 .* revision 2/);
  const slowResult = await slow.done;
  assert.equal(slowResult.code, 0, slowResult.err);
  const summary = summaryOf(repo);
  assert.equal(summary.revision, 2);
  assert.deepEqual(fields(path.join(repo, '.deepstack', 'goal.md')).evidence, ['from-A']);
});

test('update attributes an invalid --status value to the flag, not the checkpoint schema', (t) => {
  const root = fixture(t);
  const init = spawnSync(process.execPath, [SCRIPT, 'init', root, '--force', '--goal', 'g', '--acceptance', 'a', '--phase', '1'], { encoding: 'utf8' });
  assert.equal(init.status, 0);
  const bad = spawnSync(process.execPath, [SCRIPT, 'update', root, '--expect-revision', '1', '--status', 'running'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --status value: running/);
  assert.doesNotMatch(bad.stderr, /status must be active, blocked, or complete/);
});

test('audit: an in-progress exclusive claim cannot be reclaimed by a concurrent writer', async (t) => {
  const repo=fixture(t);
  assert.equal(goal(['init',repo,'--goal','g','--acceptance','a']).code,0);
  const marker=path.join(repo,'claim-ready');
  const release=path.join(repo,'claim-release');
  const hold=preload(repo,'claim-window.mjs',`
import fs from 'node:fs';
const {copyFileSync,linkSync}=fs;
function pause() {
  fs.writeFileSync(process.env.AUDIT_MARKER,'');
  const deadline=Date.now()+5000;
  while(!fs.existsSync(process.env.AUDIT_RELEASE)) {
    if(Date.now()>deadline) throw new Error('test barrier timeout');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
  }
}
fs.copyFileSync=function(from,to,flags) {
  if(!String(to).endsWith('.goal-2.commit')) return copyFileSync.apply(fs,arguments);
  const fd=fs.openSync(to,'wx',0o600);
  try { pause(); fs.writeFileSync(fd,fs.readFileSync(from)); } finally {fs.closeSync(fd);}
};
fs.linkSync=function(from,to) {
  const result=linkSync.apply(fs,arguments);
  if(String(to).endsWith('.goal-2.commit')) pause();
  return result;
};`);
  const a=startGoal(['update',repo,'--expect-revision','1','--evidence','A'],{import:[hold],env:{AUDIT_MARKER:marker,AUDIT_RELEASE:release}});
  await waitForFile(marker);
  let b;
  try { b=goal(['update',repo,'--expect-revision','1','--evidence','B']); }
  finally {fs.writeFileSync(release,'');}
  const first=await a.done;
  assert.equal(first.code,0,first.err);
  assert.equal(b.code,1,JSON.stringify({first,b}));
  assert.deepEqual(fields(path.join(repo,'.deepstack','goal.md')).evidence,['A']);
  assert.deepEqual(fields(path.join(repo,'.deepstack','.goal-2.commit')).evidence,['A']);
});

test('Phase 3.2: delayed lower-revision rename, reader repair, and corrupt claim fences hold', async (t) => {
  // 1) Delayed Rev 2 writer paused inside renameSync(goal.md) while Rev 3 commits must converge to Rev 3!
  {
    const repo = fixture(t);
    assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
    const ready = path.join(repo, 'rev2-ready');
    const release = path.join(repo, 'rev2-release');
    const hold = preload(repo, 'hold-rev2-rename.mjs', `
import fs from 'node:fs';
const orig = fs.renameSync;
let held = false;
fs.renameSync = function (from, to) {
  if (!held && String(to).endsWith('goal.md')) {
    held = true;
    fs.writeFileSync(${JSON.stringify(ready)}, '1');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(${JSON.stringify(release)})) {
      if (Date.now() > deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return orig.apply(fs, arguments);
};`);
    const pRev2 = startGoal(['update', repo, '--expect-revision', '1', '--evidence', 'rev2'], { import: [hold] });
    await waitForFile(ready);
    // While rev2 is paused inside renameSync(goal.md), rev3 sees .goal-2.commit, commits rev3, and updates goal.md to 3
    const rev3 = goal(['update', repo, '--expect-revision', '2', '--evidence', 'rev3']);
    assert.equal(rev3.code, 0, rev3.err);
    assert.equal(fields(path.join(repo, '.deepstack', 'goal.md')).revision, 3);
    // Now release delayed rev2 renameSync(goal.md); rev2's post-check detects .goal-3.commit and restores goal.md to 3!
    fs.writeFileSync(release, '1');
    assert.equal((await pRev2.done).code, 0);
    assert.equal(fields(path.join(repo, '.deepstack', 'goal.md')).revision, 3, 'delayed Rev 2 rename must converge back to Rev 3');
  }
  // 1b) Pause delayed Rev 2 writer BEFORE syncGoalProjection lock (on fs.unlinkSync of temporary after claim):
  // Rev 3 commits and writes goal.md(3), then delayed Rev 2 resumes syncGoalProjection and must NOT overwrite goal.md back to 2!
  {
    const repo = fixture(t);
    assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
    const ready = path.join(repo, 'rev2-unlink-ready');
    const release = path.join(repo, 'rev2-unlink-release');
    const hold = preload(repo, 'hold-before-proj.mjs', `
import fs from 'node:fs';
const orig = fs.unlinkSync;
let held = false;
fs.unlinkSync = function (target) {
  const out = orig.call(fs, target);
  if (!held && String(target).includes('.goal.')) {
    held = true;
    fs.writeFileSync(${JSON.stringify(ready)}, '1');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(${JSON.stringify(release)})) {
      if (Date.now() > deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return out;
};`);
    const pRev2 = startGoal(['update', repo, '--expect-revision', '1', '--evidence', 'rev2'], { import: [hold] });
    await waitForFile(ready);
    const rev3 = goal(['update', repo, '--expect-revision', '2', '--evidence', 'rev3']);
    assert.equal(rev3.code, 0, rev3.err);
    assert.equal(fields(path.join(repo, '.deepstack', 'goal.md')).revision, 3);
    fs.writeFileSync(release, '1');
    assert.equal((await pRev2.done).code, 0);
    assert.equal(fields(path.join(repo, '.deepstack', 'goal.md')).revision, 3, 'delayed Rev 2 writer must never downgrade goal.md');
  }
  // 2) Corrupt .goal-2.commit must fail closed on validate, summary, and update
  {
    const repo = fixture(t);
    assert.equal(goal(['init', repo, '--goal', 'g', '--acceptance', 'a']).code, 0);
    fs.writeFileSync(path.join(repo, '.deepstack', '.goal-2.commit'), 'corrupt-claim-bytes');
    for (const cmd of [['validate', repo], ['summary', repo], ['update', repo, '--expect-revision', '1', '--phase', '2']]) {
      const res = goal(cmd);
      assert.notEqual(res.code, 0, cmd.join(' '));
      assert.match(res.err, /corrupt-checkpoint-claim: \.goal-2\.commit/, cmd.join(' '));
    }
  }
});
