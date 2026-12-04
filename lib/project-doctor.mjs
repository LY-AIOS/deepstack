/**
 * Read-only project cold start. Facts come from project Git and declared Authority.
 * No task/CI/permissions are inferred from agent memory or duplicated into state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectWorkflow } from './scm-workflow.mjs';
import { canonicalPath } from './path-utils.mjs';
import { cleanGitEnv } from './git-env.mjs';

function git(cwd, ...args) {
  const child = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 20_000, shell: false,
    env: cleanGitEnv(),
  });
  return child.status === 0 ? child.stdout.trim() : null;
}
function lexicalGitRoot(requested, gitRoot) {
  try {
    const requestedReal = canonicalPath(requested);
    const gitRootReal = canonicalPath(gitRoot);
    const relative = path.relative(gitRootReal, requestedReal);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return path.resolve(gitRoot);
    const parents = relative.split(path.sep).filter(Boolean).map(() => '..');
    return path.resolve(requested, ...parents);
  } catch {
    return path.resolve(gitRoot);
  }
}
function contained(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function existingFile(root, relative) {
  const file = path.join(root, relative);
  try {
    const rootReal = canonicalPath(root);
    const fileReal = canonicalPath(file);
    if (!fs.statSync(file).isFile() || !contained(rootReal, fileReal)) return false;
    return true;
  } catch { return false; }
}
function parseCurrent(root) {
  const source = '.project/TODO.md';
  if (!existingFile(root, source)) {
    return { status: 'NO_CURRENT_DECLARATION', current: null, source: null, count: 0 };
  }
  let text;
  try { text = fs.readFileSync(path.join(root, source), 'utf8'); }
  catch { return { status: 'UNKNOWN', current: null, source, count: null }; }
  const lines = text.split(/\r?\n/).filter(line => /^\s*-\s*\[>\]\s*\S/.test(line));
  if (lines.length === 1) {
    return { status: 'ONE_CURRENT_DECLARATION', current: lines[0].trim().slice(0, 400), source, count: 1 };
  }
  if (lines.length > 1) return { status: 'CONFLICT', current: null, source, count: lines.length };
  return { status: 'NO_CURRENT_DECLARATION', current: null, source, count: 0 };
}
function hasMjsFiles(root, relDir) {
  const dir = relDir === '.' ? root : path.join(root, relDir);
  try {
    const rootReal = canonicalPath(root);
    const dirReal = canonicalPath(dir);
    if (!fs.statSync(dir).isDirectory() || !contained(rootReal, dirReal)) return false;
    return fs.readdirSync(dir, { withFileTypes: true }).some(entry => entry.isFile() && entry.name.endsWith('.mjs'));
  } catch { return false; }
}
function detectTechnologies(root) {
  const node = ['package.json', 'web/package.json', 'frontend/package.json', 'client/package.json'];
  const python = ['pyproject.toml', 'requirements.txt', 'setup.py', 'backend/pyproject.toml', 'backend/requirements.txt'];
  const isNode = node.some(p => existingFile(root, p)) || hasMjsFiles(root, '.') || hasMjsFiles(root, 'scripts') || hasMjsFiles(root, 'lib');
  const isPython = python.some(p => existingFile(root, p));
  return [isNode && 'node', isPython && 'python'].filter(Boolean);
}
const AUTHORITY_FILES = ['AGENTS.md', '.project/STATUS.md', '.project/TODO.md',
  'CURRENT.md', '.project/CURRENT.md', 'CLAUDE.md'];
const IGNORED_ONBOARDING_DIRS = new Set(['node_modules', 'dist', 'build', '__pycache__', 'venv', 'target', 'coverage']);
const PRIORITY_NPM_SCRIPTS = ['verify', 'test', 'lint', 'typecheck', 'build', 'check-plugin'];

export function buildOnboardingCard(root, rawConfig = null) {
  let topLevelDirs = [];
  try {
    topLevelDirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_ONBOARDING_DIRS.has(entry.name))
      .map((entry) => entry.name)
      .sort()
      .slice(0, 12);
  } catch {
    topLevelDirs = [];
  }

  const commands = [];
  const seenCommands = new Set();
  const addCommand = (cmd) => {
    if (cmd && !seenCommands.has(cmd) && commands.length < 8) {
      seenCommands.add(cmd);
      commands.push(cmd);
    }
  };

  if (existingFile(root, 'deepstack-quality-gate.json')) {
    try {
      const qg = JSON.parse(fs.readFileSync(path.join(root, 'deepstack-quality-gate.json'), 'utf8'));
      if (qg?.schema === 2 && qg.components && typeof qg.components === 'object') {
        for (const [component, cfg] of Object.entries(qg.components)) {
          if (cfg?.allow && typeof cfg.allow === 'object') {
            for (const category of Object.keys(cfg.allow)) {
              addCommand(`${component}:${category}`);
            }
          }
        }
      }
    } catch {
      // Ignore malformed quality-gate manifest in read-only onboarding discovery.
    }
  }

  if (existingFile(root, 'package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      for (const name of PRIORITY_NPM_SCRIPTS) {
        if (typeof scripts[name] === 'string' && scripts[name].trim()) {
          addCommand(`npm run ${name}`);
        }
      }
    } catch {
      // Ignore malformed package.json in read-only onboarding discovery.
    }
  }

  const protectedPaths = Array.isArray(rawConfig?.hooks?.protectedPaths)
    ? rawConfig.hooks.protectedPaths
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => item.trim())
        .slice(0, 12)
    : [];

  return { topLevelDirs, commands, protectedPaths };
}

export function inspectProject(repoInput) {
  const requested = path.resolve(repoInput);
  const gitRoot = git(requested, 'rev-parse', '--show-toplevel');
  if (!gitRoot) return {
    schema: 1, status: 'UNKNOWN', reason: 'not-a-single-git-worktree',
    requested, writePermission: 'NOT_EVALUATED',
  };
  const root = lexicalGitRoot(requested, gitRoot);
  const authorityPaths = AUTHORITY_FILES.filter(p => existingFile(root, p));
  const task = parseCurrent(root);
  const technologies = detectTechnologies(root);
  let rawConfig = null;
  let policy = null;
  let gitState = { status: 'NOT_CONFIGURED', reasons: ['workflow-not-declared'] };
  const configPath = 'deepstack.config.json';
  if (existingFile(root, configPath)) {
    try {
      rawConfig = JSON.parse(fs.readFileSync(path.join(root, configPath), 'utf8'));
      policy = rawConfig.git || (rawConfig.workflow ? rawConfig : null);
      if (policy) gitState = inspectWorkflow(root, policy);
    } catch (error) {
      gitState = { status: 'FAIL', reasons: ['project-config-invalid'] };
    }
  }
  const onboarding = buildOnboardingCard(root, rawConfig);
  const reasons = [];
  if (task.status === 'CONFLICT') reasons.push('multiple-current-task-declarations');
  if (gitState.status === 'FAIL') reasons.push(...(gitState.reasons || ['git-admission-failed']));
  else if (gitState.status === 'UNKNOWN') reasons.push(...(gitState.reasons || ['git-unverified']));
  let status = gitState.status === 'FAIL' ? 'BLOCKED' : gitState.status === 'UNKNOWN' ? 'UNKNOWN'
    : gitState.status === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'READONLY_READY';
  if (task.status === 'CONFLICT') status = 'CONFLICT';
  return {
    schema: 1, status, requested, repo: root, git: gitState,
    policy: policy ? { workflow: policy.workflow || null, baseBranch: policy.baseBranch || 'main' } : null,
    authorityPaths, task, technologies, onboarding, reasons,
    writePermission: 'NOT_EVALUATED',
    note: 'Read-only project facts; does not select or authorize execution, writer, commit or deployment.',
  };
}
