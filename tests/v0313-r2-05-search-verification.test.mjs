/**
 * R2-05 search verification (instructions §6): the eight mandated checks —
 * non-recursive search, stdin, output format, hidden files, symlinks, find roots,
 * exit codes, tool availability. Real-execution comparisons skip honestly when
 * rg/fd are not on PATH. The conservative narrowing these checks forced:
 * - grep without -r DECLINEs (rg recurses into directory args; grep errors there)
 * - grep without path args DECLINEs (plain grep reads stdin; rg searches the CWD)
 * - grep -h maps to rg --no-filename (rg -h is --help, verified ripgrep 15.2.0)
 * - rg gets -H unless -h/--no-filename: grep -r always prints filenames while rg
 *   suppresses them for a single explicit file (verified both tools: BSD grep,
 *   ripgrep 15.2.0). Directory-search output forms already agreed (./f:l:txt).
 * - find rewrite requires a literal -name plus -type f (glob-less fd misreads the
 *   root as a pattern and absolute roots error out; directory entries diverge on
 *   a trailing slash; fd single-positional + --glob verified duplication-free)
 * Note: BSD find (macOS) rejects `--` argument terminators, so reference find
 * invocations omit them; GNU find/grep behavior was not verifiable on this host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { rewriteSearchCommand } from '../lib/search-rewrite.mjs';

const haveRg = (() => {
  const r = spawnSync('rg', ['--version'], { encoding: 'utf8', timeout: 5000 });
  return !r.error && r.status === 0;
})();
const haveFd = (() => {
  const r = spawnSync('fd', ['--version'], { encoding: 'utf8', timeout: 5000 });
  return !r.error && r.status === 0;
})();
const skipNoRg = haveRg ? false : 'rg not on PATH';
const skipNoFd = haveFd ? false : 'fd not on PATH';
const skipBoth = haveRg && haveFd ? false : 'rg or fd not on PATH';

// Windows runners may lack symlink privilege; probe once (repo pattern: hook-runner/pi-extension skip).
const symlinksSupported = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-sym-'));
  try {
    fs.writeFileSync(path.join(dir, 'target.txt'), 'x');
    fs.symlinkSync('target.txt', path.join(dir, 'link.txt'));
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return false;
    throw error;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* tmp is disposable */ }
  }
})();

function run(bin, args, cwd) {
  const r = spawnSync(bin, args, { encoding: 'utf8', cwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
  return { status: r.status, out: (r.stdout || '').trimEnd() };
}

// Executes the exact command string the library produced. No shell involved:
// the rewriter rejects shell metacharacters in input and only emits simple tokens.
function runLibCommand(command, cwd) {
  const [bin, ...args] = command.split(/\s+/);
  return run(bin, args, cwd);
}

const sortLines = (s) => s.split('\n').filter(Boolean).sort().join('\n');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r205-'));
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'alpha\nbeta\n');
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'gamma\n');
  fs.writeFileSync(path.join(root, '.hidden.txt'), 'alphahidden\n');
  fs.mkdirSync(path.join(root, 'realdir'));
  fs.writeFileSync(path.join(root, 'realdir', 'inner.txt'), 'inner\n');
  if (symlinksSupported) {
    fs.symlinkSync('a.txt', path.join(root, 'link.txt'));
    fs.symlinkSync(path.join(root, 'realdir'), path.join(root, 'symdir'));
  }
  return root;
}

function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* tmp is disposable */ }
}

test('R2-05 item1: non-recursive grep declines; recursive with paths rewrites', () => {
  const nonRec = rewriteSearchCommand('grep -n foo src/', { enabled: true, hasRg: true });
  assert.equal(nonRec.rewritten, false);
  assert.equal(nonRec.reason, 'non-recursive-grep-skipped');
  const rec = rewriteSearchCommand('grep -rn foo src/', { enabled: true, hasRg: true });
  assert.equal(rec.rewritten, true);
  assert.equal(rec.tool, 'rg');
});

