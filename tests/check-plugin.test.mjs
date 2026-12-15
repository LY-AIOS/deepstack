import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Guards are only real if a plausible drift makes them fail: every case mutates a copy of the tree.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const copyEntries = ['scripts', 'lib', 'evals', 'skills', 'docs', 'templates', 'extensions', 'plugin.json', 'package.json', '.claude-plugin', '.zcode-plugin'];

function copyTree(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-check-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  for (const entry of copyEntries) {
    fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true });
  }
  return dir;
}
function check(dir) {
  const result = spawnSync(process.execPath, [path.join(dir, 'scripts', 'check-plugin.mjs')], { encoding: 'utf8', shell: false });
  return { code: result.status, text: `${result.stdout}\n${result.stderr}` };
}
function mutate(file, from, to) {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `mutation anchor missing in ${file}: ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
}

test('the plugin contract passes on the pristine tree', (t) => {
  const dir = copyTree(t);
  assert.equal(check(dir).code, 0);
});
test('renaming a route output field or its enum vocabulary fails the contract', (t) => {
  const dir = copyTree(t);
  mutate(path.join(dir, 'skills/deepstack/SKILL.md'), '模型策略：<L0 / L1 / L2>', '模型级别：<L0 / L1 / L2>');
  const renamed = check(dir);
  assert.equal(renamed.code, 1);
  assert.match(renamed.text, /route output must contain exactly one 模型策略 field line/);

  // A concrete route value would freeze the template; it must be rejected.
  const dir2 = copyTree(t);
  mutate(path.join(dir2, 'skills/deepstack/SKILL.md'), '路由：<主流程>', '路由：<investigation>');
  const pinned = check(dir2);
  assert.equal(pinned.code, 1);
  assert.match(pinned.text, /路由 must stay verbatim/);
});
test('a typo in an expectation key or trigger name disables no guard silently', (t) => {
  const dir = copyTree(t);
  mutate(path.join(dir, 'evals/router-cases.json'), '"modelPolicyMin": "L2"', '"modelPolicyMinn": "L2"');
  const typo = check(dir);
  assert.equal(typo.code, 1);
  assert.match(typo.text, /unknown expect key modelPolicyMinn/);

  const dir2 = copyTree(t);
  const modelPolicyFile = path.join(dir2, 'evals/model-policy.json');
  const modelPolicy = JSON.parse(fs.readFileSync(modelPolicyFile, 'utf8'));
  modelPolicy.executableCases[0].forbiddenTriggers = ['securityy'];
  fs.writeFileSync(modelPolicyFile, `${JSON.stringify(modelPolicy, null, 2)}\n`);
  const trigger = check(dir2);
  assert.equal(trigger.code, 1);
  assert.match(trigger.text, /names unknown trigger securityy/);
});
test('a confirmed capability without a covering observation fails', (t) => {
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  hosts.capabilities.push('hooks-extra');
  for (const host of hosts.hosts) {
    if (host.id === 'claude-code') host.confirmed.push('hooks-extra');
    else host.unknown.push('hooks-extra');
  }
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const result = check(dir);
  assert.equal(result.code, 1);
  assert.match(result.text, /confirms hooks-extra without an observation that covers it/);
});
test('a confirmed parallel-gated capability without current-version PASS evidence fails the mirror (DS-0310-B)', (t) => {
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  const piWeb = hosts.hosts.find((host) => host.id === 'pi-web');
  // pi-agent's only current-version observation names no capability, yet its host-wide stamp is
  // PARTIAL_CURRENT: confirming the parallel pair on top of that stamp must fail the mirror.
  piWeb.confirmed.push('parallel-agents', 'isolated-workspace');
  piWeb.unknown = piWeb.unknown.filter((c) => c !== 'parallel-agents' && c !== 'isolated-workspace');
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const stale = check(dir);
  assert.equal(stale.code, 1);
  assert.match(stale.text, /confirms parallel-agents \(a parallel-gated capability\) without a current-version PASS observation/);
  assert.match(stale.text, /confirms isolated-workspace \(a parallel-gated capability\) without a current-version PASS observation/);
  // The mirror is satisfiable, not a blanket ban: naming the pair in a current PASS observation passes.
  const liveObs = piWeb.manualObservations.find((observation) => observation.scope === 'current'
    && observation.outcome === 'PASS' && observation.pluginVersion === piWeb.evidenceBoundary.currentPluginVersion);
  // ADD to the observation's capabilities (never replace wholesale): other capabilities already
  // confirmed on the strength of this observation must keep their cover.
  liveObs.capabilities = [...new Set([...(liveObs.capabilities || []), 'parallel-agents', 'isolated-workspace'])];
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const live = check(dir);
  assert.equal(live.code, 0, live.text);
});
test('an observation outcome outside the closed vocabulary fails CI', (t) => {
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  hosts.hosts[0].manualObservations[0].outcome = 'LGTM';
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const result = check(dir);
  assert.equal(result.code, 1);
  assert.match(result.text, /outcome must be PASS\|PARTIAL\|BLOCKED/);
});

test('a missing manifest or a peer dependency fails the contract', (t) => {
  const dir = copyTree(t);
  fs.rmSync(path.join(dir, 'plugin.json'));
  const missing = check(dir);
  assert.equal(missing.code, 1);
  assert.match(missing.text, /plugin\.json: required manifest is missing/);

  const dir2 = copyTree(t);
  const pkgFile = path.join(dir2, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  pkg.peerDependencies = { evil: '*' };
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const peers = check(dir2);
  assert.equal(peers.code, 1);
  assert.match(peers.text, /peerDependencies must remain empty/);
});

test('a scoped npm name is allowed, but the plugin identity must still match', (t) => {
  const dir = copyTree(t);
  const pkgFile = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));

  pkg.name = `@ly-aios/${JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).name}`;
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const scoped = check(dir);
  assert.equal(scoped.code, 0, scoped.text);

  // The scope is only a registry prefix: a different basename is still drift.
  pkg.name = '@ly-aios/something-else';
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const mismatched = check(dir);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.text, /package\.json: name differs from canonical manifest/);
});

// Version mutations must never hardcode the current release version: read it from the copied tree
// so the counterexamples keep working across version bumps (they did not, once, and that failure
// shipped — keep these derived from plugin.json).
function canonicalVersionOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).version;
}
function mutateVersion(dir, file, nextVersion) {
  const target = path.join(dir, file);
  const manifest = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (manifest.plugins) manifest.plugins[0].version = nextVersion;
  else manifest.version = nextVersion;
  fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`);
}

