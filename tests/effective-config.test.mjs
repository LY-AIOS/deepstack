import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONFIG_DEFAULTS,
  ENFORCED_PROTECTED_PATHS,
  ENFORCED_SECURITY,
  loadEffectiveConfigAsync,
  resolveEffectiveConfig,
} from '../lib/effective-config.mjs';
import { collectWorkbenchRuntimeSnapshotAsync } from '../extensions/deepstack-pi/lib/workbench-state.js';

test('effective config: defaults are local/off and carry explicit provenance', () => {
  const result = resolveEffectiveConfig({ layers: [] });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'OK');
  assert.equal(result.config.git.workflow, 'branch-pr');
  assert.equal(result.config.git.writerPolicy, 'none');
  assert.equal(result.config.advisor.mode, 'off');
  assert.equal(result.config.security.externalConnectors, 'off');
  assert.equal(result.config.security.externalDataSharing, false);
  assert.deepEqual(result.config.hooks.protectedPaths, ENFORCED_PROTECTED_PATHS);
  assert.equal(result.provenance['git.workflow'].sources[0].layer, 'default');
  assert.equal(result.provenance['security.externalConnectors'].sources[0].layer, 'enforced');
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.errors, []);
});

test('effective config: layered override produces deterministic winner and provenance', () => {
  const result = resolveEffectiveConfig({ layers: [
    { name: 'user', path: '/user/config.json', data: { git: { workflow: 'main-only', baseBranch: 'main' }, verification: { requiredWorkflows: ['user-check'] } } },
    { name: 'project', path: 'deepstack.config.json', data: { git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'upstream' }, verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [{ component: 'project-verify', category: 'all' }] }, hooks: { protectedPaths: ['secrets/'] } } },
  ] });
  assert.equal(result.ok, true);
  assert.equal(result.config.git.workflow, 'branch-pr');
  assert.equal(result.config.git.remote, 'upstream');
  assert.equal(result.config.git.writerPolicy, 'none');
  assert.deepEqual(result.config.verification.requiredWorkflows, ['validate']);
  assert.equal(result.config.verification.requiredLocalChecks.length, 1);
  assert.equal(result.provenance['git.workflow'].sources[0].layer, 'project');
  assert.equal(result.provenance['git.workflow'].value, 'branch-pr');
  assert.equal(result.provenance['verification.requiredWorkflows'].sources[0].layer, 'project');
  for (const rule of ENFORCED_PROTECTED_PATHS) assert.ok(result.config.hooks.protectedPaths.includes(rule));
  assert.ok(result.config.hooks.protectedPaths.includes('secrets/'));
  assert.ok(result.provenance['hooks.protectedPaths'].sources.some((s) => s.layer === 'enforced'));
  assert.ok(result.provenance['hooks.protectedPaths'].sources.some((s) => s.layer === 'project'));
});