test('R2-05 item2: grep without path args declines (stdin vs CWD-tree drift)', () => {
  // Verified on macOS BSD grep: plain `grep foo` reads stdin while `grep -r foo`
  // searches the CWD tree; rg with no path always searches the CWD tree. GNU grep
  // was not verifiable in this environment, so every no-path form DECLINEs.
  for (const cmd of ['grep foo', 'grep -r foo', 'grep -rn foo', 'grep -rnF foo']) {
    const r = rewriteSearchCommand(cmd, { enabled: true, hasRg: true });
    assert.equal(r.rewritten, false, cmd);
    assert.equal(r.reason, 'stdin-or-no-path', cmd);
  }
});

test('R2-05 item3: output format — -h maps to --no-filename; library commands match grep exactly', { skip: skipNoRg }, () => {
  const mapped = rewriteSearchCommand('grep -rhn alpha src/', { enabled: true, hasRg: true });
  assert.equal(mapped.rewritten, true);
  assert.match(mapped.command, /--no-filename/);
  assert.doesNotMatch(mapped.command, /(^|\s)-h(\s|$)/);
  assert.doesNotMatch(mapped.command, /(^|\s)-H(\s|$)/); // -h suppresses; no forced filenames
  const root = makeFixture();
  try {
    // Single explicit file: grep -r prints "file:line:content"; the rewritten rg
    // command must produce byte-identical output (needs -H; verified rg would
    // otherwise print just "line:content" for one explicit file).
    const g1 = run('grep', ['-rn', 'alpha', 'a.txt'], root);
    const lib1 = rewriteSearchCommand('grep -rn alpha a.txt', { enabled: true, hasRg: true });
    const r1 = runLibCommand(lib1.command, root);
    assert.equal(g1.status, 0);
    assert.equal(r1.status, 0);
    assert.equal(g1.out, r1.out);
    assert.match(g1.out, /^a\.txt:1:alpha$/m);
    // Directory: both print ./file:line:content.
    const g2 = run('grep', ['-rn', 'alpha', '.'], root);
    const lib2 = rewriteSearchCommand('grep -rn alpha .', { enabled: true, hasRg: true });
    const r2 = runLibCommand(lib2.command, root);
    assert.equal(sortLines(g2.out), sortLines(r2.out));
    assert.match(r2.out, /a\.txt:1:alpha/);
  } finally { cleanup(root); }
});

test('R2-05 item4: hidden files — grep -r and rg --hidden agree; without --hidden rg would miss them', { skip: skipNoRg }, () => {
  const root = makeFixture();
  try {
    const g = run('grep', ['-rn', 'alphahidden', '.'], root);
    const lib = rewriteSearchCommand('grep -rn alphahidden .', { enabled: true, hasRg: true });
    const r = runLibCommand(lib.command, root);
    assert.equal(sortLines(g.out), sortLines(r.out));
    assert.match(r.out, /\.hidden\.txt:1:alphahidden/);
    const noHidden = run('rg', ['--no-config', '--no-heading', '--color=never', '--no-ignore', '--', 'alphahidden', '.'], root);
    assert.equal(noHidden.out, '');
  } finally { cleanup(root); }
});

