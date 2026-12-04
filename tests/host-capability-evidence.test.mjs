import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { adjudicateSkillGates } from '../lib/host-gates.mjs';

// DS-0310-B: parallel admission must be justified PER REQUIRED CAPABILITY by a current-version
// PASS observation, not by the host-wide evidenceBoundary stamp alone. A host marked
// PARTIAL_CURRENT because ONE unrelated capability was re-verified must not resurrect historical
// parallel confirmations through the host-wide flag ("currency by association").

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CURRENT = '0.3.9';

function obs(id, scope, outcome, pluginVersion, capabilities) {
  return { id, recordedAt: '2026-12-02', pluginVersion, hostVersion: '1.0.0', kind: 'host-manual', scope, outcome, ciAsserts: false, summary: id, capabilities };
}
function host(over = {}) {
  return {
    id: 'h',
    acceptance: { admission: 'experimental' },
    confirmed: ['parallel-agents', 'isolated-workspace'],
    unknown: ['session-recovery'],
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' },
    manualObservations: [],
    ...over,
  };
}
function gate(hostObj) {
  return adjudicateSkillGates({
    capabilities: ['parallel-agents', 'isolated-workspace', 'session-recovery'],
    skillGates: { arena: ['parallel-agents', 'isolated-workspace'], swarm: ['parallel-agents', 'isolated-workspace'] },
    // DS-PAR-4: the registry declares the parallel scenario capability set separately from the
    // per-skill gates; the runtime gate judges it independently.
    parallelCapabilities: ['parallel-agents', 'isolated-workspace'],
    hosts: [hostObj],
  }, 'h');
}
const pairCurrent = [obs('cur-pair', 'current', 'PASS', CURRENT, ['parallel-agents', 'isolated-workspace'])];

