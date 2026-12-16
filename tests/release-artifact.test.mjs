import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSkillReferences, validateImportClosure, validateMiniMaxStagedArtifact, SKILL_DOC_CLOSURE } from '../scripts/release-artifact.mjs';
import { stageMiniMaxPackage } from '../adapters/minimax-code/stage-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('release artifact gate passes on the actual npm pack tarball', () => {
  const res = spawnSync(process.execPath, [path.join(root, 'scripts/release-artifact.mjs')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    shell: false,
  });
  assert.equal(res.status, 0, (res.stderr || '') + (res.stdout || ''));
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  const canonical = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
  assert.equal(payload.version, canonical);
  const names = payload.checks.map((check) => check.name);
  for (const required of [
    'npm-pack',
    'check-plugin',
    'skill-doc-references',
    'piweb-extension-and-skills',
    'minimax-code-staging',
    'cli-entries',
    'artifact-contents',
    'secret-scan',
    'dependency-closure',
  ]) {
    assert.ok(names.includes(required), `missing gate check ${required}`);
  }
  assert.ok(payload.checks.every((check) => check.ok), JSON.stringify(payload.checks.filter((check) => !check.ok)));
  assert.ok(payload.tarball.unpackedFileCount > 0);
  assert.match(payload.tarball.sha256, /^[0-9a-f]{64}$/);
});

test('skill reference validator rejects broken and escaping local references', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-refs-'));
  try {
    fs.mkdirSync(path.join(dir, 'skills', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'OK.md'), '# ok\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: d\n---\n\nSee \x60../../docs/OK.md\x60 and [ok](../../docs/OK.md).\n',
      'utf8',
    );
    assert.equal(validateSkillReferences(dir).ok, true);
    fs.writeFileSync(
      path.join(dir, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: d\n---\n\nSee [missing](../../docs/MISSING.md) and [escape](../../../../etc/passwd).\n',
      'utf8',
    );
    const bad = validateSkillReferences(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.broken.some((item) => item.includes('MISSING.md')));
    assert.ok(bad.broken.some((item) => item.includes('etc/passwd')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import closure rejects unresolved relative and external bare imports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-imports-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'a.mjs'),
      'import { x } from "./missing.mjs";\nimport y from "left-pad";\nexport { z } from "./b.mjs";\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const z = 1;\n', 'utf8');
    const result = validateImportClosure(dir, ['.']);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((item) => item.includes('unresolved import ./missing.mjs')));
    assert.ok(result.issues.some((item) => item.includes('external dependency left-pad')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release artifact gate fails closed on an incomplete tarball', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-broken-tgz-'));
  try {
    const src = path.join(dir, 'src', 'package');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({
      name: '@ly-aios/deepstack',
      version: '0.3.14',
      type: 'module',
      bin: { 'deepstack-verify': './scripts/verify.mjs' },
    }), 'utf8');
    const tgz = path.join(dir, 'broken.tgz');
    const tarRes = spawnSync('tar', ['-czf', tgz, '-C', path.join(dir, 'src'), 'package'], { encoding: 'utf8', shell: false });
    assert.equal(tarRes.status, 0, tarRes.stderr);
    const res = spawnSync(process.execPath, [path.join(root, 'scripts/release-artifact.mjs'), '--tgz', tgz], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      shell: false,
    });
    assert.equal(res.status, 1, (res.stderr || '') + (res.stdout || ''));
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    const failed = payload.checks.filter((check) => !check.ok).map((check) => check.name);
    for (const name of ['check-plugin', 'cli-entries', 'artifact-contents', 'piweb-extension-and-skills']) {
      assert.ok(failed.includes(name), `expected failed check ${name}, got ${failed.join(',')}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minimax staged artifact ships the skill doc closure and passes skill reference validation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-stage-ok-'));
  try {
    const out = path.join(dir, 'stage');
    const staged = stageMiniMaxPackage(out);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(staged.docsCount, SKILL_DOC_CLOSURE.length);
    assert.equal(fs.existsSync(path.join(out, 'evals', 'hosts.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'evals', 'goal-adapters.json')), true);
    assert.deepEqual(
      fs.readdirSync(path.join(out, 'docs')).sort(),
      SKILL_DOC_CLOSURE.map((rel) => path.posix.basename(rel)).sort(),
    );
    assert.equal(validateSkillReferences(out).ok, true);
    const result = await validateMiniMaxStagedArtifact(out, pkg);
    assert.equal(result.ok, true, result.issues.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minimax staged artifact fails when a referenced doc is deleted and cannot borrow it from the parent directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-stage-missing-'));
  try {
    const out = path.join(dir, 'stage');
    stageMiniMaxPackage(out);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const missing = 'docs/HOST-CAPABILITIES.md';
    fs.rmSync(path.join(out, missing));
    // The repository and a temporary parent directory both contain the doc; neither may satisfy the gate.
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.copyFileSync(path.join(root, missing), path.join(dir, missing));
    const refs = validateSkillReferences(out);
    assert.equal(refs.ok, false);
    assert.ok(refs.broken.some((item) => item.includes('HOST-CAPABILITIES.md')));
    const result = await validateMiniMaxStagedArtifact(out, pkg);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((item) => item.includes('HOST-CAPABILITIES.md')));
    assert.ok(result.issues.some((item) => item.includes('staged docs/ mismatch')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