test('version drift in any release manifest fails the contract', (t) => {
  const dir = copyTree(t);
  mutateVersion(dir, '.zcode-plugin/plugin.json', '9.9.9');
  const zcode = check(dir);
  assert.equal(zcode.code, 1);
  assert.match(zcode.text, /\.zcode-plugin\/plugin\.json: version differs from canonical manifest/);

  const dir2 = copyTree(t);
  mutateVersion(dir2, '.claude-plugin/marketplace.json', '0.0.1');
  const marketplace = check(dir2);
  assert.equal(marketplace.code, 1);
  assert.match(marketplace.text, /marketplace\.json: plugin entry version differs from canonical manifest/);

  const dir3 = copyTree(t);
  mutateVersion(dir3, 'package.json', `${canonicalVersionOf(dir3)}.1`);
  const pkg = check(dir3);
  assert.equal(pkg.code, 1);
  assert.match(pkg.text, /package\.json: version differs from canonical manifest/);
});

test('a non-three-segment canonical version fails the contract', (t) => {
  const dir = copyTree(t);
  mutateVersion(dir, 'plugin.json', `${canonicalVersionOf(dir)}.1`);
  const result = check(dir);
  assert.equal(result.code, 1);
  assert.match(result.text, /three-segment SemVer/);
});

test('a stale evidenceBoundary.currentPluginVersion fails; historical observation versions do not', (t) => {
  const dir = copyTree(t);
  const canonical = canonicalVersionOf(dir);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  const staleVersion = canonical === '0.0.9' ? '0.0.8' : '0.0.9';
  hosts.hosts.find((host) => host.id === 'claude-code').evidenceBoundary.currentPluginVersion = staleVersion;
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const staleResult = check(dir);
  assert.equal(staleResult.code, 1);
  assert.match(staleResult.text, new RegExp(`evidenceBoundary\\.currentPluginVersion "${staleVersion}" must equal the canonical version ${canonical.replace(/\./g, '\\.')}`));

  // Historical observations legitimately keep old pluginVersion values; they are not drift.
  const dir2 = copyTree(t);
  const hosts2 = JSON.parse(fs.readFileSync(path.join(dir2, 'evals/hosts.json'), 'utf8'));
  const canonicalVersion = JSON.parse(fs.readFileSync(path.join(dir2, 'plugin.json'), 'utf8')).version;
  assert.ok(
    hosts2.hosts.some((host) => (host.manualObservations || []).some((obs) => obs.scope === 'historical' && obs.pluginVersion !== canonicalVersion)),
    'precondition: the pristine tree must carry historical observations at older plugin versions',
  );
  assert.equal(check(dir2).code, 0);
});

