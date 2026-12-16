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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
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
  // v0.3.8: OPS-05-R1 external-environment observations are backfilled with CONSERVATIVE
  // confirmations only; the parallel pair stays unknown so sequential degradation (skill-gate
  // DECLINE) remains the safe default for pi-web. v0.3.9 added the AIOS host-surface evidence;
  // v0.3.10 added the first browser-driven Pi Web acceptance; v0.3.11 re-smoked only the router
  // readback on the candidate (skill-loading), so the 0.3.10 acceptance moved to historical.
  // 0.3.14 has no new live Pi Web observation yet: the 0.3.13 observation stays historical and the
  // boundary moves to HISTORICAL_ONLY rather than promoting stale evidence to the new version.
  const canonical = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
  // skill-loading and model-policy are confirmed by the SAME current observation that the check
  // above pins: a capability covered by a current PASS observation cannot stay in `unknown`
  // (that made the registry a false negative about itself).
  assert.deepEqual(piWeb.confirmed,
    ['readonly-execution', 'external-cli', 'quality-gate', 'session-recovery', 'hooks', 'skill-loading', 'model-policy']);
  assert.equal(piWeb.evidenceBoundary.verifiedAtCurrentVersion, false);
  assert.equal(piWeb.evidenceBoundary.status, 'HISTORICAL_ONLY');
  assert.equal(piWeb.evidenceBoundary.latestObservationVersion, '0.3.13');
  assert.equal(piWeb.evidenceBoundary.currentPluginVersion, canonical);
  const r1 = piWeb.manualObservations.find((obs) => obs.id === 'piweb-ops05r1-20261201');
  assert.ok(r1, 'OPS-05-R1 observation must be recorded');
  assert.equal(r1.ciAsserts, false);
  assert.ok(!r1.capabilities.includes('parallel-agents'), 'parallel pair must not be confirmed from external observations');
  const historical39 = piWeb.manualObservations.find((obs) => obs.id === 'piweb-autonomy01-ds039-20261202');
  assert.ok(historical39, 'the v0.3.9 Pi-Web observation must be recorded');
  assert.equal(historical39.scope, 'historical', '0.3.9 evidence is historical once the canonical version moves');
  assert.equal(historical39.pluginVersion, '0.3.9');
  assert.equal(historical39.ciAsserts, false);
  assert.deepEqual([...historical39.capabilities].sort(), ['external-cli', 'session-recovery']);
  const historical310 = piWeb.manualObservations.find((obs) => obs.id === 'piweb-ds0310-accept-20261202');
  assert.ok(historical310, 'the v0.3.10 Pi Web acceptance observation must be recorded');
  assert.equal(historical310.scope, 'historical', '0.3.10 evidence is historical once the canonical version moves');
  assert.equal(historical310.pluginVersion, '0.3.10');
  assert.deepEqual([...historical310.capabilities].sort(),
    ['external-cli', 'model-policy', 'readonly-execution', 'session-recovery', 'skill-loading'],
    'only capabilities actually observed on the current candidate version may be named');
  const historical311 = piWeb.manualObservations.find((obs) => obs.id === 'piweb-ds0311-smoke-20261204');
  assert.ok(historical311, 'the v0.3.11 Pi Web release smoke must remain recorded');
  assert.equal(historical311.scope, 'historical', '0.3.11 evidence is historical once the canonical version moves');
  assert.equal(historical311.pluginVersion, '0.3.11');
  const historical312 = piWeb.manualObservations.find((obs) => obs.id === 'piweb-d4d5-lab-20261212');
  assert.ok(historical312, 'the v0.3.12 Pi Web observation must remain recorded');
  assert.equal(historical312.scope, 'historical', '0.3.12 evidence is historical once the canonical version moves');
  assert.equal(historical312.pluginVersion, '0.3.12');
  const latest = piWeb.manualObservations.find((obs) => obs.id === 'piweb-ds0313-workbench-20261214');
  assert.ok(latest, 'the v0.3.13 Pi Web workbench observation must remain recorded');
  assert.equal(latest.scope, 'historical', '0.3.13 evidence is historical once the canonical version moves');
  assert.equal(latest.pluginVersion, '0.3.13');
  assert.equal(latest.outcome, 'PASS');
  assert.deepEqual(latest.capabilities, ['readonly-execution', 'external-cli', 'session-recovery'],
    'only capabilities actually observed on the named version may be named');
  const current = piWeb.manualObservations.find((obs) => obs.scope === 'current' && obs.pluginVersion === canonical);
  assert.equal(current, undefined, 'no live Pi Web observation exists for the current canonical version yet');
  assert.ok(piWeb.unknown.includes('parallel-agents'), 'the parallel pair must remain unknown');

  for (const host of hosts.hosts) {
    assert.ok(host.evidenceBoundary, `${host.id} missing evidenceBoundary`);
    assert.equal(typeof host.evidenceBoundary.verifiedAtCurrentVersion, 'boolean');
    for (const obs of host.manualObservations || []) {
      assert.ok(['historical', 'current'].includes(obs.scope), `${host.id}/${obs.id} missing scope`);
      assert.ok(!obs.ciAsserts, `${host.id}/${obs.id} ciAsserts must be false`);
    }
  }
});

