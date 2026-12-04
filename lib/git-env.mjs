import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Environment for Git subprocesses. A caller-controlled GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE
 * redirects every `git` call at another repository, so validation code must not inherit them.
 *
 * The list also covers the environment-driven CONFIGURATION and COMMAND channels of git itself:
 * `GIT_CONFIG_COUNT` + `GIT_CONFIG_KEY_<n>` + `GIT_CONFIG_VALUE_<n>` inject arbitrary git
 * configuration, and `core.sshCommand` / `GIT_SSH_COMMAND` / `GIT_PROXY_COMMAND` make git run an
 * arbitrary program. Without removing them, a hostile environment turns a plain `git ls-remote`
 * into arbitrary command execution — the git process is the one that executes it, not this code.
 */
const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  // Configuration channels
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ATTR_NOSYSTEM',
  'GIT_ATTR_SOURCE',
  'GIT_CONFIG_COUNT',
  // Command / helper channels
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_PAGER',
  'GIT_EXEC_PATH',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_DEFAULT_HASH',
];

/** Variable-numbered `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` pairs cannot be enumerated. */
const GIT_ENV_PATTERNS = [/^GIT_CONFIG_KEY_\d+$/, /^GIT_CONFIG_VALUE_\d+$/, /^GIT_TRACE2?/];

export function cleanGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of GIT_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (GIT_ENV_PATTERNS.some((pattern) => pattern.test(key))) delete env[key];
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', ...extra };
}

/**
 * Counter of `git rev-parse --git-common-dir` resolutions performed by this process.
 * It is the measurable form of the P2 contract ("one resolution per operation"): the
 * performance gates assert that a governance chain resolves the repository ONCE, so a
 * regression that re-resolves per lookup becomes visible instead of silent.
 */
let resolutions = 0;
export function gitResolutionCount() { return resolutions; }
export function resetGitResolutionCount() { resolutions = 0; }

/** Resolve a repository's <git-common-dir>/deepstack root exactly once (throws the same
 * 'not-a-git-repository' error the governance libs already map to git-unavailable).
 *
 * A missing git executable is NOT the same fact as "not a git repository": on Windows a PATH that
 * only offers `git.cmd` makes every call fail with ENOENT, and reporting that as "not a
 * repository" hides a broken installation behind a wrong reason. The two are separate errors. */
export function resolveCommonDeepstackDir(repo) {
  const root = path.resolve(repo);
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv(),
  });
  if (result.error) {
    throw new Error(result.error.code === 'ENOENT' ? 'git-executable-not-found' : 'git-spawn-failed');
  }
  resolutions += 1;
  if (result.status !== 0) throw new Error('not-a-git-repository');
  return path.join(result.stdout.trim(), 'deepstack');
}

/**
 * The single place that owns HOW git is executed: shell:false, the cleaned environment, a
 * timeout, utf8. Every wrapper in the toolkit delegates here, so a policy change (a stricter
 * environment, a global timeout) cannot be applied to one caller and silently not to another.
 */
export function spawnGit(args, { cwd, timeoutMs = 15_000, env } = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, timeout: timeoutMs, env: env ?? cleanGitEnv() });
}

/**
 * Per-operation Git context (P2): one operation resolves the git-common-dir ONCE and shares it
 * across its path lookups instead of re-spawning `git rev-parse` per lookup. Deliberately NOT a
 * process-wide cache: a long-lived host process must keep observing a moved/recreated `.git`
 * on the NEXT operation; the sharing window is a single synchronous operation only.
 *
 * A batch runner (PR-A) may hold ONE context across a whole governance chain: that chain is a
 * single logical operation seen by the host, and every step inside it is still fenced by the
 * per-task lock and the live-lease re-verification.
 */
export function createGitContext(repo) {
  return Object.freeze({ deepstackRoot: resolveCommonDeepstackDir(repo) });
}
