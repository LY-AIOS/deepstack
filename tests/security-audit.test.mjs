import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectMjsFiles(dirs) {
  const files = [];
  for (const dir of dirs) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) files.push(...collectMjsFiles([path.join(dir, entry.name)]));
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full);
    }
  }
  return files.sort();
}

function stripComments(source) {
  let out = '';
  let i = 0;
  let state = 'code'; // code | single | double | template | line | block
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; out += '\n'; }
      i += 1;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 2; }
      else { if (ch === '\n') out += '\n'; i += 1; }
    } else if (state === 'single' || state === 'double' || state === 'template') {
      const quote = state === 'single' ? '\'' : state === 'double' ? '"' : '`';
      if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
      out += ch;
      if (ch === quote) state = 'code';
      i += 1;
    } else {
      if (ch === '/' && next === '/') { state = 'line'; i += 2; }
      else if (ch === '/' && next === '*') { state = 'block'; i += 2; }
      else {
        out += ch;
        if (ch === '\'') state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'template';
        i += 1;
      }
    }
  }
  return out;
}

const sourceFiles = collectMjsFiles(['scripts', 'lib']);

test('scripts and lib have zero external npm dependencies', () => {
  assert.ok(sourceFiles.length > 0, 'expected .mjs files in scripts/ and lib/');
  const violations = [];
  for (const file of sourceFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    const staticImports = [...code.matchAll(/\b(?:import|export)\b[^;'\"]*?\bfrom\s*['"]([^'"]+)['"]/gs)];
    const sideEffectImports = [...code.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)];
    const dynamicImports = [...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)];
    for (const match of [...staticImports, ...sideEffectImports, ...dynamicImports]) {
      const specifier = match[1];
      if (!specifier.startsWith('node:') && !specifier.startsWith('./') && !specifier.startsWith('../')) {
        violations.push(`${path.relative(root, file)}: forbidden import '${specifier}'`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('scripts and lib contain zero hidden network APIs', () => {
  const forbidden = [
    ['node:http', /\bnode:http\b/],
    ['node:https', /\bnode:https\b/],
    ['node:http2', /\bnode:http2\b/],
    ['node:net', /\bnode:net\b/],
    ['node:tls', /\bnode:tls\b/],
    ['node:dgram', /\bnode:dgram\b/],
    ['node:dns', /\bnode:dns\b/],
    ['fetch()', /\bfetch\s*\(/],
    ['WebSocket', /\bWebSocket\b/],
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ];
  const violations = [];
  for (const file of sourceFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const [label, pattern] of forbidden) {
      if (pattern.test(code)) {
        violations.push(`${path.relative(root, file)}: forbidden network API ${label}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

// Static tripwires, not a sandbox: they catch accidental/naive violations of AGENTS.md invariant 2.
test('scripts and lib contain zero dynamic code execution or shell execution', () => {
  const forbidden = [
    ['eval()', /\beval\s*\(/],
    ['new Function', /\bnew\s+Function\b/],
    ['node:vm', /\bnode:vm\b/],
    ['child_process exec/execSync', /\bimport\s*\{[^}]*\b(?:exec|execSync)\b[^}]*\}\s*from\s*['"]node:child_process['"]/s],
    ['child_process namespace/default import', /\bimport\s+(?:\*\s+as\s+\w+|[A-Za-z_$][\w$]*)\s+from\s+['"]node:child_process['"]/],
    ['spawn/spawnSync invoking shell binary', /\bspawn(?:Sync)?\s*\(\s*['"](?:sh|bash|zsh|cmd|cmd\.exe|powershell|pwsh)['"]/i],
    // Module-loading indirection defeats static import scanning.
    ['createRequire', /\bcreateRequire\b/],
    ['process.getBuiltinModule', /\bgetBuiltinModule\b/],
    ['node:worker_threads', /\bnode:worker_threads\b/],
    ['require(child_process)', /\brequire\s*\(\s*['"]child_process['"]\s*\)/],
  ];
  const violations = [];
  for (const file of sourceFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const [label, pattern] of forbidden) {
      if (pattern.test(code)) {
        violations.push(`${path.relative(root, file)}: forbidden execution pattern ${label}`);
      }
    }
    // Any `shell:` option except the literal false: `shell: !0` and variables are the same hazard.
    for (const match of code.matchAll(/\bshell\s*:\s*([^\s,;})]+)/g)) {
      if (match[1] !== 'false') {
        violations.push(`${path.relative(root, file)}: forbidden execution pattern shell: ${match[1]}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('opt-in hook templates are valid and root hooks/hooks.json is absent', () => {
  assert.equal(fs.existsSync(path.join(root, 'hooks/hooks.json')), false, 'hooks must stay opt-in under templates/hooks/');
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false, 'root node_modules must remain absent');

  const pkgPath = path.join(root, 'package.json');
  assert.ok(fs.existsSync(pkgPath), 'root package.json must exist');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(pkg.type, 'module');
  for (const depField of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(Object.keys(pkg[depField] || {}).length, 0, `${depField} must be empty`);
  }

  const settingsPath = path.join(root, 'templates/hooks/claude-code.settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.ok(Array.isArray(settings?.hooks?.SessionStart) && settings.hooks.SessionStart.length > 0);
  assert.ok(Array.isArray(settings?.hooks?.PreToolUse) && settings.hooks.PreToolUse.length > 0);
  assert.ok(Array.isArray(settings?.hooks?.Stop) && settings.hooks.Stop.length > 0);

  for (const rel of [
    'templates/hooks/claude-stop-gate.sh',
    'templates/hooks/git-pre-commit.sh',
    'templates/hooks/git-pre-push.sh',
  ]) {
    const abs = path.join(root, rel);
    assert.ok(fs.existsSync(abs), `${rel} must exist`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.ok(content.startsWith('#!/usr/bin/env sh'), `${rel} must start with #!/usr/bin/env sh`);
    if (process.platform !== 'win32') {
      const syntax = spawnSync('sh', ['-n', abs], { encoding: 'utf8', shell: false });
      assert.equal(syntax.status, 0, `${rel} failed sh -n: ${syntax.stderr}`);
    }
  }
});

test('M1: every git spawn in scripts/lib passes cleanGitEnv (hostile GIT_* never reaches the VCS)', () => {
  const violations = [];
  for (const file of sourceFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const match of code.matchAll(/\bspawnSync\(\s*['"]git['"]/g)) {
      const callEnd = code.indexOf('});', match.index);
      const call = code.slice(match.index, callEnd > 0 ? callEnd + 3 : match.index + 1200);
      if (!call.includes('cleanGitEnv')) {
        violations.push(`${path.relative(root, file)}: git spawn at offset ${match.index} without cleanGitEnv`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('M1: evidence-boundary status literals stay single-sourced in lib/route-contract.mjs', () => {
  // These statuses decide parallel admission; a re-spelled copy outside the single source is
  // exactly the drift the R03 shared adjudicator removed — so the vocabulary may only be IMPORTED.
  const statuses = ['VERIFIED_CURRENT', 'PARTIAL_CURRENT', 'HISTORICAL_ONLY'];
  const violations = [];
  for (const file of sourceFiles) {
    if (file.endsWith(path.join('lib', 'route-contract.mjs'))) continue;
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const status of statuses) {
      if (new RegExp(`['"\`]${status}['"\`]`).test(code)) {
        violations.push(`${path.relative(root, file)}: re-declares evidence-boundary status literal ${status}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