test('B01/B11: historical parallel pair + current observation of an unrelated capability must DECLINE', () => {
  const stale = gate(host({
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'PARTIAL_CURRENT' },
    manualObservations: [
      obs('hist-parallel', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace']),
      obs('cur-session', 'current', 'PASS', CURRENT, ['session-recovery']),
    ],
  }));
  assert.equal(stale.decision, 'DECLINE', 'host-wide PARTIAL_CURRENT must not bless historical parallel evidence');
  assert.equal(stale.parallelAllowed, false);
  assert.deepEqual(stale.gates[0].stale, ['parallel-agents', 'isolated-workspace']);
  // B11: even the strongest host-wide stamp (VERIFIED_CURRENT) cannot bypass per-capability currency.
  const tampered = gate(host({
    manualObservations: [
      obs('hist-parallel', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace']),
      obs('cur-session', 'current', 'PASS', CURRENT, ['session-recovery']),
    ],
  }));
  assert.equal(tampered.decision, 'DECLINE', 'host-wide VERIFIED_CURRENT must not bypass per-capability verification');
});

test('B02/B03: each half of the pair needs its own current evidence', () => {
  const onlyParallel = gate(host({
    manualObservations: [
      obs('hist-both', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace']),
      obs('cur-par', 'current', 'PASS', CURRENT, ['parallel-agents']),
    ],
  }));
  assert.equal(onlyParallel.decision, 'DECLINE');
  assert.deepEqual(onlyParallel.gates[0].stale, ['isolated-workspace']);
  const onlyIsolated = gate(host({
    manualObservations: [
      obs('hist-both', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace']),
      obs('cur-iso', 'current', 'PASS', CURRENT, ['isolated-workspace']),
    ],
  }));
  assert.equal(onlyIsolated.decision, 'DECLINE');
  assert.deepEqual(onlyIsolated.gates[0].stale, ['parallel-agents']);
});

test('B04: both required capabilities with credible current PASS evidence allow (other gates intact)', () => {
  const allowed = gate(host({ manualObservations: pairCurrent }));
  assert.equal(allowed.decision, 'ALLOW');
  assert.equal(allowed.parallelAllowed, true);
  assert.deepEqual(allowed.gates.map((g) => g.allowed), [true, true]);
  // Admission is still required: current evidence with an untrusted admission stays DECLINE.
  const untrusted = gate({ ...host({ manualObservations: pairCurrent }), acceptance: { admission: 'unverified' } });
  assert.equal(untrusted.decision, 'DECLINE');
});

test('B08(review CE1b): a boundary without a declared plugin version anchors nothing as current', () => {
  const anchorless = gate({
    id: 'h',
    acceptance: { admission: 'experimental' },
    confirmed: ['parallel-agents', 'isolated-workspace'],
    unknown: ['session-recovery'],
    // Hand-edited registry: no currentPluginVersion anywhere — undefined must not wildcard-match.
    evidenceBoundary: { verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT' },
    manualObservations: [obs('cur-pair', 'current', 'PASS', undefined, ['parallel-agents', 'isolated-workspace'])],
  });
  assert.equal(anchorless.decision, 'DECLINE', 'a missing anchor is not a wildcard: no observation can be current');
});

test('B05: a current observation with empty capabilities confirms nothing', () => {
  const declined = gate(host({
    manualObservations: [
      obs('hist-both', 'historical', 'PASS', '0.3.7', ['parallel-agents', 'isolated-workspace']),
      obs('cur-empty', 'current', 'PASS', CURRENT, []),
    ],
  }));
  assert.equal(declined.decision, 'DECLINE');
});

test('B06: BLOCKED, PARTIAL or non-PASS current outcomes are not live-pass evidence', () => {
  for (const outcome of ['BLOCKED', 'PARTIAL', 'FAIL', undefined]) {
    const declined = gate(host({
      manualObservations: [obs('cur-blocked', 'current', outcome, CURRENT, ['parallel-agents', 'isolated-workspace'])],
    }));
    assert.equal(declined.parallelAllowed, false, `outcome ${JSON.stringify(outcome)} must not open the parallel door`);
  }
});

test('B07: a current observation must target the boundary plugin version', () => {
  const drifted = gate(host({
    // Author kept scope=current but the observation targets an older plugin build than the boundary.
    manualObservations: [obs('cur-stale', 'current', 'PASS', '0.3.8', ['parallel-agents', 'isolated-workspace'])],
  }));
  assert.equal(drifted.decision, 'DECLINE', 'version drift inside scope=current must decline at runtime');
});

test('B09: self-contradictory evidence status or confirmed+unknown collision declines', () => {
  const contradicts = gate(host({
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'HISTORICAL_ONLY' },
    manualObservations: pairCurrent,
  }));
  assert.equal(contradicts.decision, 'DECLINE');
  assert.equal(contradicts.evidenceCurrency, false);
  const collision = gate({
    ...host({ manualObservations: pairCurrent }),
    confirmed: ['parallel-agents', 'isolated-workspace'],
    unknown: ['parallel-agents'],
  });
  assert.equal(collision.decision, 'DECLINE');
  assert.deepEqual(collision.gates[0].missing, ['parallel-agents']);
});

test('B10: parallel unavailable but sequential review-capable host declines only the parallel door', () => {
  const declined = gate(host({
    confirmed: ['session-recovery'],
    unknown: ['parallel-agents', 'isolated-workspace'],
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'PARTIAL_CURRENT' },
    manualObservations: [obs('cur-session', 'current', 'PASS', CURRENT, ['session-recovery'])],
  }));
  assert.equal(declined.status, 'PASS', 'a correct DECLINE is a passing adjudication, not an error');
  assert.equal(declined.decision, 'DECLINE');
  assert.match(declined.scope, /sequential/, 'the verdict must still permit sequential independent review');
});

test('B12: the skill-gate CLI verdict equals the direct lib verdict for real registry hosts', () => {
  for (const hostId of ['pi-agent', 'pi-web', 'claude-code']) {
    const cli = spawnSync(process.execPath, [path.join(root, 'scripts', 'host-acceptance.mjs'), 'skill-gate', hostId, '--compact'], {
      encoding: 'utf8', shell: false, cwd: root,
    });
    const fromCli = JSON.parse(cli.stdout);
    const fromLib = adjudicateSkillGates(JSON.parse(fs.readFileSync(path.join(root, 'evals', 'hosts.json'), 'utf8')), hostId);
    assert.equal(fromCli.decision, fromLib.decision, `${hostId}: CLI decision must match lib`);
    assert.equal(fromCli.parallelAllowed, fromLib.parallelAllowed, `${hostId}: CLI parallelAllowed must match lib`);
  }
});

test('Phase 4 H06: parallel capabilities stitched across different hostVersions or missing hostVersion must DECLINE', () => {
  const split = gate(host({
    manualObservations: [
      { ...obs('cur-par', 'current', 'PASS', CURRENT, ['parallel-agents']), hostVersion: '1.0.0' },
      { ...obs('cur-iso', 'current', 'PASS', CURRENT, ['isolated-workspace']), hostVersion: '2.0.0' },
    ],
  }));
  assert.equal(split.decision, 'DECLINE');
  assert.equal(split.parallelAllowed, false);
  assert.equal(split.parallelScenario.reason, 'parallel-capability-version-split');
  assert.equal(split.parallelScenario.coherentHostVersion, null);
  assert.equal(split.gates[0].reason, 'capabilities-version-split');

  const emptyHv = gate(host({
    manualObservations: [
      { ...obs('cur-pair-blank', 'current', 'PASS', CURRENT, ['parallel-agents', 'isolated-workspace']), hostVersion: '   ' },
    ],
  }));
  assert.equal(emptyHv.decision, 'DECLINE');
  assert.equal(emptyHv.parallelAllowed, false);

  // Separate observations in the SAME coherent hostVersion DO pass cleanly
  const sameHv = gate(host({
    manualObservations: [
      { ...obs('cur-par', 'current', 'PASS', CURRENT, ['parallel-agents']), hostVersion: '1.5.0' },
      { ...obs('cur-iso', 'current', 'PASS', CURRENT, ['isolated-workspace']), hostVersion: '1.5.0' },
    ],
  }));
  assert.equal(sameHv.decision, 'ALLOW');
  assert.equal(sameHv.parallelAllowed, true);
  assert.equal(sameHv.parallelScenario.coherentHostVersion, '1.5.0');
});

test('R03a/R03b: fixture-sim, kind-less and unknown-spelling current PASS are not live evidence', () => {
  // The runtime gate must agree with the registry validator: only a real host speaking for
  // itself (host-manual / host-live) produces live evidence — a simulation never does.
  const sim = gate(host({ manualObservations: [{ ...pairCurrent[0], kind: 'fixture-sim' }] }));
  assert.equal(sim.decision, 'DECLINE');
  assert.deepEqual(sim.gates[0].stale, ['parallel-agents', 'isolated-workspace']);
  const { kind: _kind, ...kindless } = pairCurrent[0];
  assert.equal(gate(host({ manualObservations: [kindless] })).decision, 'DECLINE');
  assert.equal(gate(host({ manualObservations: [{ ...pairCurrent[0], kind: 'host-manuall' }] })).decision, 'DECLINE');
  assert.equal(gate(host({ manualObservations: [{ ...pairCurrent[0], kind: 'import-self-reported' }] })).decision, 'DECLINE');
  // host-live remains trusted alongside host-manual.
  assert.equal(gate(host({ manualObservations: [{ ...pairCurrent[0], kind: 'host-live' }] })).decision, 'ALLOW');
});

test('R03c: same-hostVersion contradictions resolve by recordedAt; ties fail closed', () => {
  const revoked = gate(host({ manualObservations: [
    { ...pairCurrent[0], id: 'p', recordedAt: '2026-11-01' },
    { ...pairCurrent[0], id: 'b', recordedAt: '2026-12-01', outcome: 'BLOCKED' },
  ] }));
  assert.equal(revoked.decision, 'DECLINE', 'a later BLOCKED must revoke the earlier PASS');
  assert.deepEqual(revoked.gates[0].stale, ['parallel-agents', 'isolated-workspace']);
  const recovered = gate(host({ manualObservations: [
    { ...pairCurrent[0], id: 'b', recordedAt: '2026-11-01', outcome: 'BLOCKED' },
    { ...pairCurrent[0], id: 'p', recordedAt: '2026-12-01' },
  ] }));
  assert.equal(recovered.decision, 'ALLOW', 'a later PASS must recover — no permanent rejection');
  const tie = gate(host({ manualObservations: [
    { ...pairCurrent[0], id: 'p' },
    { ...pairCurrent[0], id: 'b', outcome: 'BLOCKED' },
  ] }));
  assert.equal(tie.decision, 'DECLINE', 'same-timestamp PASS vs BLOCKED cannot be adjudicated: fail closed');
});

test('R03d: a declared boundary build anchor binds live evidence to that exact build', () => {
  const anchored = (manualObservations) => host({
    evidenceBoundary: { currentPluginVersion: CURRENT, verifiedAtCurrentVersion: true, status: 'VERIFIED_CURRENT', currentPluginBuild: 'build-x' },
    manualObservations,
  });
  assert.equal(gate(anchored(pairCurrent)).decision, 'DECLINE', 'evidence without a build cannot authorize a build-anchored boundary');
  assert.equal(gate(anchored([{ ...pairCurrent[0], pluginBuild: 'build-y' }])).decision, 'DECLINE');
  assert.equal(gate(anchored([{ ...pairCurrent[0], pluginBuild: 'build-x' }])).decision, 'ALLOW');
  // Legacy boundary WITHOUT a build anchor tolerates build-less observations (registry unchanged).
  assert.equal(gate(host({ manualObservations: pairCurrent })).decision, 'ALLOW');
});

test('R03 review P1-3: malformed or undated recordedAt can never adjudicate (fail closed)', () => {
  const allowed = gate(host({ manualObservations: pairCurrent }));
  assert.equal(allowed.decision, 'ALLOW');
  // A lexicographic PASS ("999") must not supersede a real ISO BLOCKED revocation.
  const lexical = gate(host({ manualObservations: [
    { ...pairCurrent[0], id: 'p', recordedAt: '999' },
    { ...pairCurrent[0], id: 'b', recordedAt: '2026-12-01', outcome: 'BLOCKED' },
  ] }));
  assert.equal(lexical.decision, 'DECLINE');
  // An undated trusted PASS is not adjudicable evidence at all.
  const undated = gate(host({ manualObservations: [{ ...pairCurrent[0], recordedAt: undefined }] }));
  assert.equal(undated.decision, 'DECLINE');
  // Unpadded dates are not well-formed either.
  const padded = gate(host({ manualObservations: [{ ...pairCurrent[0], recordedAt: '2026-12-1' }] }));
  assert.equal(padded.decision, 'DECLINE');
});
