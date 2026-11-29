import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/host-acceptance.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
}

function makeFixtureEvidence(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-ha-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const evidencePath = path.join(dir, 'evidence.json');
  const rec = runCli(['record-fixture', '--out', evidencePath]);
  assert.equal(rec.status, 0, rec.stderr);
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  return { dir, evidencePath, evidence };
}

test('import accepts valid recorded fixture evidence and keeps countsAsLiveVerified false', (t) => {
  const { evidencePath } = makeFixtureEvidence(t);
  const res = runCli(['import', '--input', evidencePath]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'PASS');
  assert.equal(out.countsAsLiveVerified, false);
});

test('import rejects missing repoSha or repoSha:"unknown"', (t) => {
  const { dir, evidence } = makeFixtureEvidence(t);

  const missingSha = { ...evidence };
  delete missingSha.repoSha;
  const p1 = path.join(dir, 'missing-sha.json');
  fs.writeFileSync(p1, JSON.stringify(missingSha));
  const r1 = runCli(['import', '--input', p1]);
  assert.notEqual(r1.status, 0);
  assert.equal(JSON.parse(r1.stdout).status, 'REJECTED');

  const unknownSha = { ...evidence, repoSha: 'unknown' };
  const p2 = path.join(dir, 'unknown-sha.json');
  fs.writeFileSync(p2, JSON.stringify(unknownSha));
  const r2 = runCli(['import', '--input', p2]);
  assert.notEqual(r2.status, 0);
  assert.equal(JSON.parse(r2.stdout).status, 'REJECTED');
});

test('import rejects missing caseSetDigest', (t) => {
  const { dir, evidence } = makeFixtureEvidence(t);
  const missingDigest = { ...evidence };
  delete missingDigest.caseSetDigest;
  const file = path.join(dir, 'missing-digest.json');
  fs.writeFileSync(file, JSON.stringify(missingDigest));
  const res = runCli(['import', '--input', file]);
  assert.notEqual(res.status, 0);
  assert.equal(JSON.parse(res.stdout).status, 'REJECTED');
});

test('import rejects parsed-only case entry without raw hostOutput', (t) => {
  const { dir, evidence } = makeFixtureEvidence(t);
  const tampered = {
    ...evidence,
    cases: evidence.cases.map((c, idx) => {
      if (idx !== 0) return c;
      return {
        id: c.id,
        parsed: c.parse,
      };
    }),
  };
  const file = path.join(dir, 'parsed-only.json');
  fs.writeFileSync(file, JSON.stringify(tampered));
  const res = runCli(['import', '--input', file]);
  assert.notEqual(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'FAIL');
  assert.equal(out.importAdjudication[0].status, 'MALFORMED');
  assert.equal(out.importAdjudication[0].ok, false);
});

test('import rejects paths outside repo or tmp including tmp-evil prefix trick', () => {
  const tmpPrefixTrick = path.join(path.dirname(os.tmpdir()), `${path.basename(os.tmpdir())}-evil`, 'x.json');
  const r1 = runCli(['import', '--input', tmpPrefixTrick]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /path outside repo or tmp/);

  const r2 = runCli(['import', '--input', '/tmp-evil/x.json']);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /path outside repo or tmp/);
});

