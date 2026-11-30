/**
 * Git content-filter detection.
 *
 * `git hash-object --path=<p>` and `git status` run a repository-configured clean filter, i.e. an
 * arbitrary command. Validation code that reads worktree bytes must therefore refuse paths that have
 * a filter attribute, and repositories that declare filters are reported instead of silently trusted.
 * The PreToolUse guard also protects `.git/` and `.gitattributes` so an agent cannot install a filter.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanGitEnv } from './git-env.mjs';

function git(root, args) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv() });
}

/** True when the given repo-relative path has a non-`unspecified` filter attribute (fail closed). */
export function pathUsesFilter(root, relativePath) {
  const result = git(root, ['check-attr', '--all', '--', relativePath]);
  if (result.status !== 0) return true;
  return result.stdout.split('\n').some((line) => /:\s*filter:\s*(?!unspecified\b)\S+/.test(line.trim()));
}

/** Best-effort detection of repository-declared content filters (tracked .gitattributes / info/attributes). */
export function repoDeclaresFilters(root) {
  const tracked = git(root, ['ls-files', '-z', '--', '.gitattributes', '**/.gitattributes']);
  if (tracked.status !== 0) return false;
  const info = git(root, ['rev-parse', '--git-path', 'info/attributes']);
  const candidates = tracked.stdout.split('\0').filter(Boolean);
  if (info.status === 0 && info.stdout.trim()) candidates.push(info.stdout.trim());
  for (const candidate of candidates) {
    const absolute = path.isAbsolute(candidate) ? candidate : path.join(root, candidate);
    let text;
    try { text = fs.readFileSync(absolute, 'utf8'); } catch { continue; }
    if (/^[^#\n]*\bfilter\s*=\s*\S+/m.test(text)) return true;
  }
  return false;
}
