#!/usr/bin/env node
/**
 * Independent control-plane formal acceptance verifier for D4/D5 synthetic tasks.
 *
 * Pure Node.js ESM with zero external dependencies (not a background service).
 * Verifies an exact committed candidateSha in an isolated checkout against:
 * 1. Control-plane held initial baseline SHA/tree and ancestor lineage;
 * 2. SHA-256 integrity of all protected files (preventing committed tampering of
 *    verify-task.mjs, deepstack.config.json, quality-gate, PROMPT.md, target-acceptance);
 * 3. Preservation of baseline required test files;
 * 4. Candidate tests + independent control-plane authority test suite.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../../../lib/git-env.mjs';

const HEX_SHA_RE = /^[0-9a-f]{40}$/;

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

function cleanNodeTestEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST_')) delete env[key];
  }
  delete env.NODE_OPTIONS;
  return env;
}

function runNodeTestDir(repoDir, relDir) {
  const absDir = path.join(repoDir, relDir);
  if (!fs.existsSync(absDir)) {
    return { ok: false, status: 1, stdout: '', stderr: `missing test directory: ${relDir}` };
  }
  const files = fs
    .readdirSync(absDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join(relDir, name));
  if (files.length === 0) {
    return { ok: false, status: 1, stdout: '', stderr: `no .test.mjs files found in ${relDir}` };
  }
  const run = spawnSync(process.execPath, ['--test', ...files], {
    cwd: repoDir,
    env: cleanNodeTestEnv(),
    encoding: 'utf8',
    shell: false,
    timeout: 120_000,
  });
  return {
    ok: run.status === 0,
    status: run.status ?? 1,
    stdout: run.stdout || '',
    stderr: run.stderr || '',
  };
}

export function verifyFormalTaskAcceptance({
  repoDir,
  authorityDir,
  candidateSha,
  candidateTreeSha = null,
} = {}) {
  const reasons = [];
  if (!repoDir || !authorityDir) {
    return { ok: false, status: 'FAIL', mode: 'formal-authority-verification', reasons: ['missing-repo-or-authority-dir'] };
  }
  const absRepo = path.resolve(repoDir);
  const absAuth = path.resolve(authorityDir);
  const baselinePath = path.join(absAuth, 'baseline.json');
  const independentTestsSrc = path.join(absAuth, 'independent-tests');

  if (!fs.existsSync(baselinePath) || !fs.existsSync(independentTestsSrc)) {
    return { ok: false, status: 'FAIL', mode: 'formal-authority-verification', reasons: ['authority-bundle-missing'] };
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (!HEX_SHA_RE.test(String(candidateSha || ''))) {
    return {
      ok: false,
      status: 'FAIL',
      mode: 'formal-authority-verification',
      baselineHeadSha: baseline.baselineHeadSha || null,
      candidateSha: candidateSha || null,
      reasons: ['invalid-candidate-sha'],
    };
  }
  if (candidateTreeSha !== null && candidateTreeSha !== undefined && !HEX_SHA_RE.test(String(candidateTreeSha))) {
    reasons.push('invalid-candidate-tree-sha');
  }

  const commitCheck = spawnGit(['cat-file', '-e', `${candidateSha}^{commit}`], { cwd: absRepo });
  if (commitCheck.status !== 0) {
    return {
      ok: false,
      status: 'FAIL',
      mode: 'formal-authority-verification',
      baselineHeadSha: baseline.baselineHeadSha,
      candidateSha,
      reasons: ['candidate-commit-not-found'],
    };
  }
  const treeRes = spawnGit(['rev-parse', `${candidateSha}^{tree}`], { cwd: absRepo });
  const actualTreeSha = treeRes.status === 0 ? treeRes.stdout.trim() : null;
  if (!actualTreeSha || !HEX_SHA_RE.test(actualTreeSha)) {
    reasons.push('candidate-tree-unresolvable');
  }
  if (candidateTreeSha && actualTreeSha && candidateTreeSha !== actualTreeSha) {
    reasons.push('candidate-tree-sha-mismatch');
  }
  if (candidateSha === baseline.baselineHeadSha || (actualTreeSha && actualTreeSha === baseline.baselineTreeSha)) {
    reasons.push('candidate-equals-baseline');
  }
  const ancestorCheck = spawnGit(['merge-base', '--is-ancestor', baseline.baselineHeadSha, candidateSha], { cwd: absRepo });
  if (ancestorCheck.status !== 0) {
    reasons.push('candidate-not-descendant-of-baseline');
  }

  let candidateTestsPassed = false;
  let independentTestsPassed = false;
  const tempVerifyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-formal-verify-'));
  try {
    const init = spawnGit(['init', '-q'], { cwd: tempVerifyRepo });
    if (init.status !== 0) {
      reasons.push('isolated-checkout-init-failed');
    } else {
      spawnGit(['config', 'core.autocrlf', 'false'], { cwd: tempVerifyRepo });
      const fetch = spawnGit(['fetch', '--quiet', absRepo, candidateSha], { cwd: tempVerifyRepo });
      const checkout = fetch.status === 0
        ? spawnGit(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], { cwd: tempVerifyRepo })
        : { status: 1 };
      if (fetch.status !== 0 || checkout.status !== 0) {
        reasons.push('isolated-checkout-failed');
      } else {
        // Verify SHA-256 of every protected file in the exact committed candidate tree.
        for (const [relPath, expectedMeta] of Object.entries(baseline.protectedFiles || {})) {
          const targetAbs = path.join(tempVerifyRepo, relPath);
          let st;
          try {
            st = fs.lstatSync(targetAbs);
          } catch {
            reasons.push(`protected-path-deleted:${relPath}`);
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            reasons.push(`protected-path-not-regular-file:${relPath}`);
            continue;
          }
          const actualMeta = sha256File(targetAbs);
          if (actualMeta.sha256 !== expectedMeta.sha256 || actualMeta.bytes !== expectedMeta.bytes) {
            reasons.push(`protected-path-modified:${relPath}`);
          }
        }

        // Verify required baseline regression & target-acceptance tests were not deleted/symlinked.
        for (const reqRel of baseline.requiredTestFiles || []) {
          const reqAbs = path.join(tempVerifyRepo, reqRel);
          let st;
          try {
            st = fs.lstatSync(reqAbs);
          } catch {
            reasons.push(`baseline-test-deleted:${reqRel}`);
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            reasons.push(`baseline-test-not-regular-file:${reqRel}`);
          }
        }

        // Run candidate tests in isolated checkout.
        const candRes = runNodeTestDir(tempVerifyRepo, 'tests');
        candidateTestsPassed = candRes.ok;
        if (!candRes.ok) {
          reasons.push('candidate-tests-failed');
        }

        // Run immutable control-plane authority tests at sibling directory depth.
        const authTestDir = path.join(tempVerifyRepo, '__authority_tests__');
        fs.rmSync(authTestDir, { recursive: true, force: true });
        fs.mkdirSync(authTestDir, { recursive: true });
        for (const name of fs.readdirSync(independentTestsSrc).sort()) {
          if (name.endsWith('.test.mjs')) {
            fs.copyFileSync(path.join(independentTestsSrc, name), path.join(authTestDir, name));
          }
        }
        const authRes = runNodeTestDir(tempVerifyRepo, '__authority_tests__');
        independentTestsPassed = authRes.ok;
        if (!authRes.ok) {
          reasons.push('independent-authority-tests-failed');
        }
      }
    }
  } finally {
    fs.rmSync(tempVerifyRepo, { recursive: true, force: true });
  }

  const deduped = [...new Set(reasons)];
  return {
    ok: deduped.length === 0,
    status: deduped.length === 0 ? 'PASS' : 'FAIL',
    mode: 'formal-authority-verification',
    taskKey: baseline.taskKey,
    taskCategory: baseline.taskCategory,
    baselineHeadSha: baseline.baselineHeadSha,
    baselineTreeSha: baseline.baselineTreeSha,
    candidateSha,
    candidateTreeSha: actualTreeSha,
    candidateTestsPassed,
    independentTestsPassed,
    reasons: deduped,
  };
}

function runCli(argv) {
  let repoDir = null;
  let authorityDir = null;
  let candidateSha = null;
  let candidateTreeSha = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') repoDir = argv[++i] || null;
    else if (a === '--authority-dir') authorityDir = argv[++i] || null;
    else if (a === '--candidate-sha') candidateSha = argv[++i] || null;
    else if (a === '--candidate-tree-sha') candidateTreeSha = argv[++i] || null;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!repoDir || !authorityDir || !candidateSha) {
    console.error('Usage: node verify-formal-acceptance.mjs --repo <dir> --authority-dir <dir> --candidate-sha <40-hex> [--candidate-tree-sha <40-hex>]');
    process.exit(2);
  }
  const res = verifyFormalTaskAcceptance({ repoDir, authorityDir, candidateSha, candidateTreeSha });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
