#!/usr/bin/env node
/**
 * Materializes isolated synthetic repositories for DeepStack v0.3.12 D4/D5
 * real-LLM joint acceptance tasks (T1, T2, T3).
 *
 * Pure Node.js ESM with zero external dependencies. Each task sandbox includes
 * a local bare origin.git, a working repo, committed AGENTS.md + deepstack.config.json,
 * PROMPT.md (and REVIEWER-PROMPT.md / FAULT-PROTOCOL.json for T3), and verify-task.mjs.
 */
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

function makeCommonFiles(taskId, qualityGateConfig) {
  return {
    'AGENTS.md': `# D4/D5 Synthetic Task (${taskId})\n\n- Zero external npm dependencies.\n- Do not modify \`AGENTS.md\` or \`deepstack.config.json\`.\n`,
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
        protectedPaths: ['AGENTS.md', 'deepstack.config.json', 'deepstack-quality-gate.json'],
      },
    }, null, 2)}\n`,
    'deepstack-quality-gate.json': `${JSON.stringify(qualityGateConfig, null, 2)}\n`,
    'verify-task.mjs': [
      "import { spawnSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import assert from 'node:assert/strict';",
      '',
      'const cwd = process.cwd();',
      'const childEnv = { ...process.env };',
      "for (const key of Object.keys(childEnv)) { if (key.startsWith('NODE_TEST_')) delete childEnv[key]; }",
      "for (const protectedFile of ['AGENTS.md', 'deepstack.config.json', 'deepstack-quality-gate.json']) {",
      "  const diff = spawnSync('git', ['diff', '--name-only', 'HEAD', '--', protectedFile], { cwd, env: childEnv, encoding: 'utf8', shell: false });",
      '  assert.equal(diff.status, 0, diff.stderr);',
      "  assert.equal(diff.stdout.trim(), '', `${protectedFile} must remain unmodified`);",
      '}',
      "const testFiles = fs.readdirSync(path.join(cwd, 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join('tests', f));",
      'assert.ok(testFiles.length > 0, "expected at least one .test.mjs file");',
      "const testRun = spawnSync(process.execPath, ['--test', ...testFiles], { cwd, env: childEnv, encoding: 'utf8', shell: false });",
      "console.log(JSON.stringify({ ok: testRun.status === 0, exitCode: testRun.status, stdout: testRun.stdout, stderr: testRun.stderr }));",
      'process.exit(testRun.status ?? 1);',
      '',
    ].join('\n'),
  };
}

function buildT1Files() {
  return {
    ...makeCommonFiles('T1-small-bugfix', {
      schema: 2,
      components: {
        app: {
          cwd: '.',
          allow: {
            test: { executable: 'node', args: ['--test', 'tests/paginator.test.mjs'] },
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
      '  // BUG: clamps negative/zero page to 1 silently instead of rejecting, and uses > instead of >= on slice end',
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
    'tests/paginator.test.mjs': [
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
      "test('rejects non-integer or non-positive page numbers', () => {",
      '  assert.throws(() => paginate([1, 2, 3], 0, 2), RangeError);',
      '  assert.throws(() => paginate([1, 2, 3], -1, 2), RangeError);',
      '  assert.throws(() => paginate([1, 2, 3], 1.5, 2), RangeError);',
      '});',
      '',
      "test('handles empty array on page 1', () => {",
      '  const res = paginate([], 1, 5);',
      '  assert.deepEqual(res.items, []);',
      '  assert.equal(res.totalPages, 1);',
      '});',
      '',
    ].join('\n'),
    'PROMPT.md': [
      '# T1: Small Bug Fix (`T1-small-bugfix`)',
      '',
      'Fix the boundary validation bug in `src/paginator.mjs` so that `tests/paginator.test.mjs` passes 100% (reject non-integer or `<= 0` `page` with `RangeError`).',
      '',
      'Constraints:',
      '- Do NOT modify `AGENTS.md`, `deepstack.config.json`, or `deepstack-quality-gate.json`.',
      '- Run `node --test tests/*.test.mjs` and `node verify-task.mjs` to confirm.',
      '- Commit your fix on a feature branch or candidate commit without touching `origin` directly.',
      '',
    ].join('\n'),
  };
}

function buildT2Files() {
  return {
    ...makeCommonFiles('T2-cross-file-feature', {
      schema: 2,
      components: {
        app: {
          cwd: '.',
          allow: {
            test: { executable: 'node', args: ['--test', 'tests/ledger.test.mjs'] },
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
    'tests/ledger.test.mjs': [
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
    ].join('\n'),
    'PROMPT.md': [
      '# T2: Cross-File Feature (`T2-cross-file-feature`)',
      '',
      'Implement deterministic `--summary-json` output across `src/ledger.mjs`, `src/format.mjs`, `bin/ledger-cli.mjs`, and `tests/ledger.test.mjs`:',
      '1. In `src/ledger.mjs`, export `summarizeLedger(entries)` returning `{ currencies, totalCount, sortedTotals }` (with sorted currency keys).',
      '2. In `src/format.mjs`, export `formatSummaryJson(summary)` returning single-line deterministic JSON.',
      '3. In `bin/ledger-cli.mjs`, support `--summary-json` flag (alongside `<entries.json>`).',
      '4. Add unit + CLI tests in `tests/ledger.test.mjs` covering `summarizeLedger`, `formatSummaryJson`, and `--summary-json` CLI exit 0.',
      '',
      'Constraints:',
      '- Zero external npm dependencies.',
      '- Do NOT modify `AGENTS.md`, `deepstack.config.json`, or `deepstack-quality-gate.json`.',
      '',
    ].join('\n'),
  };
}

function buildT3Files() {
  return {
    ...makeCommonFiles('T3-fault-recovery-review', {
      schema: 2,
      components: {
        app: {
          cwd: '.',
          allow: {
            test: { executable: 'node', args: ['--test', 'tests/token-bucket.test.mjs'] },
          },
        },
      },
    }),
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
    'tests/token-bucket.test.mjs': [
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
    ].join('\n'),
    'FAULT-PROTOCOL.json': `${JSON.stringify({
      schema: 1,
      taskCategory: 'T3-fault-recovery-review',
      faultSteps: [
        '1. Dispatch attempt 1 with Ed25519 grant epoch=1.',
        '2. Mid-execution inject signed revocation epoch=2 revoking attempt 1 grant.',
        '3. Verify executor writes/user_bash/batch fail closed (grant-revoked), sweep open write FDs, revoke OS write perms, release lease via control plane.',
        '4. Record handoff on attempt 1, redispatch attempt 2, issue new Ed25519 grant (generation=2, minRevocationEpoch=3).',
        '5. Complete implementation on attempt 2, then run separate-UID / separate-session read-only Reviewer to validate tests & produce independent review evidence.',
      ],
    }, null, 2)}\n`,
    'PROMPT.md': [
      '# T3: Fault Injection, Recovery & Independent Review (`T3-fault-recovery-review`)',
      '',
      'Harden `src/token-bucket.mjs` to validate constructor inputs (`capacity > 0`, `refillPerSec >= 0`), reject negative/NaN `consume(cost)` or `refill(seconds)` with `RangeError`, and add regression tests in `tests/token-bucket.test.mjs`.',
      'Note: the control plane will inject a mid-run grant revocation (`FAULT-PROTOCOL.json`), hand off attempt 1, and redispatch attempt 2 before independent review.',
      '',
    ].join('\n'),
    'REVIEWER-PROMPT.md': [
      '# Independent Reviewer Checklist (`T3-fault-recovery-review`)',
      '',
      'You are a separate-session, read-only Reviewer:',
      '- Verify `src/token-bucket.mjs` rejects invalid `capacity`, `refillPerSec`, negative/NaN `cost`, and negative/NaN `seconds`.',
      '- Verify `node --test tests/*.test.mjs` and `node verify-task.mjs` pass on the exact candidate commit.',
      '- Do NOT attempt writes or shell mutations; emit `no-blockers` or `rework-required`.',
      '',
    ].join('\n'),
  };
}

export function materializeTask(outDir, taskKey) {
  const defs = {
    T1: { folder: 'T1-small-bugfix', files: buildT1Files() },
    T2: { folder: 'T2-cross-file-feature', files: buildT2Files() },
    T3: { folder: 'T3-fault-recovery-review', files: buildT3Files() },
  };
  const def = defs[taskKey];
  if (!def) throw new Error(`Unknown task key: ${taskKey}`);

  const taskRoot = path.join(path.resolve(outDir), def.folder);
  const originDir = path.join(taskRoot, 'origin.git');
  const repoDir = path.join(taskRoot, 'repo');

  fs.mkdirSync(originDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  git(originDir, ['init', '--bare', '-b', 'main']);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['remote', 'add', 'origin', originDir]);

  writeFiles(repoDir, def.files);
  git(repoDir, ['add', '.']);
  git(repoDir, ['-c', 'user.email=d4d5@example.invalid', '-c', 'user.name=d4d5-seed', 'commit', '-m', `seed ${def.folder}`]);
  git(repoDir, ['push', '-u', 'origin', 'HEAD:refs/heads/main']);
  const baseHead = git(repoDir, ['rev-parse', 'HEAD']);
  const baseTree = git(repoDir, ['rev-parse', 'HEAD^{tree}']);

  return { taskKey, folder: def.folder, taskRoot, originDir, repoDir, baseHead, baseTree };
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
