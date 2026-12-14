/**
 * Conservative, opt-in search command rewrite (G3-B).
 * Default-OFF. Only rewrites provably simple, side-effect-free `grep` / `find` commands
 * to `rg` / `fd` when no shell operators, pipes, redirects, or semantic-drift flags exist.
 */

const SHELL_META_RE = /[|&;<>()$`\\"\n\r*?\[\]{}~]/;

const BLOCKED_GREP_FLAGS = new Set([
  '-E', '--extended-regexp', // rg uses Rust regex by default; BRE vs ERE differs
  '-G', '--basic-regexp',
  '-P', '--perl-regexp',
  '-z', '--null-data',
  '-L', '--follow',
  '-R', // follows symlinks on some platforms differently than rg
  '--include', '--exclude', '--exclude-dir',
]);

const SAFE_GREP_FLAGS = new Set([
  '-n', '--line-number',
  '-i', '--ignore-case',
  '-F', '--fixed-strings',
  '-l', '--files-with-matches',
  '-c', '--count',
  '-w', '--word-regexp',
  '-H', '--with-filename',
  '-h', '--no-filename',
  '-q', '--quiet', '--silent',
  '-r', // recursive without symlink-following
]);

/**
 * Attempt a conservative rewrite of a simple `grep` or `find` command.
 * Returns `{ rewritten: boolean, command: string, tool: 'rg'|'fd'|null, reason: string }`.
 */
export function rewriteSearchCommand(command, options = {}) {
  const enabled = options.enabled === true;
  if (!enabled) {
    return { rewritten: false, command, tool: null, reason: 'opt-in-disabled' };
  }
  if (typeof command !== 'string' || !command.trim() || command.length > 512) {
    return { rewritten: false, command, tool: null, reason: 'invalid-or-too-long' };
  }
  const trimmed = command.trim();
  if (SHELL_META_RE.test(trimmed)) {
    return { rewritten: false, command, tool: null, reason: 'shell-metacharacters-present' };
  }

  const tokens = trimmed.split(/\s+/);
  const bin = tokens[0];

  if (bin === 'grep') {
    return rewriteGrep(tokens, command, options);
  }
  if (bin === 'find') {
    return rewriteFind(tokens, command, options);
  }
  return { rewritten: false, command, tool: null, reason: 'not-a-target-command' };
}

function rewriteGrep(tokens, original, options) {
  if (options.hasRg === false) {
    return { rewritten: false, command: original, tool: null, reason: 'rg-unavailable' };
  }
  const args = tokens.slice(1);
  if (args.length === 0) {
    return { rewritten: false, command: original, tool: null, reason: 'missing-args' };
  }

  const rgArgs = ['--no-config', '--no-heading', '--color=never', '--hidden'];
  if (options.respectGitignore !== true) {
    rgArgs.push('--no-ignore');
  }
  let sawPattern = false;
  let sawFixed = false;
  let sawRecursive = false;
  let sawNoFilename = false;
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('-')) {
      if (BLOCKED_GREP_FLAGS.has(arg)) {
        return { rewritten: false, command: original, tool: null, reason: `blocked-flag:${arg}` };
      }
      if (arg === '-e') {
        return { rewritten: false, command: original, tool: null, reason: 'explicit-e-pattern-skipped' };
      }
      if (SAFE_GREP_FLAGS.has(arg)) {
        if (arg === '-F' || arg === '--fixed-strings') sawFixed = true;
        if (arg === '-r') sawRecursive = true;
        if (arg === '-h' || arg === '--no-filename') sawNoFilename = true;
        // rg -h is --help, not grep -h (no filename): map to the long form.
        if (arg !== '-r') rgArgs.push(arg === '-h' ? '--no-filename' : arg);
        continue;
      }
      // Support combined short flags like `-rn` if every single char is in SAFE_GREP_FLAGS
      if (/^-[A-Za-z]{2,}$/.test(arg)) {
        const chars = [...arg.slice(1)];
        const allSafe = chars.every((ch) => SAFE_GREP_FLAGS.has(`-${ch}`));
        if (!allSafe) {
          return { rewritten: false, command: original, tool: null, reason: `unrecognized-flag:${arg}` };
        }
        for (const ch of chars) {
          if (ch === 'F') sawFixed = true;
          if (ch === 'r') sawRecursive = true;
          if (ch === 'h') sawNoFilename = true;
          if (ch !== 'r') rgArgs.push(ch === 'h' ? '--no-filename' : `-${ch}`);
        }
        continue;
      }
      return { rewritten: false, command: original, tool: null, reason: `unrecognized-flag:${arg}` };
    }
    if (!sawPattern) {
      // Without -F, grep uses BRE whereas rg uses Rust regex; only rewrite fixed strings or plain alphanumeric patterns.
      if (!sawFixed && !/^[A-Za-z0-9_./:-]+$/.test(arg)) {
        return { rewritten: false, command: original, tool: null, reason: 'non-trivial-bre-pattern' };
      }
      sawPattern = true;
      positional.push(arg);
      continue;
    }
    if (arg.startsWith('-')) {
      return { rewritten: false, command: original, tool: null, reason: `unrecognized-flag:${arg}` };
    }
    positional.push(arg);
  }

  if (!sawPattern) {
    return { rewritten: false, command: original, tool: null, reason: 'missing-pattern' };
  }
  if (positional.length === 1) {
    // positional[0] is the pattern; with no path args grep reads stdin while
    // rg with no path searches the CWD tree. Not provably equivalent -> DECLINE.
    return { rewritten: false, command: original, tool: null, reason: 'stdin-or-no-path' };
  }
  if (!sawRecursive) {
    // grep without -r errors on directories and only scans explicit files, while
    // rg recurses into directory args. Not provably equivalent -> DECLINE.
    // (Single-file grep gains nothing from rg anyway: subtraction principle.)
    return { rewritten: false, command: original, tool: null, reason: 'non-recursive-grep-skipped' };
  }
  if (options.maxCount && !rgArgs.some((a) => a.startsWith('--max-count'))) {
    rgArgs.unshift(`--max-count=${Number(options.maxCount)}`);
  }
  // grep -r always prints filenames (verified BSD grep: even one explicit file
  // yields "file:line:text"), while rg drops the filename for a single explicit
  // file unless -H is given (verified ripgrep 15.2.0). -h maps to --no-filename,
  // so -H is only needed when filenames stay on.
  if (!sawNoFilename && !rgArgs.includes('-H')) rgArgs.push('-H');
  rgArgs.push('--', ...positional);
  return {
    rewritten: true,
    command: `rg ${rgArgs.join(' ')}`,
    tool: 'rg',
    semanticMode: options.respectGitignore === true ? 'gitignore-filtered' : 'exact',
    ...(options.respectGitignore === true ? { omissionNote: 'gitignore-filtered' } : {}),
    reason: 'conservative-grep-to-rg',
  };
}

function rewriteFind(tokens, original, options) {
  if (options.hasFd === false) {
    return { rewritten: false, command: original, tool: null, reason: 'fd-unavailable' };
  }
  const args = tokens.slice(1);
  if (args.length === 0 || args[0].startsWith('-')) {
    return { rewritten: false, command: original, tool: null, reason: 'missing-root-path' };
  }
  const root = args[0];
  let nameGlob = null;
  let typeFilter = null;
  let maxDepth = null;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-name' && i + 1 < args.length) {
      nameGlob = args[++i];
      if (!/^[A-Za-z0-9_.-]+$/.test(nameGlob)) {
        return { rewritten: false, command: original, tool: null, reason: 'complex-name-glob' };
      }
    } else if (arg === '-type' && i + 1 < args.length) {
      const t = args[++i];
      if (t !== 'f' && t !== 'd') {
        return { rewritten: false, command: original, tool: null, reason: `unsupported-type:${t}` };
      }
      typeFilter = t;
    } else if (arg === '-maxdepth' && i + 1 < args.length) {
      const d = Number(args[++i]);
      if (!Number.isInteger(d) || d < 1) {
        return { rewritten: false, command: original, tool: null, reason: 'invalid-maxdepth' };
      }
      maxDepth = d;
    } else {
      return { rewritten: false, command: original, tool: null, reason: `unsupported-find-arg:${arg}` };
    }
  }

  // R2-05 verification (fd 10.5.0 / find): the rewrite is only provably equivalent
  // for literal -name plus -type f. Without --glob, fd misreads the root as a
  // pattern (absolute roots even error out) and drops the ./ prefix; directory
  // entries diverge on a trailing slash. Files-only keeps the output identical.
  if (!nameGlob || typeFilter !== 'f') {
    return { rewritten: false, command: original, tool: null, reason: 'find-requires-name-literal-and-type-f' };
  }

  const fdArgs = ['--color=never', '--hidden'];
  if (options.respectGitignore !== true) {
    fdArgs.push('--no-ignore');
  }
  if (typeFilter) fdArgs.push('--type', typeFilter);
  if (maxDepth !== null) fdArgs.push('--max-depth', String(maxDepth));
  if (nameGlob) {
    fdArgs.push('--glob', nameGlob);
  }
  // Single positional (the root) only: passing a '.' pattern plus the root
  // positional duplicates every fd result when --glob is present (verified fd 10.5.0).
  fdArgs.push(root);

  return {
    rewritten: true,
    command: `fd ${fdArgs.join(' ')}`,
    tool: 'fd',
    semanticMode: options.respectGitignore === true ? 'gitignore-filtered' : 'exact',
    ...(options.respectGitignore === true ? { omissionNote: 'gitignore-filtered' } : {}),
    reason: 'conservative-find-to-fd',
  };
}
