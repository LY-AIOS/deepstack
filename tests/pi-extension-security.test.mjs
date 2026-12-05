import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extRoot = path.join(root, 'extensions', 'deepstack-pi');

function collectExtFiles(dir = extRoot) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectExtFiles(full));
    else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function stripComments(source) {
  let out = '';
  let i = 0;
  let state = 'code';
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

const extFiles = collectExtFiles();
const runtimeFiles = extFiles.filter((file) => !file.endsWith(`${path.sep}install.mjs`));

test('extension package manifest keeps zero dependencies and Pi-Web compatible .js entry', () => {
  const pkgPath = path.join(extRoot, 'package.json');
  assert.ok(fs.existsSync(pkgPath), 'extensions/deepstack-pi/package.json must exist');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  assert.equal(pkg.type, 'module');
  assert.equal(pkg.version, rootPkg.version);
  assert.deepEqual(pkg.pi?.extensions, ['./index.js']);
  for (const depField of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    assert.equal(Object.keys(pkg[depField] || {}).length, 0, `${depField} must remain empty`);
  }
  // Never ship a bare top-level .mjs runtime entrypoint that Pi-Web directory discovery would skip.
  const topEntries = fs.readdirSync(extRoot);
  assert.equal(topEntries.includes('index.mjs'), false);
  assert.equal(topEntries.includes('index.js'), true);
});

test('extension scripts have zero external npm imports and zero hidden network/dynamic exec/shell', () => {
  assert.ok(extFiles.length >= 4, 'expected index.js, install.mjs, and lib/*.js');
  const forbiddenNetwork = [
    ['node:http', /\bnode:http\b/],
    ['node:https', /\bnode:https\b/],
    ['node:http2', /\bnode:http2\b/],
    ['node:net', /\bnode:net\b/],
    ['node:tls', /\bnode:tls\b/],
    ['node:dgram', /\bnode:dgram\b/],
    ['node:dns', /\bnode:dns\b/],
    ['fetch()', /\bfetch\s*\(/],
    ['WebSocket', /\bWebSocket\b/],
  ];
  const forbiddenExec = [
    ['eval()', /\beval\s*\(/],
    ['new Function', /\bnew\s+Function\b/],
    ['node:vm', /\bnode:vm\b/],
    ['createRequire', /\bcreateRequire\b/],
    ['process.getBuiltinModule', /\bgetBuiltinModule\b/],
    ['node:worker_threads', /\bnode:worker_threads\b/],
    ['child_process exec/execSync', /\b(?:exec|execSync|execFileSync)\s*\(/],
  ];

  const violations = [];
  for (const file of extFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    const staticImports = [...code.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/gs)];
    const dynamicImports = [...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)];
    for (const match of [...staticImports, ...dynamicImports]) {
      const specifier = match[1];
      if (!specifier.startsWith('node:') && !specifier.startsWith('./') && !specifier.startsWith('../')) {
        violations.push(`${path.relative(root, file)}: forbidden external import '${specifier}'`);
      }
    }
    for (const [label, pattern] of [...forbiddenNetwork, ...forbiddenExec]) {
      if (pattern.test(code)) {
        violations.push(`${path.relative(root, file)}: forbidden pattern ${label}`);
      }
    }
    for (const match of code.matchAll(/\bshell\s*:\s*([^\s,;})]+)/g)) {
      if (match[1] !== 'false') {
        violations.push(`${path.relative(root, file)}: forbidden shell option '${match[1]}'`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('extension host runtime contains zero sync blocking primitives (spawnSync / Atomics.wait / fs.*Sync)', () => {
  assert.ok(runtimeFiles.length >= 3);
  const violations = [];
  for (const file of runtimeFiles) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const [label, pattern] of [
      ['spawnSync', /\bspawnSync\b/],
      ['Atomics.wait', /\bAtomics\.wait\b/],
      ['fs.*Sync', /\b(?:readFileSync|writeFileSync|lstatSync|statSync|realpathSync|readlinkSync|existsSync|readdirSync|mkdirSync|rmSync)\b/],
      ['direct global DEEPSTACK_WRITER_TOKEN read', /process\.env\.DEEPSTACK_WRITER_TOKEN/],
    ]) {
      if (pattern.test(code)) {
        violations.push(`${path.relative(root, file)}: forbidden blocking/secret pattern ${label}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