test('import recomputes preflight, rejects partial case sets and forged snapshots', (t) => {
  const { dir, evidence } = makeFixtureEvidence(t);

  // 1/10 cases is not a valid evidence package.
  const subset = { ...evidence, cases: [evidence.cases[0]] };
  const pSubset = path.join(dir, 'subset.json');
  fs.writeFileSync(pSubset, JSON.stringify(subset));
  const rSubset = runCli(['import', '--input', pSubset]);
  assert.notEqual(rSubset.status, 0);
  const subsetOut = JSON.parse(rSubset.stdout);
  assert.equal(subsetOut.status, 'REJECTED');
  assert.match(subsetOut.reasons.join(';'), /incomplete-case-set/);

  // A snapshot carried inside the evidence can never lower the deterministic preflight:
  // the host output claims L0 while the honest preflight tier for this case is L1.
  const l0Output = '路由器状态：已路由\n路由：refactor\n模型策略：L0\n降级：无\n可用模型：未确认';
  const forged = {
    ...evidence,
    cases: evidence.cases.map((entry) =>
      entry.id === 'behavior-preserving-cleanup'
        ? { ...entry, hostOutput: l0Output, modelPolicy: { riskTier: 'L0', fallback: '无' } }
        : entry,
    ),
  };
  const pForged = path.join(dir, 'forged-snapshot.json');
  fs.writeFileSync(pForged, JSON.stringify(forged));
  const rForged = runCli(['import', '--input', pForged]);
  const forgedOut = JSON.parse(rForged.stdout);
  assert.equal(forgedOut.status, 'FAIL');
  const cleanup = forgedOut.importAdjudication.find((entry) => entry.id === 'behavior-preserving-cleanup');
  assert.equal(cleanup.status, 'FAIL');
  assert.ok(JSON.stringify(cleanup).includes('below preflight riskTier L1'), JSON.stringify(cleanup));
  // Without the forged snapshot the same output must fail identically.
  const honest = {
    ...evidence,
    cases: evidence.cases.map((entry) =>
      entry.id === 'behavior-preserving-cleanup' ? { ...entry, hostOutput: l0Output } : entry,
    ),
  };
  const pHonest = path.join(dir, 'honest-snapshot.json');
  fs.writeFileSync(pHonest, JSON.stringify(honest));
  const honestOut = JSON.parse(runCli(['import', '--input', pHonest]).stdout);
  assert.equal(honestOut.status, 'FAIL');
});
test('probe-live distinguishes malformed config from unconfigured and rejects ineligible hosts', () => {
  const malformed = spawnSync(process.execPath, [script, 'probe-live'], {
    cwd: root, encoding: 'utf8', shell: false,
    env: { ...process.env, DEEPSTACK_HOST_ACCEPTANCE: '{"hostId":"zcode"' },
  });
  assert.equal(malformed.status, 1);
  assert.equal(JSON.parse(malformed.stdout).status, 'BLOCKED_INVALID_CONFIG');

  const ineligible = spawnSync(process.execPath, [script, 'probe-live'], {
    cwd: root, encoding: 'utf8', shell: false,
    env: {
      ...process.env,
      DEEPSTACK_HOST_ACCEPTANCE: JSON.stringify({ hostId: 'cursor-agent', argv: [process.execPath, '-e', 'console.log(1)'] }),
    },
  });
  assert.equal(ineligible.status, 1);
  assert.equal(JSON.parse(ineligible.stdout).status, 'REJECTED');

  const unconfigured = spawnSync(process.execPath, [script, 'probe-live'], {
    cwd: root, encoding: 'utf8', shell: false, env: { ...process.env, DEEPSTACK_HOST_ACCEPTANCE: '' },
  });
  assert.equal(unconfigured.status, 0);
  assert.equal(JSON.parse(unconfigured.stdout).status, 'BLOCKED_NOT_CONFIGURED');
});
test('route-adjudicate cannot skip the preflight when the policy script is broken', (t) => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-ha-mutate-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  for (const entry of ['scripts', 'lib', 'evals']) {
    fs.cpSync(path.join(root, entry), path.join(copy, entry), { recursive: true });
  }
  fs.writeFileSync(path.join(copy, 'scripts', 'model-policy.mjs'), 'process.exit(1);\n');
  const res = spawnSync(process.execPath, [path.join(copy, 'scripts', 'route-adjudicate.mjs'), 'case', '--id', 'behavior-preserving-cleanup', '--text',
    '路由器状态：已路由\n路由：refactor\n模型策略：L0\n降级：无\n可用模型：未确认'], { encoding: 'utf8', shell: false });
  assert.equal(res.status, 1);
  const out = JSON.parse(res.stdout);
  assert.equal(out.adjudication.status, 'FAIL');
  assert.deepEqual(out.adjudication.reasons, ['preflight-unavailable']);
});
test('hosts.json binds every confirmed capability to a recorded observation', () => {
  const hosts = JSON.parse(fs.readFileSync(path.join(root, 'evals/hosts.json'), 'utf8'));
  const capabilitySet = new Set(hosts.capabilities);
  assert.ok(capabilitySet.has('hooks'), 'hooks must be a registered capability');
  for (const host of hosts.hosts) {
    const covered = new Set((host.manualObservations || []).flatMap((obs) => obs.capabilities || []));
    for (const capability of host.confirmed) {
      assert.ok(covered.has(capability), `${host.id} confirms ${capability} without an observation`);
    }
    for (const observation of host.manualObservations || []) {
      assert.ok(Array.isArray(observation.capabilities), `${host.id}/${observation.id} needs capabilities`);
      for (const capability of observation.capabilities) assert.ok(capabilitySet.has(capability), `${host.id}/${observation.id}: ${capability}`);
    }
  }
  // Claude Code, Codex CLI and Pi expose resumable native sessions, not a native Goal object.
  for (const hostId of ['claude-code', 'codex-cli', 'pi-agent']) {
    const host = hosts.hosts.find((entry) => entry.id === hostId);
    assert.ok(host.unknown.includes('native-goal'), `${hostId} must not claim a native Goal object`);
  }
});

