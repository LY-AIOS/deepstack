import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath } from './path-utils.mjs';

const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);

function resolveRealWithAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  let ancestor = resolved;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!fs.existsSync(ancestor)) return resolved;
  const realAncestor = canonicalPath(ancestor);
  return path.join(realAncestor, path.relative(ancestor, resolved));
}

export function normalizeRelPath(baseDir, targetPath) {
  const realBase = resolveRealWithAncestor(baseDir);
  const absTarget = path.isAbsolute(targetPath)
    ? resolveRealWithAncestor(targetPath)
    : resolveRealWithAncestor(path.resolve(realBase, targetPath));
  const rel = path.relative(realBase, absTarget).replaceAll('\\', '/');
  return rel.replace(/^\.\//, '');
}

export function matchesProtectedRule(relPath, rule, { caseInsensitive = process.platform === 'win32' } = {}) {
  let cleanRel = String(relPath || '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  let cleanRule = String(rule || '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  if (!cleanRel || !cleanRule) return false;
  if (caseInsensitive) {
    cleanRel = cleanRel.toLowerCase();
    cleanRule = cleanRule.toLowerCase();
  }
  if (cleanRule.endsWith('/')) {
    const trimmed = cleanRule.slice(0, -1);
    return cleanRel === trimmed || cleanRel.startsWith(cleanRule);
  }
  return cleanRel === cleanRule || cleanRel.startsWith(`${cleanRule}/`);
}

export function loadProtectedPathsConfig({ repoRoot, cliPaths = [], envValue = '' } = {}) {
  const collected = [];
  const seen = new Set();
  let configError = null;
  const add = (item) => {
    const value = typeof item === 'string' ? item.trim() : '';
    if (value && !seen.has(value)) {
      seen.add(value);
      collected.push(value);
    }
  };

  for (const item of cliPaths) add(item);
  if (envValue) {
    for (const part of String(envValue).split(',')) add(part);
  }
  if (repoRoot) {
    const configPath = path.join(repoRoot, 'deepstack.config.json');
    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const rules = config?.hooks?.protectedPaths;
        if (rules !== undefined && !Array.isArray(rules)) {
          configError = {
            path: configPath,
            message: 'hooks.protectedPaths must be an array of strings',
          };
        } else if (Array.isArray(rules)) {
          for (const rule of rules) add(rule);
        }
      } catch (error) {
        // Fail closed on malformed project config so broken JSON cannot silently disable protection.
        configError = { path: configPath, message: error.message };
      }
    }
  }
  return { protectedPaths: collected, configError };
}

export function collectProtectedPaths(options = {}) {
  return loadProtectedPathsConfig(options).protectedPaths;
}

function extractCandidatePaths(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const candidates = [];
  for (const key of ['file_path', 'path', 'notebook_path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
      candidates.push(toolInput[key].trim());
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== 'object') continue;
      for (const key of ['file_path', 'path']) {
        if (typeof edit[key] === 'string' && edit[key].trim()) {
          candidates.push(edit[key].trim());
        }
      }
    }
  }
  return candidates;
}

export function evaluatePreToolUse({
  payload,
  repoRoot,
  cwd,
  protectedPaths = [],
  readonlyLock = false,
  configError = null,
} = {}) {
  const toolName = String(payload?.tool_name || '').trim();
  if (!WRITE_TOOLS.has(toolName.toLowerCase())) {
    return { allow: true };
  }

  if (configError) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      tool: toolName,
      reason: 'invalid-hook-config',
      error: configError.message,
      nextAction: 'Fix invalid JSON or hooks.protectedPaths in deepstack.config.json before modifying files.',
    };
  }

  if (readonlyLock) {
    return {
      allow: false,
      status: 'BLOCKED',
      hook: 'pre-tool-use',
      tool: toolName,
      reason: 'readonly-lock-enabled',
      nextAction: 'Unset DEEPSTACK_READONLY_LOCK before modifying files.',
    };
  }

  if (!protectedPaths.length) {
    return { allow: true };
  }

  const effectiveCwd = cwd || repoRoot || process.cwd();
  const baseDir = repoRoot || effectiveCwd;
  const candidates = extractCandidatePaths(payload?.tool_input);

  for (const candidate of candidates) {
    const resolved = path.resolve(effectiveCwd, candidate);
    const relPath = normalizeRelPath(baseDir, resolved);
    for (const rule of protectedPaths) {
      if (matchesProtectedRule(relPath, rule)) {
        return {
          allow: false,
          status: 'BLOCKED',
          hook: 'pre-tool-use',
          tool: toolName,
          path: relPath,
          matchedRule: rule,
          nextAction: 'Target path is protected by DeepStack PreToolUse policy; do not modify protected eval/gate fixtures.',
        };
      }
    }
  }

  return { allow: true };
}
