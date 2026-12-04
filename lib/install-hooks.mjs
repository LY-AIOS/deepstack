import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanGitEnv } from './git-env.mjs';
import { canonicalPath } from './path-utils.mjs';

export const MANAGED_HOOK_MARKER = '# deepstack-managed-hook';
const HOOK_TIMEOUT_SECONDS = 120;

function posix(target) {
  return path.resolve(target).replaceAll('\\', '/');
}
function nodeCommand(scriptPath) {
  return `"${posix(process.execPath)}" "${posix(scriptPath)}"`;
}
function lstatOrNull(target) {
  try { return fs.lstatSync(target); } catch { return null; }
}
function comparable(target) {
  // Windows paths are case-insensitive and git may echo a different drive-letter case.
  return process.platform === 'win32' ? String(target).toLowerCase() : String(target);
}
function samePath(left, right) {
  const a = canonical(left);
  const b = canonical(right);
  if (comparable(a) === comparable(b)) return true;
  // Windows may report one side in 8.3 short form (RUNNER~1) and the other long form. String
  // comparison and realpath can both disagree there, so fall back to directory identity.
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch { return false; }
}
/**
 * Canonical form of a path, resolved with the NATIVE resolver so Windows 8.3 short names
 * (`RUNNER~1`) expand to the long name. The JS resolver leaves them alone, so two spellings of
 * one path compare as different and the directory-identity check silently takes its stat fallback.
 */
function canonical(target) {
  try { return canonicalPath(target); } catch { return path.resolve(target); }
}
function gitOutput(repo, ...args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false, timeout: 15_000, env: cleanGitEnv() });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function buildClaudeHookEntries(deepstackRoot) {
  const preflight = path.join(deepstackRoot, 'scripts', 'agent-preflight.mjs');
  const runner = path.join(deepstackRoot, 'scripts', 'hook-runner.mjs');
  const command = (invocation, { blockOnFailure = false } = {}) => ({
    type: 'command',
    command: invocation,
    timeout: HOOK_TIMEOUT_SECONDS,
    // Without this, a crashed hook, a missing node, or a timeout is treated as "no objection" by the host.
    ...(blockOnFailure ? { onFailure: 'block' } : {}),
  });
  return {
    SessionStart: [
      {
        hooks: [command(nodeCommand(preflight))],
      },
    ],
    PreToolUse: [
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [command(`${nodeCommand(runner)} pre-tool-use --compact`, { blockOnFailure: true })],
      },
    ],
    Stop: [
      {
        hooks: [command(`${nodeCommand(runner)} stop-gate --compact`, { blockOnFailure: true })],
      },
    ],
  };
}

function isManagedClaudeCommand(command, deepstackRoot) {
  return typeof command === 'string' && command.includes(`${posix(deepstackRoot)}/scripts/`);
}

/** Identity of a managed hook entry: script + subcommand, independent of node path/flags. */
function managedScriptKey(command) {
  const match = /\/scripts\/(hook-runner|agent-preflight)\.mjs"?\s*([a-z-]+)?/.exec(String(command || ''));
  return match ? `${match[1]}:${match[2] || ''}` : null;
}

export function mergeClaudeSettings(existingObj, deepstackRoot) {
  const merged =
    existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
      ? structuredClone(existingObj)
      : {};
  if (!merged.hooks || typeof merged.hooks !== 'object' || Array.isArray(merged.hooks)) {
    merged.hooks = {};
  }

  const desired = buildClaudeHookEntries(deepstackRoot);
  let added = 0;
  let upgraded = 0;
  let skipped = 0;

  for (const [event, entries] of Object.entries(desired)) {
    if (!Array.isArray(merged.hooks[event])) {
      merged.hooks[event] = [];
    }
    for (const entry of entries) {
      const key = entry.hooks.map((h) => managedScriptKey(h.command)).find(Boolean);
      const existing = merged.hooks[event];
      const index = existing.findIndex((candidate) =>
        Array.isArray(candidate?.hooks) && candidate.hooks.some((h) => managedScriptKey(h?.command) === key));
      if (index >= 0) {
        // Same managed hook from an older version (bare node, missing onFailure): replace only the
        // managed hook objects and keep user hooks that share the entry.
        const userHooks = (existing[index].hooks || []).filter((h) => !managedScriptKey(h?.command));
        const nextEntry = userHooks.length ? { ...existing[index], hooks: [...userHooks, ...entry.hooks] } : entry;
        if (JSON.stringify(existing[index]) === JSON.stringify(nextEntry)) {
          skipped += 1;
        } else {
          existing[index] = nextEntry;
          upgraded += 1;
        }
        continue;
      }
      existing.push(entry);
      added += 1;
    }
  }

  return { merged, added, upgraded, skipped };
}