test('a case that opts out of the preflight is not failed by the snapshot guard', async () => {
  const { adjudicateCase } = await import('../lib/route-contract.mjs');
  const parsed = { ok: true, status: 'PARSED', fields: { routerStatus: '已路由', route: 'investigation', modelPolicy: 'L0', downgrade: '无', availableModels: '未确认' } };
  const optedOut = adjudicateCase({ id: 'opt-out', expectedRoute: 'investigation', expect: { runModelPolicy: false } }, parsed, { modelPolicySnapshot: null });
  assert.equal(optedOut.status, 'PASS');
  // Opting out of the preflight must not skip the route assertions.
  const wrongRoute = adjudicateCase({ id: 'opt-out', expectedRoute: 'feature', expect: { runModelPolicy: false } }, parsed, { modelPolicySnapshot: null });
  assert.equal(wrongRoute.status, 'FAIL');
  assert.ok(wrongRoute.reasons.some((reason) => reason.startsWith('route')), JSON.stringify(wrongRoute));
  const tierMismatch = adjudicateCase({ id: 'opt-out', expectedRoute: 'investigation', expect: { runModelPolicy: false, modelPolicyExact: 'L2' } }, parsed, { modelPolicySnapshot: null });
  assert.equal(tierMismatch.status, 'FAIL');
  const required = adjudicateCase({ id: 'requires-preflight', expectedRoute: 'investigation' }, parsed, { modelPolicySnapshot: null, requirePreflight: true });
  assert.equal(required.status, 'FAIL');
  assert.deepEqual(required.reasons, ['preflight-snapshot-invalid']);
});

