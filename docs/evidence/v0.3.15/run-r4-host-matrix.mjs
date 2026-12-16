#!/usr/bin/env node
/** R4 #17 current-version host parallel admission matrix snapshot (deterministic, no network). */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { adjudicateSkillGates } from '../../../lib/host-gates.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const registryPath = path.join(ROOT, 'evals', 'hosts.json');
const raw = fs.readFileSync(registryPath, 'utf8');
const registry = JSON.parse(raw);
const outPath = path.resolve(process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : path.join(ROOT, 'docs/evidence/v0.3.15/r4-host-matrix.json'));
const hosts = registry.hosts.map((host) => {
  const result = adjudicateSkillGates(registry, host.id);
  const scenario = result.parallelScenario || result.scenario || {};
  return {
    hostId: host.id,
    admission: host.acceptance?.admission ?? null,
    evidenceBoundary: host.evidenceBoundary ?? null,
    confirmedParallel: ['parallel-agents', 'isolated-workspace'].filter((c) => (host.confirmed || []).includes(c)),
    status: result.status,
    decision: result.decision,
    parallelAllowed: result.parallelAllowed,
    reason: result.reason ?? scenario.reason ?? null,
    scenarioReason: scenario.reason ?? null,
    matrix: scenario.matrix ?? [],
  };
});
const payload = {
  schema: 1,
  stage: 'R4',
  issue: '#17',
  generatedAt: new Date().toISOString(),
  registryPath: 'evals/hosts.json',
  registrySha256: createHash('sha256').update(raw).digest('hex'),
  policy: 'Parallel admission requires trusted admission, current-version evidence currency, and per-capability current PASS coverage within one coherent hostVersion; missing evidence declines.',
  parallelCapabilities: registry.parallelCapabilities,
  result: hosts.every((h) => h.parallelAllowed === false && h.decision === 'DECLINE') ? 'ALL_HOSTS_SEQUENTIAL_DECLINE' : 'PARALLEL_ADMITTED_PRESENT',
  hosts,
};
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, out: outPath, result: payload.result, hosts: hosts.length }, null, 2));
