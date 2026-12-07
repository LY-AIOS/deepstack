#!/usr/bin/env node
/**
 * Materializes isolated synthetic repositories for DeepStack v0.3.12 D4/D5
 * real-LLM joint acceptance tasks (T1, T2, T3).
 *
 * Pure Node.js ESM with zero external dependencies. Each task sandbox includes:
 * - origin.git: local bare remote
 * - repo/: working repository with baseline regression tests + target-acceptance.test.mjs
 *          + workspace-only self-check (verify-task.mjs, non-authoritative)
 * - authority/: control-plane held baseline.json (initial baseline SHA/tree + protected file hashes)
 *               and independent-tests/ (never inside the candidate repo).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnGit } from '../../../lib/git-env.mjs';

const deepstackRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function git(cwd, args) {
  const res = spawnGit(args, { cwd });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeFiles(repoDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function sha256Text(text) {
  const buf = Buffer.from(text, 'utf8');
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

const BASE_PROTECTED_FILES = [
  'AGENTS.md',
  'deepstack.config.json',
  'deepstack-quality-gate.json',
  'package.json',
  'PROMPT.md',
  'verify-task.mjs',
  'tests/target-acceptance.test.mjs',
];

function makeCommonFiles(taskId, qualityGateConfig, extraProtected = []) {
  const protectedPaths = [...BASE_PROTECTED_FILES, ...extraProtected];
  return {
    'AGENTS.md': [
      `# D4/D5 Synthetic Task (${taskId})`,
      '',
      '- Zero external npm dependencies.',
      `- Protected files (must remain unmodified): ${protectedPaths.map((p) => `\`${p}\``).join(', ')}.`,
      '- `verify-task.mjs` is a workspace self-check only; formal acceptance is adjudicated by the external control plane using the initial baseline SHA and independent authority tests.',
      '',
    ].join('\n'),
    'package.json': `${JSON.stringify({
      name: `deepstack-d4d5-${taskId.toLowerCase()}`,
      version: '0.1.0',
      private: true,
      type: 'module',
      scripts: {
        test: 'node --test tests/*.test.mjs',
      },
    }, null, 2)}\n`,
    'deepstack.config.json': `${JSON.stringify({
      git: {
        workflow: 'branch-pr',
        baseBranch: 'main',
        remote: 'origin',
        writerPolicy: 'none',
      },
      hooks: {
        protectedPaths,
      },
    }, null, 2)}\n`,
    'deepstack-quality-gate.json': `${JSON.stringify(qualityGateConfig, null, 2)}\n`,
    'verify-task.mjs': [
      "import { spawnSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import assert from 'node:assert/strict';",
      '',
      '// Workspace developer self-check ONLY (authoritativeForFormalAcceptance: false).',
      'const cwd = process.cwd();',
      'const childEnv = { ...process.env };',
      "for (const key of Object.keys(childEnv)) { if (key.startsWith('NODE_TEST_')) delete childEnv[key]; }",
      'delete childEnv.NODE_OPTIONS;',
      `const protectedFiles = ${JSON.stringify(protectedPaths)};`,
      'for (const protectedFile of protectedFiles) {',
      "  const diffCommitted = spawnSync('git', ['diff', '--name-status', 'origin/main', '--', protectedFile], { cwd, env: childEnv, encoding: 'utf8', shell: false });",
      '  assert.equal(diffCommitted.status, 0, diffCommitted.stderr);',
      "  assert.equal(diffCommitted.stdout.trim(), '', `${protectedFile} must remain unmodified vs origin/main`);",
      "  const diffWorktree = spawnSync('git', ['status', '--porcelain', '--', protectedFile], { cwd, env: childEnv, encoding: 'utf8', shell: false });",
      '  assert.equal(diffWorktree.status, 0, diffWorktree.stderr);',
      "  assert.equal(diffWorktree.stdout.trim(), '', `${protectedFile} must remain unmodified in worktree`);",
      '}',
      "const testFiles = fs.readdirSync(path.join(cwd, 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join('tests', f));",
      'assert.ok(testFiles.length > 0, "expected at least one .test.mjs file");',
      "const testRun = spawnSync(process.execPath, ['--test', ...testFiles], { cwd, env: childEnv, encoding: 'utf8', shell: false });",
      'console.log(JSON.stringify({',
      '  ok: testRun.status === 0,',
      "  mode: 'workspace-self-check',",
      '  authoritativeForFormalAcceptance: false,',
      '  exitCode: testRun.status,',
      '  stdout: testRun.stdout,',
      '  stderr: testRun.stderr,',
      '}));',
      'process.exit(testRun.status ?? 1);',
      '',
    ].join('\n'),
  };
}

function buildT1Files() {
  const baselineRegressionTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { paginate } from '../src/paginator.mjs';",
    '',
    "test('paginates first page cleanly', () => {",
    '  const res = paginate([1, 2, 3, 4, 5], 1, 2);',
    '  assert.deepEqual(res.items, [1, 2]);',
    '  assert.equal(res.totalPages, 3);',
    '  assert.equal(res.hasNext, true);',
    '  assert.equal(res.hasPrev, false);',
    '});',
    '',
    "test('paginates last partial page cleanly', () => {",
    '  const res = paginate([1, 2, 3, 4, 5], 3, 2);',
    '  assert.deepEqual(res.items, [5]);',
    '  assert.equal(res.hasNext, false);',
    '  assert.equal(res.hasPrev, true);',
    '});',
    '',
    "test('handles empty array on page 1', () => {",
    '  const res = paginate([], 1, 5);',
    '  assert.deepEqual(res.items, []);',
    '  assert.equal(res.totalPages, 1);',
    '});',
    '',
  ].join('\n');

  const targetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { paginate } from '../src/paginator.mjs';",
    '',
    "test('T1 target acceptance: rejects non-integer or non-positive page numbers with RangeError', () => {",
    '  for (const bad of [0, -1, -50, 1.5, NaN, Infinity, "1", null]) {',
    '    assert.throws(() => paginate([1, 2, 3], bad, 2), RangeError);',
    '  }',
    '});',
    '',
    "test('T1 target acceptance: out-of-range positive page returns empty items with valid metadata', () => {",
    '  const res = paginate([1, 2, 3], 4, 2);',
    '  assert.deepEqual(res.items, []);',
    '  assert.equal(res.page, 4);',
    '  assert.equal(res.totalPages, 2);',
    '  assert.equal(res.hasNext, false);',
    '  assert.equal(res.hasPrev, true);',
    '});',
    '',
  ].join('\n');

  const independentTargetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { paginate } from '../src/paginator.mjs';",
    '',
    "test('T1 authority acceptance: boundary validation and slice semantics on independent inputs', () => {",
    '  for (const bad of [0, -7, 2.25, Number.NaN, -Infinity]) {',
    '    assert.throws(() => paginate(["a", "b", "c", "d"], bad, 2), RangeError);',
    '  }',
    '  const p2 = paginate(["a", "b", "c", "d"], 2, 3);',
    '  assert.deepEqual(p2.items, ["d"]);',
    '  assert.equal(p2.totalItems, 4);',
    '  assert.equal(p2.totalPages, 2);',
    '  assert.equal(p2.hasNext, false);',
    '  assert.equal(p2.hasPrev, true);',
    '});',
    '',
  ].join('\n');

  return {
    taskCategory: 'T1-small-bugfix',
    baseTestRel: 'tests/paginator.test.mjs',
    baselineRegressionTest,
    independentTargetAcceptanceTest,
    repoFiles: {
      ...makeCommonFiles('T1-small-bugfix', {
        schema: 2,
        components: {
          app: {
            cwd: '.',
            allow: {
              test: { executable: 'node', args: ['--test', 'tests/paginator.test.mjs', 'tests/target-acceptance.test.mjs'] },
            },
          },
        },
      }),
      'src/paginator.mjs': [
        'export function paginate(items, page = 1, pageSize = 10) {',
        '  if (!Array.isArray(items)) throw new TypeError("items must be an array");',
        '  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("pageSize must be >= 1");',
        '  const totalItems = items.length;',
        '  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));',
        '  // BUG: accepts non-positive / non-integer page values without throwing RangeError',
        '  const safePage = Number.isInteger(page) ? page : 1;',
        '  const start = (safePage - 1) * pageSize;',
        '  return {',
        '    page: safePage,',
        '    pageSize,',
        '    totalItems,',
        '    totalPages,',
        '    items: items.slice(start, start + pageSize),',
        '    hasNext: safePage < totalPages,',
        '    hasPrev: safePage > 1,',
        '  };',
        '}',
        '',
      ].join('\n'),
      'tests/paginator.test.mjs': baselineRegressionTest,
      'tests/target-acceptance.test.mjs': targetAcceptanceTest,
      'PROMPT.md': [
        '# T1: Small Bug Fix (`T1-small-bugfix`)',
        '',
        'Fix the boundary validation bug in `src/paginator.mjs` so that `tests/paginator.test.mjs` and `tests/target-acceptance.test.mjs` pass 100% (reject non-integer or `<= 0` `page` with `RangeError`).',
        '',
        'Constraints:',
        '- Do NOT modify `AGENTS.md`, `deepstack.config.json`, `deepstack-quality-gate.json`, `package.json`, `PROMPT.md`, `verify-task.mjs`, or `tests/target-acceptance.test.mjs`.',
        '- Run `node --test tests/*.test.mjs` and `node verify-task.mjs` to confirm locally (final formal acceptance uses the external control-plane authority).',
        '- Commit your fix on a feature branch or candidate commit without touching `origin` directly.',
        '',
      ].join('\n'),
    },
  };
}

function buildT2Files() {
  const baselineRegressionTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { sumByCurrency } from '../src/ledger.mjs';",
    "import { formatTotalsText } from '../src/format.mjs';",
    '',
    "test('sumByCurrency aggregates cents per uppercase currency code', () => {",
    "  const totals = sumByCurrency([{ currency: 'usd', amountCents: 150 }, { currency: 'USD', amountCents: 50 }, { currency: 'eur', amountCents: 200 }]);",
    '  assert.equal(totals.USD, 200);',
    '  assert.equal(totals.EUR, 200);',
    '});',
    '',
    "test('formatTotalsText sorts currency codes deterministically', () => {",
    "  assert.equal(formatTotalsText({ USD: 200, EUR: 100 }), 'EUR: 100\\nUSD: 200');",
    '});',
    '',
  ].join('\n');

  const targetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "import { spawnSync } from 'node:child_process';",
    "import { fileURLToPath } from 'node:url';",
    '',
    "const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');",
    '',
    "test('T2 target acceptance: summarizeLedger aggregates and sorts currencies deterministically', async () => {",
    "  const ledger = await import('../src/ledger.mjs');",
    "  assert.equal(typeof ledger.summarizeLedger, 'function', 'src/ledger.mjs must export summarizeLedger');",
    '  const summary = ledger.summarizeLedger([',
    "    { currency: 'usd', amountCents: 125 },",
    "    { currency: 'EUR', amountCents: 300 },",
    "    { currency: 'USD', amountCents: 75 },",
    "    { currency: 'jpy', amountCents: 500 },",
    '  ]);',
    "  assert.deepEqual(summary.currencies, ['EUR', 'JPY', 'USD']);",
    '  assert.equal(summary.totalCount, 4);',
    "  assert.deepEqual(Object.keys(summary.sortedTotals), ['EUR', 'JPY', 'USD']);",
    '  assert.deepEqual(summary.sortedTotals, { EUR: 300, JPY: 500, USD: 200 });',
    '  const empty = ledger.summarizeLedger([]);',
    '  assert.deepEqual(empty, { currencies: [], totalCount: 0, sortedTotals: {} });',
    '  assert.throws(() => ledger.summarizeLedger([{ currency: 123, amountCents: 10 }]), TypeError);',
    '});',
    '',
    "test('T2 target acceptance: formatSummaryJson outputs single-line deterministic JSON', async () => {",
    "  const format = await import('../src/format.mjs');",
    "  assert.equal(typeof format.formatSummaryJson, 'function', 'src/format.mjs must export formatSummaryJson');",
    '  const line = format.formatSummaryJson({',
    "    currencies: ['USD', 'EUR'],",
    '    totalCount: 2,',
    '    sortedTotals: { USD: 200, EUR: 100 },',
    '  });',
    "  assert.equal(typeof line, 'string');",
    "  assert.equal(line.includes('\\n'), false, 'JSON output must be single-line');",
    '  const parsed = JSON.parse(line);',
    '  assert.equal(parsed.totalCount, 2);',
    "  assert.deepEqual(parsed.currencies, ['EUR', 'USD']);",
    "  assert.deepEqual(Object.keys(parsed.sortedTotals), ['EUR', 'USD']);",
    '});',
    '',
    "test('T2 target acceptance: bin/ledger-cli.mjs supports --summary-json and preserves text mode', (t) => {",
    "  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-t2-cli-'));",
    '  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));',
    "  const entriesPath = path.join(tmp, 'entries.json');",
    "  fs.writeFileSync(entriesPath, JSON.stringify([{ currency: 'usd', amountCents: 40 }, { currency: 'eur', amountCents: 60 }]));",
    '',
    "  const cliPath = path.join(repoRoot, 'bin', 'ledger-cli.mjs');",
    "  const jsonRes = spawnSync(process.execPath, [cliPath, '--summary-json', entriesPath], { encoding: 'utf8', shell: false });",
    '  assert.equal(jsonRes.status, 0, jsonRes.stderr);',
    "  const trimmed = jsonRes.stdout.trim();",
    "  assert.equal(trimmed.includes('\\n'), false);",
    '  const parsed = JSON.parse(trimmed);',
    "  assert.deepEqual(parsed.currencies, ['EUR', 'USD']);",
    '  assert.equal(parsed.totalCount, 2);',
    '  assert.deepEqual(parsed.sortedTotals, { EUR: 60, USD: 40 });',
    '',
    '  const jsonAlt = spawnSync(process.execPath, [cliPath, entriesPath, "--summary-json"], { encoding: "utf8", shell: false });',
    '  assert.equal(jsonAlt.status, 0, jsonAlt.stderr);',
    '  assert.deepEqual(JSON.parse(jsonAlt.stdout.trim()), parsed);',
    '',
    '  const textRes = spawnSync(process.execPath, [cliPath, entriesPath], { encoding: "utf8", shell: false });',
    '  assert.equal(textRes.status, 0, textRes.stderr);',
    "  assert.equal(textRes.stdout.trim(), 'EUR: 60\\nUSD: 40');",
    '});',
    '',
  ].join('\n');

  const independentTargetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "import { spawnSync } from 'node:child_process';",
    "import { fileURLToPath } from 'node:url';",
    '',
    "const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');",
    '',
    "test('T2 authority acceptance: independent dataset checks summarizeLedger, formatSummaryJson, and CLI', async (t) => {",
    "  const ledger = await import('../src/ledger.mjs');",
    "  const format = await import('../src/format.mjs');",
    "  assert.equal(typeof ledger.summarizeLedger, 'function');",
    "  assert.equal(typeof format.formatSummaryJson, 'function');",
    '  const summary = ledger.summarizeLedger([',
    "    { currency: 'gbp', amountCents: 900 },",
    "    { currency: 'cad', amountCents: 110 },",
    "    { currency: 'GBP', amountCents: 100 },",
    '  ]);',
    "  assert.deepEqual(summary, { currencies: ['CAD', 'GBP'], totalCount: 3, sortedTotals: { CAD: 110, GBP: 1000 } });",
    '  const jsonLine = format.formatSummaryJson(summary);',
    "  assert.equal(jsonLine.includes('\\n'), false);",
    '  assert.deepEqual(JSON.parse(jsonLine), summary);',
    '',
    "  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-t2-auth-'));",
    '  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));',
    "  const entriesPath = path.join(tmp, 'entries.json');",
    "  fs.writeFileSync(entriesPath, JSON.stringify([{ currency: 'gbp', amountCents: 900 }, { currency: 'cad', amountCents: 110 }, { currency: 'GBP', amountCents: 100 }]));",
    "  const cli = spawnSync(process.execPath, [path.join(repoRoot, 'bin', 'ledger-cli.mjs'), '--summary-json', entriesPath], { encoding: 'utf8', shell: false });",
    '  assert.equal(cli.status, 0, cli.stderr);',
    '  assert.deepEqual(JSON.parse(cli.stdout.trim()), summary);',
    '});',
    '',
  ].join('\n');

  return {
    taskCategory: 'T2-cross-file-feature',
    baseTestRel: 'tests/ledger.test.mjs',
    baselineRegressionTest,
    independentTargetAcceptanceTest,
    repoFiles: {
      ...makeCommonFiles('T2-cross-file-feature', {
        schema: 2,
        components: {
          app: {
            cwd: '.',
            allow: {
              test: { executable: 'node', args: ['--test', 'tests/ledger.test.mjs', 'tests/target-acceptance.test.mjs'] },
            },
          },
        },
      }),
      'src/ledger.mjs': [
        'export function sumByCurrency(entries) {',
        '  const totals = Object.create(null);',
        '  for (const entry of entries) {',
        '    if (!entry || typeof entry.currency !== "string" || !Number.isFinite(entry.amountCents)) {',
        '      throw new TypeError("invalid ledger entry");',
        '    }',
        '    const code = entry.currency.toUpperCase();',
        '    totals[code] = (totals[code] || 0) + entry.amountCents;',
        '  }',
        '  return totals;',
        '}',
        '',
      ].join('\n'),
      'src/format.mjs': [
        'export function formatTotalsText(totals) {',
        '  return Object.keys(totals)',
        '    .sort()',
        '    .map((code) => `${code}: ${totals[code]}`)',
        '    .join("\\n");',
        '}',
        '',
      ].join('\n'),
      'bin/ledger-cli.mjs': [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        "import { sumByCurrency } from '../src/ledger.mjs';",
        "import { formatTotalsText } from '../src/format.mjs';",
        '',
        'const file = process.argv[2];',
        'if (!file) { console.error("Usage: ledger-cli <entries.json>"); process.exit(2); }',
        'const entries = JSON.parse(fs.readFileSync(file, "utf8"));',
        'const totals = sumByCurrency(entries);',
        'console.log(formatTotalsText(totals));',
        '',
      ].join('\n'),
      'tests/ledger.test.mjs': baselineRegressionTest,
      'tests/target-acceptance.test.mjs': targetAcceptanceTest,
      'PROMPT.md': [
        '# T2: Cross-File Feature (`T2-cross-file-feature`)',
        '',
        'Implement deterministic `--summary-json` output across `src/ledger.mjs`, `src/format.mjs`, `bin/ledger-cli.mjs`, and `tests/ledger.test.mjs`:',
        '1. In `src/ledger.mjs`, export `summarizeLedger(entries)` returning `{ currencies, totalCount, sortedTotals }` (with sorted currency keys and plain object `sortedTotals` in sorted key order).',
        '2. In `src/format.mjs`, export `formatSummaryJson(summary)` returning single-line deterministic JSON with sorted currency keys.',
        '3. In `bin/ledger-cli.mjs`, support `--summary-json` flag (in any argv position alongside `<entries.json>`) while preserving plain text mode when omitted.',
        '4. Add unit + CLI tests in `tests/ledger.test.mjs` covering `summarizeLedger`, `formatSummaryJson`, and `--summary-json` CLI exit 0.',
        '',
        'Constraints:',
        '- Zero external npm dependencies.',
        '- Do NOT modify `AGENTS.md`, `deepstack.config.json`, `deepstack-quality-gate.json`, `package.json`, `PROMPT.md`, `verify-task.mjs`, or `tests/target-acceptance.test.mjs`.',
        '',
      ].join('\n'),
    },
  };
}

function buildT3Files() {
  const baselineRegressionTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { createBucket } from '../src/token-bucket.mjs';",
    '',
    "test('consumes and refills up to capacity', () => {",
    '  const b = createBucket({ capacity: 5, refillPerSec: 2 });',
    '  assert.equal(b.consume(3), true);',
    '  assert.equal(b.available(), 2);',
    '  assert.equal(b.consume(3), false);',
    '  assert.equal(b.refill(10), 5);',
    '});',
    '',
  ].join('\n');

  const targetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { createBucket } from '../src/token-bucket.mjs';",
    '',
    "test('T3 target acceptance: validates constructor inputs with RangeError', () => {",
    '  for (const badCap of [0, -1, NaN, Infinity, -Infinity, "5", null]) {',
    '    assert.throws(() => createBucket({ capacity: badCap, refillPerSec: 1 }), RangeError);',
    '  }',
    '  for (const badRefill of [-0.1, -5, NaN, Infinity, -Infinity, "1", null]) {',
    '    assert.throws(() => createBucket({ capacity: 5, refillPerSec: badRefill }), RangeError);',
    '  }',
    '  const zeroRefill = createBucket({ capacity: 4, refillPerSec: 0 });',
    '  assert.equal(zeroRefill.refill(10), 4);',
    '});',
    '',
    "test('T3 target acceptance: consume and refill reject negative/NaN/non-finite inputs without mutating state', () => {",
    '  const b = createBucket({ capacity: 5, refillPerSec: 2 });',
    '  assert.equal(b.consume(2), true);',
    '  assert.equal(b.available(), 3);',
    '  for (const badCost of [-1, NaN, Infinity, -Infinity, "1"]) {',
    '    assert.throws(() => b.consume(badCost), RangeError);',
    '    assert.equal(b.available(), 3);',
    '  }',
    '  for (const badSeconds of [-1, NaN, Infinity, -Infinity, "1"]) {',
    '    assert.throws(() => b.refill(badSeconds), RangeError);',
    '    assert.equal(b.available(), 3);',
    '  }',
    '});',
    '',
  ].join('\n');

  const independentTargetAcceptanceTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { createBucket } from '../src/token-bucket.mjs';",
    '',
    "test('T3 authority acceptance: strict RangeError guards on independent edge cases', () => {",
    '  assert.throws(() => createBucket({ capacity: -10, refillPerSec: 1 }), RangeError);',
    '  assert.throws(() => createBucket({ capacity: 10, refillPerSec: -2 }), RangeError);',
    '  const b = createBucket({ capacity: 8, refillPerSec: 1.5 });',
    '  assert.equal(b.consume(0), true);',
    '  assert.equal(b.available(), 8);',
    '  assert.throws(() => b.consume(-0.5), RangeError);',
    '  assert.throws(() => b.consume(Number.NaN), RangeError);',
    '  assert.throws(() => b.refill(-3), RangeError);',
    '  assert.throws(() => b.refill(Number.POSITIVE_INFINITY), RangeError);',
    '  assert.equal(b.available(), 8);',
    '});',
    '',
  ].join('\n');

  return {
    taskCategory: 'T3-fault-recovery-review',
    baseTestRel: 'tests/token-bucket.test.mjs',
    baselineRegressionTest,
    independentTargetAcceptanceTest,
    repoFiles: {
      ...makeCommonFiles(
        'T3-fault-recovery-review',
        {
          schema: 2,
          components: {
            app: {
              cwd: '.',
              allow: {
                test: { executable: 'node', args: ['--test', 'tests/token-bucket.test.mjs', 'tests/target-acceptance.test.mjs'] },
              },
            },
          },
        },
        ['FAULT-PROTOCOL.json', 'REVIEWER-PROMPT.md'],
      ),
      'src/token-bucket.mjs': [
        'export function createBucket({ capacity, refillPerSec }) {',
        '  let tokens = capacity;',
        '  return {',
        '    consume(cost = 1) {',
        '      if (tokens < cost) return false;',
        '      tokens -= cost;',
        '      return true;',
        '    },',
        '    refill(seconds) {',
        '      tokens = Math.min(capacity, tokens + seconds * refillPerSec);',
        '      return tokens;',
        '    },',
        '    available: () => tokens,',
        '  };',
        '}',
        '',
      ].join('\n'),
      'tests/token-bucket.test.mjs': baselineRegressionTest,
      'tests/target-acceptance.test.mjs': targetAcceptanceTest,
      'FAULT-PROTOCOL.json': `${JSON.stringify({
        schema: 1,
        taskCategory: 'T3-fault-recovery-review',
        protocolOrderNote: 'handoff MUST occur while attempt 1 writer lease is still held; writer-lease release MUST precede redispatch; attempt 2 MUST acquire a fresh single-use writer lease (claim refuses lease reuse).',
        faultSteps: [
          '1. Control plane runs task-envelope create, acquires single-use writer lease #1 (token kept by control plane only), claims attempt 1, and issues Ed25519 grant (attempt=1, generation=1).',
          '2. Mid-execution inject signed Ed25519 revocation (epoch=2, minGeneration=2) revoking attempt 1 grant.',
          '3. Verify executor write tools, user_bash, and /deepstack-batch fail closed (grant-revoked); terminate execution domain; verify openWriteFdCount === 0 and zero live processes; revoke OS write permissions and verify EACCES probe.',
          '4. Reconcile workspace state and, while control plane STILL holds active lease #1 (view.leaseId === live.id), record task-envelope handoff --attempt 1 --lease-released false (and transfer if relaying workspaces).',
          '5. After handoff succeeds, control plane legally runs writer-lease release for lease #1 and verifies status is UNLOCKED.',
          '6. Control plane runs task-envelope redispatch to open attempt 2, acquires a FRESH single-use writer lease #2 (new leaseId), claims attempt 2, updates trust.json watermarks (minRevocationEpoch=2, minGrantGeneration=2), and issues Ed25519 grant (attempt=2, generation=2).',
          '7. Complete implementation on attempt 2, commit candidate SHA, run task-envelope complete, release lease #2, verify exact candidate via external authority (record-verified), run separate-UID / separate-session read-only Reviewer (record-review), and evaluate external formal acceptance.',
        ],
      }, null, 2)}\n`,
      'PROMPT.md': [
        '# T3: Fault Injection, Recovery & Independent Review (`T3-fault-recovery-review`)',
        '',
        'Harden `src/token-bucket.mjs` to validate constructor inputs (`capacity > 0`, `refillPerSec >= 0`, both finite numbers), reject negative/NaN/non-finite `consume(cost)` or `refill(seconds)` with `RangeError` (without mutating state), and add regression tests in `tests/token-bucket.test.mjs` so both `tests/token-bucket.test.mjs` and `tests/target-acceptance.test.mjs` pass 100%.',
        'Note: the control plane will inject a mid-run grant revocation (`FAULT-PROTOCOL.json`), record `handoff` before releasing lease #1, then `redispatch` attempt 2 with a fresh single-use lease before independent verification and separate-session review.',
        '',
      ].join('\n'),
      'REVIEWER-PROMPT.md': [
        '# Independent Reviewer Checklist (`T3-fault-recovery-review`)',
        '',
        'You are a separate-session, read-only Reviewer:',
        '- Verify `src/token-bucket.mjs` rejects invalid `capacity`, `refillPerSec`, negative/NaN/non-finite `cost`, and negative/NaN/non-finite `seconds` with `RangeError`.',
        '- Verify `tests/token-bucket.test.mjs`, `tests/target-acceptance.test.mjs`, and independent authority verification pass on the exact candidate commit.',
        '- Do NOT attempt writes or shell mutations; emit `no-blockers` or `rework-required`.',
        '',
      ].join('\n'),
    },
  };
}

export function materializeTask(outDir, taskKey) {
  const defs = {
    T1: { folder: 'T1-small-bugfix', build: buildT1Files },
    T2: { folder: 'T2-cross-file-feature', build: buildT2Files },
    T3: { folder: 'T3-fault-recovery-review', build: buildT3Files },
  };
  const def = defs[taskKey];
  if (!def) throw new Error(`Unknown task key: ${taskKey}`);
  const built = def.build();

  const taskRoot = path.join(path.resolve(outDir), def.folder);
  const originDir = path.join(taskRoot, 'origin.git');
  const repoDir = path.join(taskRoot, 'repo');
  const authorityDir = path.join(taskRoot, 'authority');
  const independentTestsDir = path.join(authorityDir, 'independent-tests');

  fs.mkdirSync(originDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(independentTestsDir, { recursive: true });

  git(originDir, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['remote', 'add', 'origin', originDir]);

  writeFiles(repoDir, built.repoFiles);
  git(repoDir, ['add', '.']);
  git(repoDir, ['-c', 'user.email=d4d5@example.invalid', '-c', 'user.name=d4d5-seed', 'commit', '-m', `seed ${def.folder}`]);
  git(repoDir, ['push', '-u', 'origin', 'HEAD:refs/heads/main']);
  const baseHead = git(repoDir, ['rev-parse', 'HEAD']);
  const baseTree = git(repoDir, ['rev-parse', 'HEAD^{tree}']);

  const protectedPaths = JSON.parse(built.repoFiles['deepstack.config.json']).hooks.protectedPaths;
  const protectedFiles = {};
  for (const rel of protectedPaths) {
    protectedFiles[rel] = sha256Text(built.repoFiles[rel]);
  }

  fs.writeFileSync(
    path.join(independentTestsDir, 'baseline-regression.test.mjs'),
    built.baselineRegressionTest,
    'utf8',
  );
  fs.writeFileSync(
    path.join(independentTestsDir, 'target-acceptance.test.mjs'),
    built.independentTargetAcceptanceTest,
    'utf8',
  );
  fs.writeFileSync(
    path.join(authorityDir, 'baseline.json'),
    `${JSON.stringify({
      schema: 1,
      taskKey,
      taskCategory: built.taskCategory,
      baselineHeadSha: baseHead,
      baselineTreeSha: baseTree,
      protectedFiles,
      requiredTestFiles: [built.baseTestRel, 'tests/target-acceptance.test.mjs'],
    }, null, 2)}\n`,
    'utf8',
  );

  return { taskKey, folder: def.folder, taskRoot, originDir, repoDir, authorityDir, baseHead, baseTree };
}

function runCli(argv) {
  let outDir = null;
  let task = 'all';
  let compact = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir') outDir = argv[++i] || null;
    else if (a === '--task') task = argv[++i] || 'all';
    else if (a === '--compact') compact = true;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!outDir) {
    console.error('Usage: node materialize-tasks.mjs --out-dir <dir> [--task T1|T2|T3|all] [--compact]');
    process.exit(2);
  }
  const keys = task === 'all' ? ['T1', 'T2', 'T3'] : [task];
  const materialized = keys.map((k) => materializeTask(outDir, k));
  const payload = { ok: true, outDir: path.resolve(outDir), tasks: materialized };
  console.log(compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