test('skill-gate adjudicates deterministically: full pair allows, partial declines, unknown fails', async () => {
  const { pathToFileURL } = await import('node:url');
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(root, 'lib', 'host-gates.mjs')).href);
  // DS-0310-B + H06: an ALLOW fixture now needs current-version PASS evidence naming each gated capability with hostVersion.
  const pairObs = [{ id: 'cur-pair', recordedAt: '2026-12-02', pluginVersion: '0.3.9', hostVersion: '1.0.0', kind: 'host-manual', scope: 'current', outcome: 'PASS', ciAsserts: false, summary: 'pair exercised on the current version', capabilities: ['parallel-agents', 'isolated-workspace'] }];
  const currentBoundary = { currentPluginVersion: '0.3.9', verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' };
  const registry = {
    capabilities: ['parallel-agents', 'isolated-workspace', 'readonly-execution'],
    skillGates: { arena: ['parallel-agents', 'isolated-workspace'], swarm: ['parallel-agents', 'isolated-workspace'] },
    // DS-PAR-4: the registry declares the parallel scenario capability set separately from the
    // per-skill gates; the runtime gate judges the scenario on its own.
    parallelCapabilities: ['parallel-agents', 'isolated-workspace'],
    hosts: [
      { id: 'full', acceptance: { admission: 'experimental' }, confirmed: ['parallel-agents', 'isolated-workspace'],
        evidenceBoundary: currentBoundary, manualObservations: pairObs },
      { id: 'partial', acceptance: { admission: 'unverified' }, confirmed: ['parallel-agents'] },
    ],
  };
  const allowed = adjudicateSkillGates(registry, 'full');
  assert.equal(allowed.status, 'PASS');
  assert.equal(allowed.parallelAllowed, true);
  const declined = adjudicateSkillGates(registry, 'partial');
  assert.equal(declined.status, 'PASS', 'a correct DECLINE is a passing adjudication');
  assert.equal(declined.parallelAllowed, false);
  assert.deepEqual(declined.gates[0].missing, ['isolated-workspace']);
  const unknown = adjudicateSkillGates(registry, 'ghost');
  assert.equal(unknown.status, 'FAIL');
  assert.equal(unknown.reason, 'unknown-host');
  assert.equal(adjudicateSkillGates({ capabilities: [], hosts: [] }, 'x').reason, 'skill-gates-missing');
  // An inconsistent registry (the same capability confirmed AND unknown) must fail closed.
  const inconsistent = adjudicateSkillGates({
    ...registry,
    hosts: [{ id: 'split', acceptance: { admission: 'unverified' },
      confirmed: ['parallel-agents', 'isolated-workspace'], unknown: ['parallel-agents'] }],
  }, 'split');
  assert.equal(inconsistent.parallelAllowed, false, 'confirmed+unknown must not open the parallel door');
  assert.deepEqual(inconsistent.gates[0].missing, ['parallel-agents']);
  // An EMPTY gate list must not read as "nothing is required" — it would open the parallel door.
  const empty = adjudicateSkillGates({ ...registry,
    skillGates: { arena: [], swarm: [] } }, 'full');
  assert.equal(empty.parallelAllowed, false, 'an empty gate must fail closed');
  assert.equal(empty.gates[0].reason, 'malformed-gate');
  // A malformed gate (not an array) must degrade, not throw.
  const malformed = adjudicateSkillGates({ ...registry,
    skillGates: { arena: 'parallel-agents' } }, 'full');
  assert.equal(malformed.parallelAllowed, false);
  assert.equal(malformed.gates[0].reason, 'malformed-gate');
  // Admission is the second gate: an unverified or fixture host never runs parallel skills, even
  // when its capability list says the pair is confirmed.
  for (const admission of ['unverified', 'fixture']) {
    const untrusted = adjudicateSkillGates({ ...registry,
      hosts: [{ id: 'adm', acceptance: { admission }, confirmed: ['parallel-agents', 'isolated-workspace'] }] }, 'adm');
    assert.equal(untrusted.parallelAllowed, false, `admission ${admission} must not allow parallel`);
    assert.equal(untrusted.admissionTrusted, false);
    assert.equal(untrusted.decision, 'DECLINE');
  }
  const trusted = adjudicateSkillGates({ ...registry,
    hosts: [{ id: 'adm', acceptance: { admission: 'experimental' }, confirmed: ['parallel-agents', 'isolated-workspace'],
      evidenceBoundary: currentBoundary, manualObservations: pairObs }] }, 'adm');
  assert.equal(trusted.parallelAllowed, true);
  assert.equal(trusted.decision, 'ALLOW');
  // Fail closed by default: only explicitly trusted admission values may open the door. A typo,
  // stray whitespace or an unknown future value is NOT trusted (a blacklist would trust it).
  for (const admission of ['unverifed', 'un-verified', '', 'bogus-admission', 'EXPERIMENTAL', 'Experimental']) {
    const drifted = adjudicateSkillGates({ ...registry,
      hosts: [{ id: 'adm', acceptance: { admission }, confirmed: ['parallel-agents', 'isolated-workspace'] }] }, 'adm');
    assert.equal(drifted.parallelAllowed, false, `admission "${admission}" must not be trusted`);
    assert.equal(drifted.admissionTrusted, false);
  }
  // Surrounding whitespace is a formatting difference, not a different admission: gate and
  // check-plugin must agree on it (both trim, both case-sensitive).
  const spaced = adjudicateSkillGates({ ...registry,
    hosts: [{ id: 'adm', acceptance: { admission: ' experimental ' }, confirmed: ['parallel-agents', 'isolated-workspace'],
      evidenceBoundary: currentBoundary, manualObservations: pairObs }] }, 'adm');
  assert.equal(spaced.parallelAllowed, true, 'trimmed trusted admission stays trusted');
  assert.equal(spaced.admission, 'experimental');
  // A missing admission is untrusted as well.
  const noAdmission = adjudicateSkillGates({ ...registry,
    hosts: [{ id: 'adm', acceptance: {}, confirmed: ['parallel-agents', 'isolated-workspace'] }] }, 'adm');
  assert.equal(noAdmission.parallelAllowed, false);
  // An unknown capability inside a gate must surface, not silently allow.
  const broken = adjudicateSkillGates({ ...registry,
    skillGates: { arena: ['parallel-agents', 'nonexistent-capability'] } }, 'full');
  assert.equal(broken.gates[0].allowed, false);
  assert.deepEqual(broken.gates[0].unknownCapabilities, ['nonexistent-capability']);
});