test('effective config: enforced security policy cannot be widened or narrowed by any layer', () => {
  const result = resolveEffectiveConfig({ layers: [
    { name: 'user', data: { security: { externalConnectors: 'on', externalDataSharing: true } } },
    { name: 'project', path: 'deepstack.config.json', data: {
      security: { externalConnectors: 'on', paidAdvisor: 'on', externalDataSharing: true, bridgeEnvironment: 'production', bridgeLoopbackOnly: false },
      advisor: { mode: 'bounded-auto', proactive: true, externalSharing: true },
      hooks: { protectedPaths: [] },
    } },
  ] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.config.security, ENFORCED_SECURITY);
  assert.equal(result.config.advisor.externalSharing, false);
  assert.equal(result.config.advisor.mode, 'bounded-auto');
  for (const key of Object.keys(ENFORCED_SECURITY)) {
    assert.ok(result.conflicts.some((c) => c.key === `security.${key}` && c.reason === 'policy-cannot-widen'), `missing policy conflict for security.${key}`);
  }
  assert.ok(result.conflicts.some((c) => c.key === 'advisor.externalSharing' && c.reason === 'policy-cannot-widen'));
  assert.deepEqual(result.config.hooks.protectedPaths, ENFORCED_PROTECTED_PATHS);
});

test('effective config: invalid configuration fails closed with structured reasons', () => {
  const invalidEnum = resolveEffectiveConfig({ layers: [
    { name: 'project', data: { git: { workflow: 'rewrite-history' }, verification: { requiredWorkflows: [] }, hooks: { protectedPaths: ['../escape'] }, advisor: { mode: 'always' }, mystery: true } },
  ] });
  assert.equal(invalidEnum.ok, false);
  assert.equal(invalidEnum.status, 'INVALID');
  assert.equal(invalidEnum.config, null);
  const codes = invalidEnum.errors.map((e) => e.code);
  for (const code of ['invalid-enum', 'invalid-shape', 'unknown-config-key']) assert.ok(codes.includes(code), `missing error code ${code}`);

  const wrongType = resolveEffectiveConfig({ layers: [
    { name: 'project', data: { hooks: 'bad', security: { bridgeLoopbackOnly: 'no' } } },
  ] });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.status, 'INVALID');
  assert.ok(wrongType.errors.some((e) => e.code === 'invalid-type'));

  const mainOnlyMismatch = resolveEffectiveConfig({ layers: [
    { name: 'project', data: { git: { workflow: 'main-only', baseBranch: 'release' } } },
  ] });
  assert.equal(mainOnlyMismatch.ok, false);
  assert.ok(mainOnlyMismatch.errors.some((e) => e.code === 'invalid-policy'));
});

test('effective config: malformed project JSON fails closed via loader', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-cfg-bad-'));
  try {
    fs.writeFileSync(path.join(repo, 'deepstack.config.json'), '{ not json', 'utf8');
    const result = await loadEffectiveConfigAsync({ repoRoot: repo });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'INVALID');
    assert.equal(result.config, null);
    assert.ok(result.errors.some((e) => e.code === 'invalid-json'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('workbench snapshot consumes effective config provenance and fails closed on invalid config', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-cfg-wb-'));
  try {
    fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({
      git: { workflow: 'branch-pr', baseBranch: 'main', remote: 'origin' },
      verification: { requiredWorkflows: ['validate'], requiredLocalChecks: [] },
      security: { externalConnectors: 'on' },
    }), 'utf8');
    let snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap.configStatus, 'OK');
    assert.equal(snap.qualityGateStatus, 'configured (validate)');
    assert.equal(snap.effectiveConfig.config.security.externalConnectors, 'off');
    assert.ok(snap.effectiveConfig.conflicts.some((c) => c.key === 'security.externalConnectors'));
    assert.equal(snap.effectiveConfig.provenance['git.workflow'].sources[0].layer, 'project');

    fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ verification: { requiredWorkflows: [] } }), 'utf8');
    snap = await collectWorkbenchRuntimeSnapshotAsync({ repoRoot: repo, deepstackRoot: null });
    assert.equal(snap.configStatus, 'INVALID');
    assert.equal(snap.qualityGateStatus, 'INVALID_CONFIG');
    assert.equal(snap.effectiveConfig.config, null);
    assert.ok(snap.effectiveConfig.errors.some((e) => e.code === 'invalid-shape'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});


test('effective config: explicit writerPolicy null follows the workflow-derived default', () => {
  const res = resolveEffectiveConfig({
    layers: [{ name: 'user', data: { git: { workflow: 'main-only', writerPolicy: null } } }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.config.git.workflow, 'main-only');
  assert.equal(res.config.git.writerPolicy, 'local');
  assert.equal(res.provenance['git.writerPolicy'].sources[0].layer, 'derived');
  const bad = resolveEffectiveConfig({ layers: [{ name: 'user', data: { git: { writerPolicy: 'remote' } } }] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.path === 'git.writerPolicy' && e.code === 'invalid-enum'));
});
