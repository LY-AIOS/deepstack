import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Environment for Git subprocesses. A caller-controlled GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE
 * redirects every `git` call at another repository, so validation code must not inherit them.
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
];

export function cleanGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of GIT_ENV_KEYS) delete env[key];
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
 * 'not-a-git-repository' error the governance libs already map to git-unavailable). */
export function resolveCommonDeepstackDir(repo) {
  const root = path.resolve(repo);
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv(),
  });
  resolutions += 1;
  if (result.status !== 0) throw new Error('not-a-git-repository');
  return path.join(result.stdout.trim(), 'deepstack');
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
