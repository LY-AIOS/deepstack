import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Guards are only real if a plausible drift makes them fail: every case mutates a copy of the tree.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const copyEntries = ['scripts', 'lib', 'evals', 'skills', 'docs', 'templates', 'plugin.json', 'package.json', '.claude-plugin', '.zcode-plugin'];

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