test('R2-05 item5: symlinks — no symlinked-dir descent; -type f excludes symlink entries in both', { skip: skipBoth || (symlinksSupported ? false : 'symlink creation not permitted on this runner') }, () => {
  const root = makeFixture();
  try {
    const g = run('grep', ['-rl', 'inner', '.'], root);
    const r = run('rg', ['--no-config', '--hidden', '--no-ignore', '--files-with-matches', '--', 'inner', '.'], root);
    assert.equal(sortLines(g.out), sortLines(r.out));
    assert.doesNotMatch(g.out, /symdir/);
    assert.doesNotMatch(r.out, /symdir/);
    // Symlink-to-file is listed by both as itself, excluded by -type f in both.
    const fAll = run('find', ['.', '-name', 'link.txt'], root);
    const dAll = run('fd', ['--color=never', '--hidden', '--no-ignore', '--glob', 'link.txt', '.'], root);
    assert.equal(sortLines(fAll.out), sortLines(dAll.out));
    assert.match(fAll.out, /link\.txt/);
    const fType = run('find', ['.', '-type', 'f', '-name', 'link.txt'], root);
    const dType = run('fd', ['--color=never', '--hidden', '--no-ignore', '--type', 'f', '--glob', 'link.txt', '.'], root);
    assert.equal(fType.out, '');
    assert.equal(dType.out, '');
  } finally { cleanup(root); }
});

test('R2-05 item6: find roots — relative/absolute/maxdepth rewritten forms match find exactly', { skip: skipNoFd }, () => {
  const root = makeFixture();
  try {
    const rel = rewriteSearchCommand('find . -type f -name inner.txt', { enabled: true, hasFd: true });
    assert.equal(rel.rewritten, true);
    const fRel = run('find', ['.', '-type', 'f', '-name', 'inner.txt'], root);
    const dRel = runLibCommand(rel.command, root);
    assert.equal(sortLines(fRel.out), sortLines(dRel.out));
    assert.match(fRel.out, /inner\.txt/);
    const abs = rewriteSearchCommand(`find ${root} -type f -name inner.txt`, { enabled: true, hasFd: true });
    assert.equal(abs.rewritten, true);
    const fAbs = run('find', [root, '-type', 'f', '-name', 'inner.txt']);
    const dAbs = runLibCommand(abs.command);
    assert.equal(sortLines(fAbs.out), sortLines(dAbs.out));
    assert.match(fAbs.out, /inner\.txt/);
    const md = rewriteSearchCommand('find . -type f -name b.txt -maxdepth 2', { enabled: true, hasFd: true });
    assert.equal(md.rewritten, true);
    const fMd = run('find', ['.', '-type', 'f', '-name', 'b.txt', '-maxdepth', '2'], root);
    const dMd = runLibCommand(md.command, root);
    assert.equal(sortLines(fMd.out), sortLines(dMd.out));
    assert.match(fMd.out, /b\.txt/);
    // Divergent forms must DECLINE (glob-less root misread, non-files-only dirs).
    assert.equal(rewriteSearchCommand('find . -name inner.txt', { enabled: true, hasFd: true }).rewritten, false);
    assert.equal(rewriteSearchCommand('find . -type f', { enabled: true, hasFd: true }).rewritten, false);
  } finally { cleanup(root); }
});

test('R2-05 item7: exit codes — no-match rg==grep==1, fd==find==0', { skip: skipBoth }, () => {
  const root = makeFixture();
  try {
    assert.equal(run('grep', ['-rn', 'zzz-no-such-needle', '.'], root).status, 1);
    assert.equal(run('rg', ['--no-config', '--hidden', '--no-ignore', '--', 'zzz-no-such-needle', '.'], root).status, 1);
    assert.equal(run('find', ['.', '-type', 'f', '-name', 'zzz-no-such.txt'], root).status, 0);
    assert.equal(run('fd', ['--color=never', '--hidden', '--no-ignore', '--type', 'f', '--glob', 'zzz-no-such.txt', '.'], root).status, 0);
  } finally { cleanup(root); }
});

test('R2-05 item8: tool availability declines are fail-closed; default stays off', () => {
  assert.equal(rewriteSearchCommand('grep -rn foo src/').reason, 'opt-in-disabled');
  assert.equal(rewriteSearchCommand('grep -rn foo src/', { enabled: true, hasRg: false }).reason, 'rg-unavailable');
  assert.equal(rewriteSearchCommand('find src -type f -name a.txt', { enabled: true, hasFd: false }).reason, 'fd-unavailable');
});