export function removeClaudeManagedEntries(existingObj, deepstackRoot) {
  const merged =
    existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
      ? structuredClone(existingObj)
      : {};
  let removed = 0;
  if (merged.hooks && typeof merged.hooks === 'object' && !Array.isArray(merged.hooks)) {
    for (const [event, entries] of Object.entries(merged.hooks)) {
      if (!Array.isArray(entries)) continue;
      merged.hooks[event] = entries.flatMap((entry) => {
        if (!Array.isArray(entry?.hooks)) return [entry];
        const hooks = entry.hooks.filter((h) => !(managedScriptKey(h?.command) && isManagedClaudeCommand(h.command, deepstackRoot)));
        if (hooks.length === entry.hooks.length) return [entry];
        removed += 1;
        return hooks.length ? [{ ...entry, hooks }] : [];
      });
    }
  }
  return { merged, removed };
}

export function renderGitHookScript(event, deepstackRoot) {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    MANAGED_HOOK_MARKER,
    `DEEPSTACK_ROOT="\${DEEPSTACK_ROOT:-${posix(deepstackRoot)}}"`,
    `DEEPSTACK_NODE="\${DEEPSTACK_NODE:-${posix(process.execPath)}}"`,
    `exec "$DEEPSTACK_NODE" "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" ${event} --compact -- "$@"`,
    '',
  ].join('\n');
}

