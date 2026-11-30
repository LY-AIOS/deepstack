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