test('evidence currency invariants: contradictory boundary, stale parallel confirmation, mis-scoped current observation', (t) => {
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const contradict = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  contradict.hosts.find((host) => host.id === 'claude-code').evidenceBoundary.status = 'VERIFIED_CURRENT';
  fs.writeFileSync(hostsFile, `${JSON.stringify(contradict, null, 2)}\n`);
  const contradiction = check(dir);
  assert.equal(contradiction.code, 1);
  assert.match(contradiction.text, /status VERIFIED_CURRENT contradicts verifiedAtCurrentVersion=false/);

  // Re-introducing the v0.3.7-style parallel confirmation without current-version evidence
  // must fail CI, not just the runtime gate.
  const dir2 = copyTree(t);
  const hostsFile2 = path.join(dir2, 'evals/hosts.json');
  const staleParallel = JSON.parse(fs.readFileSync(hostsFile2, 'utf8'));
  const cc = staleParallel.hosts.find((host) => host.id === 'claude-code');
  cc.confirmed = [...cc.confirmed, 'parallel-agents', 'isolated-workspace'];
  fs.writeFileSync(hostsFile2, `${JSON.stringify(staleParallel, null, 2)}\n`);
  const staleResult = check(dir2);
  assert.equal(staleResult.code, 1);
  assert.match(staleResult.text, /confirms parallel capabilities while verifiedAtCurrentVersion=false/);

  const dir3 = copyTree(t);
  const hostsFile3 = path.join(dir3, 'evals/hosts.json');
  const scoped = JSON.parse(fs.readFileSync(hostsFile3, 'utf8'));
  const piAgent = scoped.hosts.find((host) => host.id === 'pi-agent');
  piAgent.manualObservations[0].scope = 'current'; // pluginVersion stays an older release
  fs.writeFileSync(hostsFile3, `${JSON.stringify(scoped, null, 2)}\n`);
  const scopedResult = check(dir3);
  assert.equal(scopedResult.code, 1);
  assert.match(scopedResult.text, /scope=current observation must target the canonical version/);

  const dir4 = copyTree(t);
  const hostsFile4 = path.join(dir4, 'evals/hosts.json');
  const malformed = JSON.parse(fs.readFileSync(hostsFile4, 'utf8'));
  malformed.hosts.find((host) => host.id === 'dsh').manualObservations[0].pluginVersion = 'latest';
  fs.writeFileSync(hostsFile4, `${JSON.stringify(malformed, null, 2)}\n`);
  const malformedResult = check(dir4);
  assert.equal(malformedResult.code, 1);
  assert.match(malformedResult.text, /pluginVersion must be three-segment SemVer/);
});

test('a stale duplicate marketplace entry cannot hide behind the first match', (t) => {
  const dir = copyTree(t);
  const file = path.join(dir, '.claude-plugin/marketplace.json');
  const marketplace = JSON.parse(fs.readFileSync(file, 'utf8'));
  marketplace.plugins.push({ ...marketplace.plugins[0], version: '0.1.0' });
  fs.writeFileSync(file, `${JSON.stringify(marketplace, null, 2)}\n`);
  const result = check(dir);
  assert.equal(result.code, 1);
  assert.match(result.text, /plugin entry #2 version differs from canonical manifest/);
});

test('H06: check-plugin rejects split-hostVersion parallel claims or missing hostVersion/kind on scope=current', (t) => {
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const reg = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  const canon = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).version;
  const h = reg.hosts.find((item) => item.id === 'pi-agent');
  h.confirmed = [...new Set([...h.confirmed, 'parallel-agents', 'isolated-workspace'])];
  h.unknown = h.unknown.filter((c) => c !== 'parallel-agents' && c !== 'isolated-workspace');
  h.manualObservations.push(
    { id: 'cur-par', recordedAt: '2026-12-04', pluginVersion: canon, hostVersion: '1.0.0', kind: 'host-manual', scope: 'current', outcome: 'PASS', ciAsserts: false, summary: 'p', capabilities: ['parallel-agents'] },
    { id: 'cur-iso', recordedAt: '2026-12-04', pluginVersion: canon, hostVersion: '2.0.0', kind: 'host-manual', scope: 'current', outcome: 'PASS', ciAsserts: false, summary: 'i', capabilities: ['isolated-workspace'] },
  );
  fs.writeFileSync(hostsFile, `${JSON.stringify(reg, null, 2)}\n`);
  const splitRes = check(dir);
  assert.equal(splitRes.code, 1);
  assert.match(splitRes.text, /across split hostVersions without one coherent hostVersion/);

  const dir2 = copyTree(t);
  const hostsFile2 = path.join(dir2, 'evals/hosts.json');
  const reg2 = JSON.parse(fs.readFileSync(hostsFile2, 'utf8'));
  const pw = reg2.hosts.find((item) => item.id === 'pi-web');
  pw.manualObservations.find((o) => o.scope === 'current').hostVersion = '';
  fs.writeFileSync(hostsFile2, `${JSON.stringify(reg2, null, 2)}\n`);
  const blankHv = check(dir2);
  assert.equal(blankHv.code, 1);
  assert.match(blankHv.text, /must declare a non-empty hostVersion/);
});