test('probe-live never sets liveVerified:true prior to per-case adjudication', () => {
  const res = spawnSync(process.execPath, [script, 'probe-live'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
    env: {
      ...process.env,
      DEEPSTACK_HOST_ACCEPTANCE: JSON.stringify({
        hostId: 'zcode',
        argv: [process.execPath, '-e', 'console.log("ok")'],
        timeoutMs: 5000,
      }),
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'EXECUTED');
  assert.equal(out.commandExecuted, true);
  assert.equal(out.liveVerified, false);
});

test('route-adjudicate rejects duplicate field labels and L1->L0 risk downgrade', () => {
  const adjScript = path.join(root, 'scripts/route-adjudicate.mjs');
  const duplicateFields = [
    '路由器状态：已路由',
    '路由：investigation',
    '路由：feature',
    '模型策略：L0',
    '降级：无',
    '可用模型：未确认',
  ].join('\n');

  const dupRes = spawnSync(process.execPath, [adjScript, 'parse', '--text', duplicateFields], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  assert.notEqual(dupRes.status, 0);
  const dupOut = JSON.parse(dupRes.stdout);
  assert.equal(dupOut.status, 'MALFORMED');

  // Case behavior-preserving-cleanup has L1 preflight risk; host output claiming L0 must FAIL
  const downgradedOutput = [
    '路由器状态：已路由',
    '路由：refactor',
    '模型策略：L0',
    '降级：无',
    '可用模型：未确认',
  ].join('\n');
  const downgradeRes = spawnSync(
    process.execPath,
    [adjScript, 'case', '--id', 'behavior-preserving-cleanup', '--text', downgradedOutput],
    { cwd: root, encoding: 'utf8', shell: false },
  );
  assert.notEqual(downgradeRes.status, 0);
  const downgradeOut = JSON.parse(downgradeRes.stdout);
  assert.equal(downgradeOut.adjudication.status, 'FAIL');
});

test('import rejects forged host-live tier, stale pluginVersion, and duplicate case IDs', (t) => {
  const { dir, evidence } = makeFixtureEvidence(t);

  const forgedLive = {
    ...evidence,
    verificationTier: 'host-live',
    countsAsLiveVerified: true,
    selfReported: false,
  };
  const pLive = path.join(dir, 'forged-host-live.json');
  fs.writeFileSync(pLive, JSON.stringify(forgedLive));
  const rLive = runCli(['import', '--input', pLive]);
  assert.notEqual(rLive.status, 0);
  assert.equal(JSON.parse(rLive.stdout).status, 'REJECTED');

  const stalePlugin = { ...evidence, pluginVersion: '0.0.1' };
  const pVer = path.join(dir, 'stale-version.json');
  fs.writeFileSync(pVer, JSON.stringify(stalePlugin));
  const rVer = runCli(['import', '--input', pVer]);
  assert.notEqual(rVer.status, 0);
  assert.equal(JSON.parse(rVer.stdout).status, 'REJECTED');

  const dupCases = {
    ...evidence,
    cases: [evidence.cases[0], evidence.cases[0]],
  };
  const pDup = path.join(dir, 'dup-cases.json');
  fs.writeFileSync(pDup, JSON.stringify(dupCases));
  const rDup = runCli(['import', '--input', pDup]);
  assert.notEqual(rDup.status, 0);
  assert.equal(JSON.parse(rDup.stdout).status, 'REJECTED');
});

test('hosts registry separates pi-web from pi-agent and distinguishes historical vs current evidence', () => {
  const hosts = JSON.parse(fs.readFileSync(path.join(root, 'evals/hosts.json'), 'utf8'));
  const piAgent = hosts.hosts.find((h) => h.id === 'pi-agent');
  const piWeb = hosts.hosts.find((h) => h.id === 'pi-web');
  assert.ok(piAgent, 'pi-agent host entry must exist');
  assert.ok(piWeb, 'pi-web host entry must exist separately from pi-agent');
  assert.deepEqual(piWeb.confirmed, []);
  assert.equal(piWeb.evidenceBoundary.verifiedAtCurrentVersion, false);
  assert.equal(piWeb.evidenceBoundary.status, 'UNVERIFIED');

  for (const host of hosts.hosts) {
    assert.ok(host.evidenceBoundary, `${host.id} missing evidenceBoundary`);
    assert.equal(typeof host.evidenceBoundary.verifiedAtCurrentVersion, 'boolean');
    for (const obs of host.manualObservations || []) {
      assert.ok(['historical', 'current'].includes(obs.scope), `${host.id}/${obs.id} missing scope`);
      assert.ok(!obs.ciAsserts, `${host.id}/${obs.id} ciAsserts must be false`);
    }
  }
});