test('skill-gate requires current-version evidence: stale confirmations never open the parallel door', async () => {
  const { pathToFileURL } = await import('node:url');
  const { adjudicateSkillGates } = await import(pathToFileURL(path.join(root, 'lib', 'host-gates.mjs')).href);
  const base = {
    capabilities: ['parallel-agents', 'isolated-workspace'],
    skillGates: { arena: ['parallel-agents', 'isolated-workspace'], swarm: ['parallel-agents', 'isolated-workspace'] },
    parallelCapabilities: ['parallel-agents', 'isolated-workspace'],
  };
  const pairObs = [{ id: 'cur-pair', recordedAt: '2026-12-02', pluginVersion: '0.3.9', hostVersion: '1.0.0', kind: 'host-manual', scope: 'current', outcome: 'PASS', ciAsserts: false, summary: 'pair exercised on the current version', capabilities: ['parallel-agents', 'isolated-workspace'] }];
  const host = (boundary, manualObservations = []) => ({
    id: 'h',
    acceptance: { admission: 'experimental' },
    confirmed: ['parallel-agents', 'isolated-workspace'],
    ...(boundary === undefined ? {} : { evidenceBoundary: boundary }),
    ...(manualObservations.length ? { manualObservations } : {}),
  });
  // v0.3.7-era confirmations on an old plugin version must not authorize a current-version host:
  // a trusted admission and a fully confirmed pair still decline when the evidence is historical.
  const historical = adjudicateSkillGates(
    { ...base, hosts: [host({ currentPluginVersion: '0.3.9', verifiedAtCurrentVersion: false, status: 'HISTORICAL_ONLY' })] }, 'h');
  assert.equal(historical.parallelAllowed, false, 'historical-only evidence must not open the parallel door');
  assert.equal(historical.evidenceCurrency, false);
  assert.equal(historical.decision, 'DECLINE');
  const contradictory = [
    { verifiedAtCurrentVersion: false, status: 'BLOCKED' },
    { verifiedAtCurrentVersion: true, status: 'HISTORICAL_ONLY' }, // boundary contradicts itself
    { verifiedAtCurrentVersion: false, status: 'VERIFIED_CURRENT' }, // ...in the other direction
    { verifiedAtCurrentVersion: true }, // status missing
    undefined, // boundary missing entirely
  ];
  for (const boundary of contradictory) {
    const declined = adjudicateSkillGates({ ...base, hosts: [host(boundary)] }, 'h');
    assert.equal(declined.parallelAllowed, false, `boundary ${JSON.stringify(boundary) ?? 'missing'} must decline`);
    assert.equal(declined.evidenceCurrency, false);
  }
  const current = adjudicateSkillGates(
    { ...base, hosts: [host({ currentPluginVersion: '0.3.9', verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' }, pairObs)] }, 'h');
  assert.equal(current.parallelAllowed, true);
  assert.equal(current.evidenceCurrency, true);
  assert.equal(current.decision, 'ALLOW');
  const partial = adjudicateSkillGates(
    { ...base, hosts: [host({ currentPluginVersion: '0.3.9', verifiedAtCurrentVersion: true, status: 'PARTIAL_CURRENT' }, pairObs)] }, 'h');
  assert.equal(partial.parallelAllowed, true, 'PARTIAL_CURRENT with a true verified flag still gates on current evidence');
  // DS-0310-B: a current host-wide stamp with NO per-capability observation is not enough —
  // host-wide currency must never bless a confirmed pair without named current evidence.
  const stampOnly = adjudicateSkillGates(
    { ...base, hosts: [host({ currentPluginVersion: '0.3.9', verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' })] }, 'h');
  assert.equal(stampOnly.parallelAllowed, false, 'a host-wide current stamp without named capability evidence must decline');
  assert.equal(stampOnly.gates[0].reason, 'capabilities-not-current');
});

test('skill-gate CLI: real registry declines pi-web parallel mode; unknown host exits non-zero', () => {
  const declined = runCli(['skill-gate', 'pi-web', '--compact']);
  assert.equal(declined.status, 0, 'a DECLINE is a correct adjudication and exits 0');
  const body = JSON.parse(declined.stdout);
  assert.equal(body.parallelAllowed, false);
  assert.equal(body.decision, 'DECLINE', 'the decision vocabulary the router reads must be present');
  assert.match(body.scope, /parallel-execution-only/,
    'the gate must state that it governs parallel execution only, not sequential independent review');
  assert.ok(body.gates.every((gate) => gate.allowed === false));
  assert.ok(body.nextAction, 'a decline must say what to do instead');
  const bad = runCli(['skill-gate', 'no-such-host', '--compact']);
  assert.notEqual(bad.status, 0);
  assert.equal(JSON.parse(bad.stdout).status, 'FAIL');
  assert.equal(JSON.parse(bad.stdout).decision, 'DECLINE');
});