export function installHooks({
  targetRepo,
  deepstackRoot,
  installClaude = false,
  installGit = false,
  dryRun = false,
  force = false,
  uninstall = false,
}) {
  const resolvedTarget = path.resolve(targetRepo);
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isDirectory()) {
    throw new Error(`target repository directory does not exist: ${resolvedTarget}`);
  }
  if (samePath(resolvedTarget, os.homedir())) {
    throw new Error('refusing to install hooks into the home directory');
  }
  // Ask git whether the target is the root instead of comparing path strings: on Windows the
  // toplevel echo and realpath can differ in case, slash style or short names for the same dir.
  const prefix = gitOutput(resolvedTarget, 'rev-parse', '--show-prefix');
  if (prefix === null) throw new Error(`target is not a Git repository: ${resolvedTarget}`);
  if (prefix !== '') {
    const toplevel = gitOutput(resolvedTarget, 'rev-parse', '--show-toplevel') || resolvedTarget;
    throw new Error(`target must be the repository root, not a subdirectory: ${toplevel}`);
  }

  const actions = [];

  if (installClaude) {
    const claudeDir = path.join(resolvedTarget, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    // Never write through a symlink: a repo-controlled link would redirect the write outside the repository.
    if (lstatOrNull(claudeDir)?.isSymbolicLink()) throw new Error(`refusing to write through symlinked .claude directory: ${claudeDir}`);
    if (lstatOrNull(settingsPath)?.isSymbolicLink()) throw new Error(`refusing to write through symlinked settings file: ${settingsPath}`);
    const existed = Boolean(lstatOrNull(settingsPath));
    let existingObj = {};
    if (existed) {
      try {
        existingObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (error) {
        throw new Error(`invalid JSON in ${settingsPath}: ${error.message}`);
      }
    }
    if (uninstall) {
      const { merged, removed } = removeClaudeManagedEntries(existingObj, deepstackRoot);
      let status = 'UNCHANGED';
      if (removed > 0) {
        status = dryRun ? 'DRY_RUN' : 'UPDATED';
        if (!dryRun) fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      }
      actions.push({ target: 'claude', path: settingsPath, status, removed });
    } else {
      const { merged, added, upgraded, skipped } = mergeClaudeSettings(existingObj, deepstackRoot);
      let status;
      if (added === 0 && upgraded === 0) {
        status = 'UNCHANGED';
      } else if (dryRun) {
        status = 'DRY_RUN';
      } else {
        fs.mkdirSync(claudeDir, { recursive: true });
        fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
        status = existed ? 'UPDATED' : 'CREATED';
      }
      actions.push({ target: 'claude', path: settingsPath, status, added, upgraded, skipped });
    }
  }

  if (installGit) {
    const commonDir = gitOutput(resolvedTarget, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (!commonDir) throw new Error(`target is not a Git repository: ${resolvedTarget}`);
    // DeepStack installs only at the default shared hooks location. A configured core.hooksPath
    // (repo, global or system) can redirect the write outside the repository or into another one;
    // refuse it instead of trusting path containment that Windows short names and junctions defeat.
    const configuredHooksPath = gitOutput(resolvedTarget, 'config', '--get', 'core.hooksPath');
    if (configuredHooksPath) {
      throw new Error(`hooks directory escapes the repository git dir (check core.hooksPath): ${configuredHooksPath}`);
    }
    // Linked worktrees legitimately share the common dir's hooks.
    const hooksDir = path.join(commonDir, 'hooks');

    for (const hookName of ['pre-commit', 'pre-push']) {
      const hookPath = path.join(hooksDir, hookName);
      const stat = lstatOrNull(hookPath);
      if (uninstall) {
        if (!stat) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'ABSENT' });
          continue;
        }
        const current = fs.readFileSync(hookPath, 'utf8');
        if (!current.split(/\r?\n/).some((line) => line.trim() === MANAGED_HOOK_MARKER)) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'SKIPPED_UNMANAGED' });
          continue;
        }
        if (!dryRun) fs.unlinkSync(hookPath);
        actions.push({ target: `git:${hookName}`, path: hookPath, status: dryRun ? 'DRY_RUN' : 'REMOVED' });
        continue;
      }

      const content = renderGitHookScript(hookName, deepstackRoot);
      if (stat?.isSymbolicLink()) {
        // Writing through the link would modify a file outside the hooks directory (e.g. a tracked .githooks file).
        actions.push({ target: `git:${hookName}`, path: hookPath, status: 'SKIPPED_SYMLINK' });
        continue;
      }
      let backup = null;
      if (stat) {
        const current = fs.readFileSync(hookPath, 'utf8');
        const managed = current.split(/\r?\n/).some((line) => line.trim() === MANAGED_HOOK_MARKER);
        if (!managed && !force) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'SKIPPED_EXISTING' });
          continue;
        }
        if (current === content) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'UNCHANGED' });
          continue;
        }
        if (dryRun) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'DRY_RUN' });
          continue;
        }
        backup = `${hookPath}.deepstack-backup-${Date.now()}`;
        fs.copyFileSync(hookPath, backup);
      } else if (dryRun) {
        actions.push({ target: `git:${hookName}`, path: hookPath, status: 'DRY_RUN' });
        continue;
      }

      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(hookPath, content, { encoding: 'utf8', mode: 0o755 });
      if (process.platform !== 'win32') {
        fs.chmodSync(hookPath, 0o755);
      }
      actions.push({
        target: `git:${hookName}`,
        path: hookPath,
        status: stat ? 'UPDATED' : 'CREATED',
        ...(backup ? { backup } : {}),
      });
    }
  }

  return {
    ok: true,
    targetRepo: resolvedTarget,
    dryRun,
    ...(uninstall ? { uninstall: true } : {}),
    actions,
  };
}
