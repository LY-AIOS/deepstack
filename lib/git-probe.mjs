/**
 * Bounded Git source probe for the opt-in installer.
 *
 * Distinguishes a real non-Git directory (NOT_GIT) from a probe that could not
 * establish the truth (UNKNOWN: git missing, timeout, permission error, corrupt
 * repository). Callers MUST NOT treat UNKNOWN as NOT_GIT: pinned installs refuse
 * UNKNOWN instead of silently accepting an unverifiable source tree.
 */
import fs from 'node:fs';
import { cleanGitEnv, spawnGit } from './git-env.mjs';

export const GIT_PROBE_TIMEOUT_MS = 30_000;

function classifySpawnError(res) {
  if (!res?.error) return null;
  if (res.error.code === 'ETIMEDOUT' || res.signal === 'SIGTERM') return 'git-timeout';
  if (res.error.code === 'ENOENT') return 'git-not-found';
  return `git-probe-failed:${res.error.code || res.error.message || 'unknown'}`;
}

function unknown(reason) {
  return { status: 'UNKNOWN', reason, isGitRepo: false, head: null, branch: null, dirty: false };
}

function notGit() {
  return { status: 'NOT_GIT', reason: null, isGitRepo: false, head: null, branch: null, dirty: false };
}

export function inspectSourceGit(sourceRoot, { spawn = null, timeoutMs = GIT_PROBE_TIMEOUT_MS } = {}) {
  if (!spawn && (typeof sourceRoot !== 'string' || !sourceRoot.trim() || !fs.existsSync(sourceRoot))) {
    return unknown('source-root-missing');
  }
  const g = spawn
    ? (args) => spawn('git', ['-C', sourceRoot, ...args], {
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
      windowsHide: true,
    })
    : (args) => spawnGit(['-C', sourceRoot, ...args], {
      cwd: sourceRoot,
      timeoutMs,
      // Force a stable diagnostic language so NOT_GIT classification does not
      // depend on the host locale.
      env: { ...cleanGitEnv(), LC_ALL: 'C', LANG: 'C' },
    });

  const top = g(['rev-parse', '--is-inside-work-tree']);
  const topError = classifySpawnError(top);
  if (topError) return unknown(topError);
  if (top.status !== 0) {
    const stderr = String(top.stderr || '').toLowerCase();
    if (stderr.includes('not a git repository') || stderr.includes('not a git repo')) return notGit();
    return unknown(`git-probe-failed:${top.status ?? 'no-status'}`);
  }
  if (String(top.stdout || '').trim() !== 'true') return notGit();

  const head = g(['rev-parse', 'HEAD']);
  const headError = classifySpawnError(head);
  if (headError) return unknown(headError);
  const headSha = String(head.stdout || '').trim();
  if (head.status !== 0 || !headSha) return unknown('git-head-unavailable');

  const sym = g(['symbolic-ref', '-q', '--short', 'HEAD']);
  const symError = classifySpawnError(sym);
  if (symError) return unknown(symError);
  const branch = sym.status === 0 ? (String(sym.stdout || '').trim() || null) : null;

  const porcelain = g(['status', '--porcelain']);
  const statusError = classifySpawnError(porcelain);
  if (statusError) return unknown(statusError);
  if (porcelain.status !== 0) return unknown('git-status-unavailable');

  return {
    status: 'GIT',
    reason: null,
    isGitRepo: true,
    head: headSha,
    branch,
    dirty: String(porcelain.stdout || '').trim().length > 0,
  };
}
