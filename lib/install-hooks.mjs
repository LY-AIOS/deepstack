import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MANAGED_HOOK_MARKER = '# deepstack-managed-hook';

export function buildClaudeHookEntries(deepstackRoot) {
  const posixRoot = path.resolve(deepstackRoot).replaceAll('\\', '/');
  return {
    SessionStart: [
      {
        hooks: [
          {
            type: 'command',
            command: `node "${posixRoot}/scripts/agent-preflight.mjs"`,
          },
        ],
      },
    ],
    PreToolUse: [
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [
          {
            type: 'command',
            command: `node "${posixRoot}/scripts/hook-runner.mjs" pre-tool-use --compact`,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: 'command',
            command: `node "${posixRoot}/scripts/hook-runner.mjs" stop-gate --compact`,
          },
        ],
      },
    ],
  };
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
  let skipped = 0;

  for (const [event, entries] of Object.entries(desired)) {
    if (!Array.isArray(merged.hooks[event])) {
      merged.hooks[event] = [];
    }
    const existingCommands = new Set();
    for (const entry of merged.hooks[event]) {
      if (Array.isArray(entry?.hooks)) {
        for (const h of entry.hooks) {
          if (typeof h?.command === 'string') existingCommands.add(h.command);
        }
      }
    }
    for (const entry of entries) {
      const commands = (entry.hooks || []).map((h) => h.command).filter(Boolean);
      if (commands.length > 0 && commands.every((cmd) => existingCommands.has(cmd))) {
        skipped += 1;
      } else {
        merged.hooks[event].push(entry);
        for (const cmd of commands) existingCommands.add(cmd);
        added += 1;
      }
    }
  }

  return { merged, added, skipped };
}

export function renderGitHookScript(event, deepstackRoot) {
  const posixRoot = path.resolve(deepstackRoot).replaceAll('\\', '/');
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    MANAGED_HOOK_MARKER,
    `DEEPSTACK_ROOT="\${DEEPSTACK_ROOT:-${posixRoot}}"`,
    `exec node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" ${event} --compact -- "$@"`,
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
}) {
  const resolvedTarget = path.resolve(targetRepo);
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isDirectory()) {
    throw new Error(`target repository directory does not exist: ${resolvedTarget}`);
  }

  const actions = [];

  if (installClaude) {
    const claudeDir = path.join(resolvedTarget, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    const existed = fs.existsSync(settingsPath);
    let existingObj = {};
    if (existed) {
      try {
        existingObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch (error) {
        throw new Error(`invalid JSON in ${settingsPath}: ${error.message}`);
      }
    }
    const { merged, added, skipped } = mergeClaudeSettings(existingObj, deepstackRoot);
    let status;
    if (added === 0) {
      status = 'UNCHANGED';
    } else if (dryRun) {
      status = 'DRY_RUN';
    } else {
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      status = existed ? 'UPDATED' : 'CREATED';
    }
    actions.push({ target: 'claude', path: settingsPath, status, added, skipped });
  }

  if (installGit) {
    const hooksDirResult = spawnSync('git', ['-C', resolvedTarget, 'rev-parse', '--git-path', 'hooks'], {
      encoding: 'utf8',
      shell: false,
    });
    if (hooksDirResult.status !== 0 || !hooksDirResult.stdout.trim()) {
      throw new Error(`target is not a Git repository: ${resolvedTarget}`);
    }
    const hooksDir = path.resolve(resolvedTarget, hooksDirResult.stdout.trim());

    for (const [hookName, eventName] of [
      ['pre-commit', 'pre-commit'],
      ['pre-push', 'pre-push'],
    ]) {
      const hookPath = path.join(hooksDir, hookName);
      const existed = fs.existsSync(hookPath);
      const content = renderGitHookScript(eventName, deepstackRoot);

      if (existed) {
        const current = fs.readFileSync(hookPath, 'utf8');
        if (!current.includes(MANAGED_HOOK_MARKER) && !force) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'SKIPPED_EXISTING' });
          continue;
        }
        if (current === content) {
          actions.push({ target: `git:${hookName}`, path: hookPath, status: 'UNCHANGED' });
          continue;
        }
      }

      if (dryRun) {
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
        status: existed ? 'UPDATED' : 'CREATED',
      });
    }
  }

  return {
    ok: true,
    targetRepo: resolvedTarget,
    dryRun,
    actions,
  };
}