test('the gated mirror refuses fixture-sim current PASS and unknown kinds for parallel capabilities (R03)', (t) => {
  // Same-hostVersion drift guard: the CI mirror consumes the SHARED adjudicator, so a registry
  // that reopens the parallel door through a simulated or misspelled observation fails CI.
  const dir = copyTree(t);
  const hostsFile = path.join(dir, 'evals/hosts.json');
  const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  const piWeb = hosts.hosts.find((host) => host.id === 'pi-web');
  piWeb.confirmed.push('parallel-agents', 'isolated-workspace');
  piWeb.unknown = piWeb.unknown.filter((c) => c !== 'parallel-agents' && c !== 'isolated-workspace');
  const liveObs = piWeb.manualObservations.find((observation) => observation.scope === 'current'
    && observation.outcome === 'PASS' && observation.pluginVersion === piWeb.evidenceBoundary.currentPluginVersion);
  // ADD to the observation's capabilities (never replace wholesale): other capabilities already
  // confirmed on the strength of this observation must keep their cover.
  liveObs.capabilities = [...new Set([...(liveObs.capabilities || []), 'parallel-agents', 'isolated-workspace'])];
  liveObs.kind = 'fixture-sim';
  fs.writeFileSync(hostsFile, `${JSON.stringify(hosts, null, 2)}\n`);
  const sim = check(dir);
  assert.equal(sim.code, 1);
  assert.match(sim.text, /confirms parallel-agents \(a parallel-gated capability\) without a current-version PASS observation/);

  // An unknown kind spelling on a current observation is rejected by the closed vocabulary.
  const dir2 = copyTree(t);
  const hostsFile2 = path.join(dir2, 'evals/hosts.json');
  const hosts2 = JSON.parse(fs.readFileSync(hostsFile2, 'utf8'));
  const piWeb2 = hosts2.hosts.find((host) => host.id === 'pi-web');
  const obs2 = piWeb2.manualObservations.find((observation) => observation.scope === 'current');
  obs2.kind = 'host-manuall';
  fs.writeFileSync(hostsFile2, `${JSON.stringify(hosts2, null, 2)}\n`);
  const typo = check(dir2);
  assert.equal(typo.code, 1);
  assert.match(typo.text, /kind "host-manuall" must be one of/);

  // A boundary build anchor that no observation matches fails the mirror; a matching one passes.
  const dir3 = copyTree(t);
  const hostsFile3 = path.join(dir3, 'evals/hosts.json');
  const hosts3 = JSON.parse(fs.readFileSync(hostsFile3, 'utf8'));
  const piWeb3 = hosts3.hosts.find((host) => host.id === 'pi-web');
  piWeb3.confirmed.push('parallel-agents', 'isolated-workspace');
  piWeb3.unknown = piWeb3.unknown.filter((c) => c !== 'parallel-agents' && c !== 'isolated-workspace');
  const obs3 = piWeb3.manualObservations.find((observation) => observation.scope === 'current'
    && observation.outcome === 'PASS' && observation.pluginVersion === piWeb3.evidenceBoundary.currentPluginVersion);
  obs3.capabilities = [...new Set([...(obs3.capabilities || []), 'parallel-agents', 'isolated-workspace'])];
  piWeb3.evidenceBoundary.currentPluginBuild = 'build-x';
  fs.writeFileSync(hostsFile3, `${JSON.stringify(hosts3, null, 2)}\n`);
  const anchorless = check(dir3);
  assert.equal(anchorless.code, 1);
  assert.match(anchorless.text, /without a current-version PASS observation/);
  obs3.pluginBuild = 'build-x';
  fs.writeFileSync(hostsFile3, `${JSON.stringify(hosts3, null, 2)}\n`);
  const anchored = check(dir3);
  assert.equal(anchored.code, 0, anchored.text);
});

test('extension package version drift against canonical manifest fails check-plugin (R12-14)', (t) => {
  const dir = copyTree(t);
  const extPkgPath = path.join(dir, 'extensions', 'deepstack-pi', 'package.json');
  const extPkg = JSON.parse(fs.readFileSync(extPkgPath, 'utf8'));
  extPkg.version = '0.3.99';
  fs.writeFileSync(extPkgPath, `${JSON.stringify(extPkg, null, 2)}\n`);
  const mismatch = check(dir);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.text, /extensions\/deepstack-pi\/package\.json: version "0\.3\.99" differs from canonical manifest/);
});
