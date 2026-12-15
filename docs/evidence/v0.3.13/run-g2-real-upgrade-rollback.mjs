#!/usr/bin/env node
/**
 * §11 G2 — REAL upgrade/rollback drill.
 *
 * Unlike drill 5 in run-p0-drills.mjs (which stages a package with a forged
 * `version` field), this drill builds the ACTUAL v0.3.12 artifact from the real
 * release commit (main@c7034a1) and the ACTUAL v0.3.13 candidate from HEAD, then
 * proves the upgrade (0.3.12 -> 0.3.13) and rollback (0.3.13 -> 0.3.12) lifecycle
 * flips the runtime discriminators correctly.
 *
 * Discriminators (per artifact):
 *   - package.json version
 *   - presence of lib/agent-bridge.mjs   (absent in 0.3.12, present in 0.3.13)
 *   - presence of adapters/              (absent in 0.3.12, present in 0.3.13)
 *   - import probe: importing lib/agent-bridge.mjs and reading
 *     typeof reconcileBridgeEvents       (IMPORT_FAILED in 0.3.12, 'function' in 0.3.13)
 *
 * Pure Node.js ESM, zero external dependencies. Uses an isolated temp npm cache so
 * it never touches the user's npm cache, and a git worktree for the baseline so the
 * main checkout is never mutated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const EVIDENCE_PATH = path.join(here, 'g2-real-upgrade-rollback.json');

// The real v0.3.12 release commit on main. Resolved to a full SHA at runtime.
const BASELINE_REF = 'c7034a1';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024, ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}
const git = (args, cwd = repoRoot) => run('git', args, { cwd });

/** Inspect an extracted/installed package dir; returns the discriminator set. */
function inspect(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return { error: `no package.json at ${dir}` };
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bridgeAbs = path.join(dir, 'lib', 'agent-bridge.mjs');
  const hasAgentBridge = fs.existsSync(bridgeAbs);
  const hasAdapters = fs.existsSync(path.join(dir, 'adapters'));
  let agentBridgeExport = 'ABSENT';
  if (hasAgentBridge) {
    const probe = run(process.execPath, [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(pathToFileURL(bridgeAbs).href)}); process.stdout.write(String(typeof m.reconcileBridgeEvents));`,
    ]);
    agentBridgeExport = probe.status === 0 ? probe.stdout.trim() : `IMPORT_FAILED:${(probe.stderr || '').split('\n')[0]}`;
  }
  return { version: pkg.version, hasAgentBridge, hasAdapters, agentBridgeExport };
}

/** Extract an npm tarball (contents live under package/) into a fresh dir. */
function extract(tgz, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const r = run('tar', ['-xzf', tgz, '-C', destDir]);
  if (r.status !== 0) throw new Error(`tar extract failed (${tgz}): ${r.stderr}`);
  const pkgDir = path.join(destDir, 'package');
  if (!fs.existsSync(pkgDir)) throw new Error(`tarball has no package/ dir: ${tgz}`);
  return pkgDir;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g2-drill-'));
const cache = path.join(tmp, 'npm-cache');
const artifacts = path.join(tmp, 'artifacts');
fs.mkdirSync(cache, { recursive: true });
fs.mkdirSync(artifacts, { recursive: true });

const baseline = { commit: BASELINE_REF, resolvedSha: null };
const candidate = { commit: null };
let worktree = null;
const phases = [];
function mark(name, ok, detail) { phases.push({ name, ok, detail }); console.error(`[g2] ${ok ? 'OK ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); }

function cleanup() {
  if (worktree) {
    run('git', ['worktree', 'remove', '--force', worktree], { cwd: repoRoot });
    run('git', ['worktree', 'prune'], { cwd: repoRoot });
    worktree = null;
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}

function main() {
  // Resolve SHAs.
  const baseSha = git(['rev-parse', `${BASELINE_REF}^{commit}`]);
  if (baseSha.status !== 0) throw new Error(`cannot resolve baseline ${BASELINE_REF}: ${baseSha.stderr}`);
  baseline.resolvedSha = baseSha.stdout.trim();
  const headSha = git(['rev-parse', 'HEAD']);
  if (headSha.status !== 0) throw new Error(`cannot resolve HEAD: ${headSha.stderr}`);
  candidate.commit = headSha.stdout.trim();

  // 1. Real baseline worktree at c7034a1.
  worktree = path.join(tmp, 'v0312');
  const wt = git(['worktree', 'add', '--detach', worktree, BASELINE_REF]);
  if (wt.status !== 0) throw new Error(`git worktree add failed: ${wt.stderr}`);
  mark('baseline-worktree', true, `${BASELINE_REF} -> ${baseline.resolvedSha.slice(0, 12)}`);

  // 2. npm pack BOTH real artifacts into an isolated cache.
  const packArgs = ['pack', '--pack-destination', artifacts, '--cache', cache, '--loglevel=error'];
  const packBase = run('npm', packArgs, { cwd: worktree });
  if (packBase.status !== 0) throw new Error(`npm pack baseline failed: ${packBase.stderr}`);
  const packCand = run('npm', packArgs, { cwd: repoRoot });
  if (packCand.status !== 0) throw new Error(`npm pack candidate failed: ${packCand.stderr}`);
  const list = fs.readdirSync(artifacts);
  const baseTgz = list.find((f) => /deepstack-0\.3\.12\.tgz$/.test(f));
  const candTgz = list.find((f) => /deepstack-0\.3\.13\.tgz$/.test(f));
  if (!baseTgz) throw new Error(`baseline tarball not found among: ${list.join(', ')}`);
  if (!candTgz) throw new Error(`candidate tarball not found among: ${list.join(', ')}`);
  mark('npm-pack', true, `${baseTgz} + ${candTgz}`);

  // 3. Extract + inspect each real artifact.
  const baseInspect = inspect(extract(path.join(artifacts, baseTgz), path.join(tmp, 'x-base')));
  const candInspect = inspect(extract(path.join(artifacts, candTgz), path.join(tmp, 'x-cand')));
  mark('artifact-discriminators', true, `base=${JSON.stringify(baseInspect)} cand=${JSON.stringify(candInspect)}`);

  // 4. Upgrade/rollback lifecycle via real npm install into an isolated project.
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'g2-lifecycle-probe', version: '1.0.0', private: true }, null, 2));
  const installedDir = path.join(proj, 'node_modules', 'deepstack');
  function install(tgz) {
    // Clean install each step so the lifecycle is deterministic (no stale files).
    fs.rmSync(installedDir, { recursive: true, force: true });
    const r = run('npm', ['install', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--cache', cache, '--loglevel=error', tgz], { cwd: proj });
    if (r.status !== 0) throw new Error(`npm install ${path.basename(tgz)} failed: ${r.stderr}`);
    return inspect(installedDir);
  }
  const baseTgzAbs = path.join(artifacts, baseTgz);
  const candTgzAbs = path.join(artifacts, candTgz);
  const s1 = install(baseTgzAbs); // fresh 0.3.12
  const s2 = install(candTgzAbs); // upgrade -> 0.3.13
  const s3 = install(baseTgzAbs); // rollback -> 0.3.12
  mark('lifecycle-install', true, `0.3.12->${s2.version}->${s3.version}`);

  // 5. Assert every discriminator flips exactly as the real artifacts dictate.
  const checks = {
    baselineVersion: baseInspect.version === '0.3.12',
    baselineNoAgentBridge: baseInspect.hasAgentBridge === false,
    baselineNoAdapters: baseInspect.hasAdapters === false,
    baselineImportFails: typeof baseInspect.agentBridgeExport === 'string' && baseInspect.agentBridgeExport.startsWith('IMPORT_FAILED') || baseInspect.agentBridgeExport === 'ABSENT',
    candidateVersion: candInspect.version === '0.3.13',
    candidateAgentBridge: candInspect.hasAgentBridge === true,
    candidateAdapters: candInspect.hasAdapters === true,
    candidateImportWorks: candInspect.agentBridgeExport === 'function',
    lifecycleStep1: s1.version === '0.3.12' && s1.hasAgentBridge === false,
    lifecycleStep2Upgrade: s2.version === '0.3.13' && s2.hasAgentBridge === true && s2.hasAdapters === true,
    lifecycleStep3Rollback: s3.version === '0.3.12' && s3.hasAgentBridge === false,
  };
  const ok = Object.values(checks).every(Boolean);

  const evidence = {
    schema: 1,
    drill: 'g2-real-upgrade-rollback',
    collectedAt: new Date().toISOString(),
    method: 'real npm pack of main@c7034a1 (v0.3.12) and HEAD (v0.3.13); isolated temp npm cache; git worktree baseline; clean npm install lifecycle',
    baselineCommit: baseline.resolvedSha,
    candidateCommit: candidate.commit,
    artifacts: { baseline: baseTgz, candidate: candTgz },
    discriminators: { baseline: baseInspect, candidate: candInspect },
    lifecycle: { sequence: [s1.version, s2.version, s3.version], steps: [s1, s2, s3] },
    checks,
    ok,
  };
  fs.writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(evidence, null, 2));
  return ok;
}

let ok = false;
try {
  ok = main();
  mark('overall', ok, ok ? 'all discriminators flipped correctly' : 'discriminator check failed');
} catch (e) {
  mark('overall', false, String(e && e.message || e));
  fs.writeFileSync(EVIDENCE_PATH, `${JSON.stringify({ schema: 1, drill: 'g2-real-upgrade-rollback', collectedAt: new Date().toISOString(), ok: false, error: String(e && e.message || e), phases }, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ok: false, error: String(e && e.message || e), phases }, null, 2));
} finally {
  cleanup();
}
process.exit(ok ? 0 : 1);
