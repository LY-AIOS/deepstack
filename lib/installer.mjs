/**
 * Unified installer foundation (v0.3.15 R1–R2).
 *
 * Minimal host detection, deterministic install/upgrade/rollback/uninstall plans, status query
 * and owned-target backup/restore helpers for the Pi family (shared profile) and MiniMax Code
 * plugin target. Never mutates a host directory in planning; never defaults to ~/.pi or ~/.minimax.
 * Pi-family execution reuses extensions/deepstack-pi/install.mjs; MiniMax staging reuses
 * adapters/minimax-code/stage-package.mjs from the CLI orchestration layer.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inspectSourceGit } from './git-probe.mjs';
import { verifyBuildManifestAsync } from './build-manifest.mjs';
import { SKILL_DOC_CLOSURE } from '../scripts/release-artifact.mjs';
import { inspectWriter } from './writer-lease.mjs';
import { resolveCommonDeepstackDir } from './git-env.mjs';

export const INSTALLER_PLAN_VERSION = 2;
export const MANAGED_MARKER = '.deepstack-managed.json';
export const MANAGED_BY = 'deepstack-pi-installer';
export const MANAGED_BY_MINIMAX = 'deepstack-mcode-installer';
export const PI_EXTENSION_DIR = 'deepstack-pi';
export const MINIMAX_PLUGIN_DIR = 'deepstack';
export const PI_BACKUP_DIR_NAME = '.deepstack-pi.previous';
export const MINIMAX_BACKUP_DIR_NAME = '.deepstack.previous';

export const HOST_SPECS = Object.freeze({
  pi: {
    id: 'pi', family: 'pi', label: 'Pi CLI', binaries: ['pi'], envProfile: 'PI_CODING_AGENT_DIR',
    defaultProfile: '.pi', targetSubdir: ['extensions', PI_EXTENSION_DIR], backupName: PI_BACKUP_DIR_NAME, managedBy: MANAGED_BY,
  },
  'pi-web': {
    id: 'pi-web', family: 'pi', label: 'Pi-Web', binaries: ['pi-web'], envProfile: 'PI_CODING_AGENT_DIR',
    defaultProfile: '.pi', targetSubdir: ['extensions', PI_EXTENSION_DIR], backupName: PI_BACKUP_DIR_NAME, managedBy: MANAGED_BY,
  },
  'minimax-code': {
    id: 'minimax-code', family: 'minimax', label: 'MiniMax Code CLI', binaries: ['minimax', 'minimax-code', 'mcode'], envProfile: 'MINIMAX_HOME',
    defaultProfile: '.minimax', targetSubdir: ['plugins', MINIMAX_PLUGIN_DIR], backupName: MINIMAX_BACKUP_DIR_NAME, managedBy: MANAGED_BY_MINIMAX,
  },
});

export const PI_FAMILY_HOSTS = Object.freeze(['pi', 'pi-web']);

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sha256FileOrNull(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function safeLstat(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

const PI_SKILL_OWNER_FILE = '.deepstack-owned.json';

function isOwnedPiSkillDir(dir) {
  const owner = readJsonOrNull(path.join(dir, PI_SKILL_OWNER_FILE));
  return owner?.managedBy === MANAGED_BY;
}

/** Deterministic content digest of a skill directory (owner metadata excluded). */
function sha256DirectoryOrNull(dir) {
  const files = [];
  const walk = (current, rel) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === PI_SKILL_OWNER_FILE) continue;
      const full = path.join(current, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { files.push(`l:${nextRel}`); continue; }
      if (entry.isDirectory()) { walk(full, nextRel); continue; }
      if (entry.isFile()) {
        const sha = sha256FileOrNull(full);
        if (!sha) return;
        files.push(`f:${nextRel}:${sha}`);
      }
    }
  };
  walk(dir, '');
  return files.length > 0 ? crypto.createHash('sha256').update(files.join('\n')).digest('hex') : null;
}

function isExecutable(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binary, searchPath) {
  const dirs = String(searchPath || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function specFor(host) {
  return Object.hasOwn(HOST_SPECS, host) ? HOST_SPECS[host] : null;
}

export function detectHosts({ env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || null;
  const searchPath = env.PATH || '';
  const hosts = [];
  for (const spec of Object.values(HOST_SPECS)) {
    let binaryPath = null;
    let binaryName = null;
    for (const binary of spec.binaries) {
      const found = findOnPath(binary, searchPath);
      if (found) { binaryPath = found; binaryName = binary; break; }
    }
    const envProfile = env[spec.envProfile] ? path.resolve(env[spec.envProfile]) : null;
    const defaultProfile = home ? path.join(home, spec.defaultProfile) : null;
    const profilePath = envProfile || defaultProfile;
    const profileExists = Boolean(profilePath && safeLstat(profilePath)?.isDirectory());
    hosts.push({
      id: spec.id,
      family: spec.family,
      label: spec.label,
      detected: Boolean(binaryPath) || profileExists,
      binary: binaryName,
      binaryPath,
      binarySource: binaryPath ? 'PATH' : null,
      profile: {
        path: profilePath,
        exists: profileExists,
        source: envProfile ? 'env' : (defaultProfile ? 'default' : null),
        envVar: spec.envProfile,
      },
      installSupportedInR1: spec.family === 'pi',
      installSupported: true,
    });
  }
  return {
    ok: true,
    command: 'detect',
    standalone: true,
    externalAccountsRequired: false,
    hosts,
  };
}

export function hostFamilyFor(host) {
  return Object.hasOwn(HOST_SPECS, host) ? HOST_SPECS[host].family : null;
}

export function validateAgentDir(agentDir) {
  if (typeof agentDir !== 'string' || !agentDir.trim()) return { ok: false, reason: 'agent-dir-required' };
  // Explicitly supplied paths are honored; this module never auto-selects ~/.pi or ~/.minimax.
  return { ok: true, agentDir: path.resolve(agentDir.trim()) };
}

export function targetDirFor(host, agentDir) {
  const spec = specFor(host);
  if (!spec) return null;
  return path.join(agentDir, ...spec.targetSubdir);
}

export function backupDirFor(host, agentDir) {
  const spec = specFor(host);
  if (!spec) return null;
  // Keep backups outside host-scanned plugin/extension directories: MCode scans
  // <agentDir>/plugins/* including hidden dirs and would load the backup manifest.
  return path.join(agentDir, spec.backupName);
}

export function isMinimaxUserProfilePath(agentDir, { home = process.env.HOME || process.env.USERPROFILE || '' } = {}) {
  if (!agentDir || !home) return false;
  const root = path.resolve(home, '.minimax');
  const resolved = path.resolve(agentDir);
  return resolved === root || resolved.startsWith(root + path.sep);
}

function readSourceVersions(sourceRoot) {
  const extPkg = readJsonOrNull(path.join(sourceRoot, 'extensions', 'deepstack-pi', 'package.json'));
  const corePkg = readJsonOrNull(path.join(sourceRoot, 'package.json'));
  const templateManifest = readJsonOrNull(path.join(sourceRoot, 'adapters', 'minimax-code', 'deepstack-console', '.minimax-plugin', 'plugin.json'));
  return {
    extVersion: typeof extPkg?.version === 'string' ? extPkg.version : null,
    coreVersion: typeof corePkg?.version === 'string' ? corePkg.version : null,
    minimaxTemplateVersion: typeof templateManifest?.version === 'string' ? templateManifest.version : null,
  };
}

export function sourceVersionsFor(sourceRoot) {
  const versions = readSourceVersions(path.resolve(sourceRoot));
  return { extVersion: versions.extVersion, coreVersion: versions.coreVersion, minimaxTemplateVersion: versions.minimaxTemplateVersion };
}

function readManagedMarker(targetDir, expectedManagedBy) {
  const marker = readJsonOrNull(path.join(targetDir, MANAGED_MARKER));
  return marker?.managedBy === expectedManagedBy ? marker : null;
}

function dirKind(targetDir, expectedManagedBy) {
  const stat = safeLstat(targetDir);
  if (!stat) return { exists: false, state: 'absent', marker: null };
  if (stat.isSymbolicLink()) return { exists: true, state: 'symlink', marker: null };
  if (!stat.isDirectory()) return { exists: true, state: 'not-directory', marker: null };
  const marker = readManagedMarker(targetDir, expectedManagedBy);
  return { exists: true, state: marker ? 'managed' : 'unmanaged', marker };
}

function targetStateInfo(host, agentDir) {
  const spec = specFor(host);
  const targetDir = targetDirFor(host, agentDir);
  const backupDir = backupDirFor(host, agentDir);
  const target = dirKind(targetDir, spec.managedBy);
  const backup = dirKind(backupDir, spec.managedBy);
  return {
    targetDir,
    backupDir,
    targetState: target.state,
    targetExists: target.exists,
    marker: target.marker,
    backupState: backup.state,
    backupExists: backup.exists,
    backupMarker: backup.marker,
  };
}

function piSourceChecks(sourceRoot, versions) {
  const blockers = [];
  const preconditions = [];
  const sourceEntry = path.join(sourceRoot, 'extensions', 'deepstack-pi', 'index.js');
  const coreEntry = path.join(sourceRoot, 'scripts', 'governance-batch.mjs');
  if (!versions.extVersion || !versions.coreVersion) blockers.push('source-version-missing');
  else if (versions.extVersion !== versions.coreVersion) blockers.push(`version-mismatch:${versions.extVersion}!=${versions.coreVersion}`);
  else preconditions.push(`version:${versions.coreVersion}`);
  if (!fs.existsSync(sourceEntry)) blockers.push('source-entry-missing');
  if (!fs.existsSync(coreEntry)) blockers.push('core-scripts-missing');
  return { blockers, preconditions };
}

function piAgentResourceBlockers(sourceRoot, agentDir, force, marker = null) {
  const blockers = [];
  if (force) return blockers;
  const prevFiles = Array.isArray(marker?.agentResources?.files) ? marker.agentResources.files : [];
  const prevFileSha = new Map(prevFiles.filter((item) => item && typeof item.rel === 'string')
    .map((item) => [item.rel, typeof item.sha256 === 'string' ? item.sha256 : null]));
  const srcSkills = path.join(sourceRoot, 'skills');
  if (fs.existsSync(srcSkills)) {
    for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
      if (!entry.isDirectory() || !fs.existsSync(path.join(srcSkills, entry.name, 'SKILL.md'))) continue;
      const dest = path.join(agentDir, 'skills', entry.name);
      const st = safeLstat(dest);
      if (!st) continue;
      if (!st.isDirectory() || !isOwnedPiSkillDir(dest)) blockers.push(`unmanaged-skill:${entry.name}`);
    }
  }
  for (const rel of [...SKILL_DOC_CLOSURE, 'evals/hosts.json', 'evals/goal-adapters.json']) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(agentDir, rel);
    const st = safeLstat(dest);
    if (!st) continue;
    const currentSha = st.isFile() ? sha256FileOrNull(dest) : null;
    const sameSource = Boolean(currentSha) && currentSha === sha256FileOrNull(src);
    // A file from the previously managed install is safe to replace during upgrade; a locally
    // modified or unmanaged file still requires --force.
    const managedPrevious = Boolean(currentSha) && prevFileSha.has(rel) && prevFileSha.get(rel) === currentSha;
    if (!sameSource && !managedPrevious) blockers.push(`unmanaged-agent-resource:${rel}`);
  }
  return blockers;
}

function minimaxSourceChecks(sourceRoot, versions) {
  const blockers = [];
  const preconditions = [];
  const rootVersion = versions.coreVersion;
  const templateVersion = versions.minimaxTemplateVersion;
  if (!rootVersion) blockers.push('source-version-missing');
  else preconditions.push(`version:${rootVersion}`);
  if (!templateVersion) blockers.push('minimax-template-version-missing');
  else if (rootVersion && templateVersion !== rootVersion) blockers.push(`version-mismatch:${templateVersion}!=${rootVersion}`);
  for (const rel of [
    ['adapters', 'minimax-code', 'stage-package.mjs'],
    ['adapters', 'minimax-code', 'deepstack-console', 'package.json'],
    ['adapters', 'minimax-code', 'deepstack-console', '.minimax-plugin', 'plugin.json'],
    ['adapters', 'mcp-bridge', 'mcp-stdio-server.mjs'],
    ['adapters', 'mcp-bridge', 'sdk-client.mjs'],
    ['lib', 'agent-bridge.mjs'],
    ['evals', 'hosts.json'],
    ['evals', 'goal-adapters.json'],
    ...SKILL_DOC_CLOSURE.map((rel) => rel.split('/')),
  ]) {
    if (!fs.existsSync(path.join(sourceRoot, ...rel))) blockers.push(`minimax-source-missing:${rel.join('/')}`);
  }
  const skillsDir = path.join(sourceRoot, 'skills');
  if (!fs.existsSync(skillsDir)) blockers.push('minimax-source-missing:skills');
  else {
    const skillCount = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))).length;
    if (skillCount === 0) blockers.push('minimax-skills-empty');
    else preconditions.push(`skills:${skillCount}`);
  }
  return { blockers, preconditions };
}

const TXN_FILE = '.deepstack-installer.txn.json';
const EVENT_FILE_RE = /^([0-9]+)\.(dispatched|claimed|suspended|resumed|terminal|transfer|verified|reviewed|escalated)\.json$/;

/**
 * Read-only repository readiness guard for mutating installer operations: writer lease, active
 * writer ops, pending task locks and unfinished/corrupt envelopes. Never touches repo state.
 */
export function inspectRepoReadiness(repo) {
  if (!repo) {
    return { checked: false, safeToMutate: false, blockers: ['repo-not-checked'], writerStatus: null, pendingTaskLocks: [], pendingTasks: [] };
  }
  const resolvedRepo = path.resolve(repo);
  const blockers = [];
  let dsDir = null;
  try {
    dsDir = resolveCommonDeepstackDir(resolvedRepo);
  } catch (error) {
    const message = error?.message || String(error);
    blockers.push(message === 'not-a-git-repository' ? 'repo-not-a-git-repository' : `repo-unverified:${message}`);
  }
  let writerStatus = null;
  const pendingTaskLocks = [];
  const pendingTasks = [];
  if (dsDir) {
    writerStatus = inspectWriter(resolvedRepo);
    if (writerStatus.status === 'LOCKED') blockers.push('writer-locked');
    else if (writerStatus.status === 'EMPTY') blockers.push('writer-lease-empty');
    else if (writerStatus.status === 'CORRUPT') blockers.push('writer-lease-corrupt');
    else if (writerStatus.status !== 'UNLOCKED') blockers.push('writer-status-unverified');
    if (writerStatus.held === true) blockers.push('writer-held');
    if ((writerStatus.activeOps ?? 0) > 0) blockers.push('writer-active-ops');
    const envelopesDir = path.join(dsDir, 'envelopes');
    let entries = null;
    try { entries = fs.readdirSync(envelopesDir, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') blockers.push('envelopes-inspect-failed'); }
    if (entries) {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskId = entry.name;
        const taskDir = path.join(envelopesDir, taskId);
        try { fs.lstatSync(path.join(taskDir, '.tx.lock')); pendingTaskLocks.push(taskId); }
        catch (error) { if (error.code !== 'ENOENT') blockers.push('envelopes-inspect-failed'); }
        let files;
        try { files = fs.readdirSync(taskDir); } catch { pendingTasks.push(taskId); continue; }
        let maxAttempt = -1;
        const classesAtMax = new Set();
        let corrupt = false;
        for (const fileName of files) {
          const match = fileName.match(EVENT_FILE_RE);
          if (!match) continue;
          const attempt = Number.parseInt(match[1], 10);
          try { JSON.parse(fs.readFileSync(path.join(taskDir, fileName), 'utf8')); } catch { corrupt = true; }
          if (attempt > maxAttempt) { maxAttempt = attempt; classesAtMax.clear(); classesAtMax.add(match[2]); }
          else if (attempt === maxAttempt) classesAtMax.add(match[2]);
        }
        if (corrupt || maxAttempt < 0 || (!classesAtMax.has('terminal') && !classesAtMax.has('escalated'))) pendingTasks.push(taskId);
      }
    }
  }
  if (pendingTaskLocks.length > 0) blockers.push('pending-task-locks');
  if (pendingTasks.length > 0) blockers.push('pending-tasks');
  const uniqueBlockers = [...new Set(blockers)];
  return {
    checked: true,
    repo: resolvedRepo,
    safeToMutate: uniqueBlockers.length === 0,
    blockers: uniqueBlockers,
    writerStatus,
    pendingTaskLocks,
    pendingTasks,
  };
}

export function buildInstallPlan({
  host,
  agentDir,
  sourceRoot,
  mode = 'dev-link',
  force = false,
  allowUserProfile = false,
} = {}) {
  const spec = specFor(host);
  if (!spec) {
    return { ok: false, planVersion: INSTALLER_PLAN_VERSION, action: 'plan', status: 'INVALID', blockers: ['unknown-host'], host };
  }
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) {
    return { ok: false, planVersion: INSTALLER_PLAN_VERSION, action: 'plan', status: 'INVALID', blockers: [dirCheck.reason], host };
  }
  if (mode !== 'dev-link' && mode !== 'pinned') {
    return { ok: false, planVersion: INSTALLER_PLAN_VERSION, action: 'plan', status: 'INVALID', blockers: ['invalid-install-mode'], host };
  }
  const resolvedSource = path.resolve(sourceRoot || '.');
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const versions = readSourceVersions(resolvedSource);
  const checks = spec.family === 'pi'
    ? piSourceChecks(resolvedSource, versions)
    : minimaxSourceChecks(resolvedSource, versions);
  const blockers = [...checks.blockers];
  const preconditions = [...checks.preconditions];

  if (info.targetState === 'symlink' && !force) blockers.push('symlinked-target');
  if (info.targetState === 'not-directory' && !force) blockers.push('non-directory-target');
  if (info.targetState === 'unmanaged' && !force) blockers.push('unmanaged-target');
  if (info.targetState === 'unmanaged') preconditions.push('force-required-to-replace-unmanaged-target');
  // Never overwrite an existing managed install in place (no backup/readiness); upgrades own that path.
  if (info.targetState === 'managed') blockers.push('managed-target-use-upgrade');
  if (spec.id === 'minimax-code' && isMinimaxUserProfilePath(dirCheck.agentDir) && !allowUserProfile) {
    blockers.push('user-profile-opt-in-required');
  }
  if (spec.family === 'pi') {
    blockers.push(...piAgentResourceBlockers(resolvedSource, dirCheck.agentDir, force, info.marker));
  }

  let gitInfo = null;
  if (mode === 'pinned') {
    gitInfo = inspectSourceGit(resolvedSource);
    if (gitInfo.status === 'UNKNOWN') blockers.push(`pinned-source-git-unknown:${gitInfo.reason}`);
    else if (gitInfo.status === 'GIT' && (gitInfo.dirty || gitInfo.branch)) blockers.push('pinned-requires-immutable-source');
  }

  const replaceAction = info.targetState === 'managed' || info.targetState === 'unmanaged' ? 'replace-target' : 'create-target';
  const steps = spec.family === 'pi'
    ? [
      { action: 'ensure-dir', path: path.dirname(info.targetDir) },
      { action: replaceAction, path: info.targetDir },
      { action: 'write-package', path: path.join(info.targetDir, 'package.json') },
      { action: 'write-loader-entry', path: path.join(info.targetDir, 'index.js') },
      { action: 'stage-skills-closure', path: path.join(info.targetDir, 'skills') },
      ...(mode === 'pinned' ? [{ action: 'write-build-manifest', path: path.join(info.targetDir, 'build-manifest.json') }] : []),
      { action: 'write-marker', path: path.join(info.targetDir, MANAGED_MARKER) },
    ]
    : [
      { action: 'ensure-dir', path: path.dirname(info.targetDir) },
      { action: replaceAction, path: info.targetDir },
      { action: 'stage-minimax-package', path: info.targetDir },
      { action: 'write-marker', path: path.join(info.targetDir, MANAGED_MARKER) },
    ];

  const ok = blockers.length === 0;
  return {
    planVersion: INSTALLER_PLAN_VERSION,
    action: 'plan',
    ok,
    status: ok ? 'PLAN_READY' : 'BLOCKED',
    host: spec.id,
    hostFamily: spec.family,
    hostLabel: spec.label,
    agentDir: dirCheck.agentDir,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    sourceRoot: resolvedSource,
    mode,
    force: Boolean(force),
    allowUserProfile: Boolean(allowUserProfile),
    version: spec.family === 'pi' ? versions.extVersion : versions.minimaxTemplateVersion,
    coreVersion: versions.coreVersion,
    targetState: info.targetState,
    targetExists: info.targetExists,
    managed: Boolean(info.marker),
    blockers,
    preconditions,
    gitStatus: gitInfo ? gitInfo.status : null,
    sharedProfile: spec.family === 'pi'
      ? { family: 'pi', dedup: 'pi-family-single-profile', hosts: [...PI_FAMILY_HOSTS], appliesTo: [...PI_FAMILY_HOSTS] }
      : { family: 'minimax', dedup: 'minimax-single-plugin-target', hosts: ['minimax-code'], appliesTo: ['minimax-code'] },
    ownership: {
      managedBy: spec.managedBy,
      markerFile: path.join(info.targetDir, MANAGED_MARKER),
      replacesOnlyManagedTarget: true,
    },
    steps,
    rollback: {
      action: 'uninstall-safe-rollback',
      requiresRepoReadinessCheck: spec.family === 'pi',
      forceRemoveNeverDeletesLocks: true,
      backupDir: info.backupDir,
    },
    dryRun: true,
    requiresApply: true,
  };
}

export function buildUpgradePlan({
  host,
  agentDir,
  sourceRoot,
  mode = 'dev-link',
  force = false,
  allowUserProfile = false,
  repo = null,
} = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, action: 'upgrade', status: 'INVALID', blockers: ['unknown-host'], host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'upgrade', status: 'INVALID', blockers: [dirCheck.reason], host };
  const resolvedSource = path.resolve(sourceRoot || '.');
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const install = buildInstallPlan({ host, agentDir: dirCheck.agentDir, sourceRoot: resolvedSource, mode, force: force === true, allowUserProfile });
  const targetBlockers = new Set(['unmanaged-target', 'symlinked-target', 'non-directory-target', 'force-required-to-replace-unmanaged-target', 'managed-target-use-upgrade']);
  const blockers = install.blockers.filter((item) => !targetBlockers.has(item));
  if (info.targetState === 'absent') blockers.push('not-installed');
  else if (info.targetState !== 'managed') blockers.push(info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target'));
  if (info.backupExists && info.backupState !== 'managed') blockers.push('backup-target-unmanaged');
  const repoReadiness = inspectRepoReadiness(repo);
  blockers.push(...repoReadiness.blockers);
  const ok = blockers.length === 0;
  const installSteps = install.steps.filter((step) => step.action !== 'ensure-dir');
  return {
    planVersion: INSTALLER_PLAN_VERSION,
    action: 'upgrade',
    ok,
    status: ok ? 'PLAN_READY' : 'BLOCKED',
    host: spec.id,
    hostFamily: spec.family,
    hostLabel: spec.label,
    agentDir: dirCheck.agentDir,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    sourceRoot: resolvedSource,
    mode,
    force: Boolean(force),
    allowUserProfile: Boolean(allowUserProfile),
    fromVersion: info.marker?.version ?? null,
    version: install.version ?? null,
    coreVersion: install.coreVersion ?? null,
    targetState: info.targetState,
    backupState: info.backupState,
    repo: repo ? path.resolve(repo) : null,
    repoReadiness,
    blockers,
    preconditions: install.preconditions,
    steps: [
      { action: 'backup-target', from: info.targetDir, to: info.backupDir },
      ...installSteps,
    ],
    dryRun: true,
    requiresApply: true,
  };
}

export function buildRollbackPlan({ host, agentDir, force = false, repo = null } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, action: 'rollback', status: 'INVALID', blockers: ['unknown-host'], host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'rollback', status: 'INVALID', blockers: [dirCheck.reason], host };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const blockers = [];
  if (info.targetState === 'absent') blockers.push('not-installed');
  else if (info.targetState !== 'managed') blockers.push(info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target'));
  if (!info.backupExists) blockers.push('no-rollback-backup');
  else if (info.backupState !== 'managed') blockers.push('backup-unmanaged');
  const agentResourceBlockers = rollbackAgentResourceConflicts(spec, dirCheck.agentDir, info);
  if (!force) blockers.push(...agentResourceBlockers);
  const repoReadiness = inspectRepoReadiness(repo);
  blockers.push(...repoReadiness.blockers);
  const ok = blockers.length === 0;
  return {
    planVersion: INSTALLER_PLAN_VERSION,
    action: 'rollback',
    ok,
    status: ok ? 'PLAN_READY' : 'BLOCKED',
    host: spec.id,
    hostFamily: spec.family,
    hostLabel: spec.label,
    agentDir: dirCheck.agentDir,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    currentVersion: info.marker?.version ?? null,
    restoreVersion: info.backupMarker?.version ?? null,
    targetState: info.targetState,
    backupState: info.backupState,
    force: Boolean(force),
    repo: repo ? path.resolve(repo) : null,
    repoReadiness,
    agentResourceBlockers,
    blockers,
    steps: ok ? [
      { action: 'restore-backup', from: info.backupDir, to: info.targetDir },
      ...(spec.family === 'pi' ? [{ action: 'restore-agent-resources', path: path.join(dirCheck.agentDir, 'skills'), force: Boolean(force) }] : []),
    ] : [],
    dryRun: true,
    requiresApply: true,
  };
}

export function buildUninstallPlan({ host, agentDir, forceRemove = false, force = false, repo = null } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, action: 'uninstall', status: 'INVALID', blockers: ['unknown-host'], host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'uninstall', status: 'INVALID', blockers: [dirCheck.reason], host };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const base = {
    planVersion: INSTALLER_PLAN_VERSION,
    action: 'uninstall',
    host: spec.id,
    hostFamily: spec.family,
    hostLabel: spec.label,
    agentDir: dirCheck.agentDir,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    forceRemove: Boolean(forceRemove),
    force: Boolean(force),
    targetState: info.targetState,
    uninstallMode: spec.family === 'pi' ? (forceRemove ? 'force-remove' : 'safe-rollback') : (forceRemove ? 'force-remove' : 'owned-removal'),
    requiresRepoReadinessCheck: !forceRemove,
    locksUntouched: true,
    dryRun: true,
    requiresApply: true,
  };
  if (info.targetState === 'absent') {
    return { ...base, ok: true, status: 'NOT_INSTALLED', blockers: [], steps: [] };
  }
  const blockers = [];
  if (info.targetState !== 'managed' && !force) {
    blockers.push(info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target'));
  }
  const repoReadiness = forceRemove ? null : inspectRepoReadiness(repo);
  if (repoReadiness) blockers.push(...repoReadiness.blockers);
  const ok = blockers.length === 0;
  return {
    ...base,
    repo: repo ? path.resolve(repo) : null,
    repoReadiness,
    ok,
    status: ok ? 'PLAN_READY' : 'BLOCKED',
    blockers,
    steps: ok ? [{ action: 'remove-target', path: info.targetDir }] : [],
  };
}

function isSafeSkillName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

function isSafeResourceRel(rel) {
  return typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
}

function agentResourceBackupDirFor(spec, agentDir) {
  if (!spec || spec.family !== 'pi') return null;
  return path.join(agentDir, `${spec.backupName}.agent-resources`);
}

function uniqueScratchPath(agentDir, prefix) {
  return path.join(agentDir, prefix + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
}

function makeTreeDeletable(targetPath) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch { return; }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  try { fs.chmodSync(targetPath, 0o700); } catch { /* best effort */ }
  let entries = [];
  try { entries = fs.readdirSync(targetPath, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) makeTreeDeletable(path.join(targetPath, entry.name));
}

function removeTree(targetPath) {
  makeTreeDeletable(targetPath);
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function readTxn(agentDir) {
  return readJsonOrNull(path.join(agentDir, TXN_FILE));
}

function writeTxn(agentDir, txn) {
  fs.mkdirSync(agentDir, { recursive: true });
  const file = path.join(agentDir, TXN_FILE);
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(txn, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function clearTxn(agentDir) {
  try { fs.rmSync(path.join(agentDir, TXN_FILE), { force: true }); } catch { /* best effort */ }
}

function sweepBackupScratch(agentDir, backupDir, { restorePrevious = false } = {}) {
  if (!backupDir) return { ok: true };
  const base = path.basename(backupDir);
  let entries = [];
  try { entries = fs.readdirSync(agentDir); } catch { return { ok: true }; }
  const oldCandidates = entries.filter((name) => name.startsWith(base + '.old-')).sort();
  let restoredOld = null;
  if (restorePrevious && oldCandidates.length > 0) {
    // Crash during backup swap: the uncommitted new backup must be discarded and the previous rollback slot restored.
    if (safeLstat(backupDir)) {
      try { removeTree(backupDir); } catch { return { ok: false }; }
    }
    try { fs.renameSync(path.join(agentDir, oldCandidates[0]), backupDir); restoredOld = oldCandidates[0]; }
    catch { return { ok: false }; }
  } else if (oldCandidates.length > 0 && !safeLstat(backupDir)) {
    restoredOld = oldCandidates.shift();
    try { fs.renameSync(path.join(agentDir, restoredOld), backupDir); } catch { restoredOld = null; }
  }
  for (const name of entries) {
    if (name.startsWith(base + '.staging-')) {
      try { removeTree(path.join(agentDir, name)); } catch { /* residual swept later */ }
    } else if (name.startsWith(base + '.old-') && name !== restoredOld) {
      try { removeTree(path.join(agentDir, name)); } catch { /* residual swept later */ }
    }
  }
  return { ok: true };
}

function buildAgentResourceBackupStaging(spec, agentDir, marker, stagingDir) {
  removeTree(stagingDir);
  const resources = marker?.agentResources;
  if (!resources) return { staged: false, copiedSkills: 0, copiedFiles: 0 };
  fs.mkdirSync(stagingDir, { recursive: true });
  const presentSkills = [];
  for (const name of Array.isArray(resources.skills) ? resources.skills : []) {
    if (!isSafeSkillName(name)) continue;
    const src = path.join(agentDir, 'skills', name);
    if (!safeLstat(src)?.isDirectory()) continue;
    fs.cpSync(src, path.join(stagingDir, 'skills', name), { recursive: true });
    presentSkills.push(name);
  }
  const presentFiles = [];
  for (const item of Array.isArray(resources.files) ? resources.files : []) {
    if (!item || !isSafeResourceRel(item.rel)) continue;
    const src = path.join(agentDir, item.rel);
    if (!safeLstat(src)?.isFile()) continue;
    const dest = path.join(stagingDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    presentFiles.push(item.rel);
  }
  fs.writeFileSync(path.join(stagingDir, 'resources.json'), JSON.stringify({
    schema: 1,
    skills: Array.isArray(resources.skills) ? resources.skills : [],
    files: Array.isArray(resources.files) ? resources.files : [],
    present: { skills: presentSkills, files: presentFiles },
    copiedSkills: presentSkills.length,
    copiedFiles: presentFiles.length,
  }, null, 2) + '\n', 'utf8');
  return { staged: true, copiedSkills: presentSkills.length, copiedFiles: presentFiles.length };
}

function describeBackupResources(spec, agentDir, backupMarker) {
  const backupAgentDir = agentResourceBackupDirFor(spec, agentDir);
  const resJson = backupAgentDir ? readJsonOrNull(path.join(backupAgentDir, 'resources.json')) : null;
  const resources = resJson || backupMarker?.agentResources || null;
  if (!resources) return null;
  const skills = Array.isArray(resources.skills) ? resources.skills.filter(isSafeSkillName) : [];
  const files = Array.isArray(resources.files) ? resources.files.filter((item) => item && isSafeResourceRel(item.rel)) : [];
  let presentSkills;
  let presentFiles;
  if (resJson?.present && Array.isArray(resJson.present.skills) && Array.isArray(resJson.present.files)) {
    const presentSkillSet = new Set(resJson.present.skills);
    const presentFileSet = new Set(resJson.present.files);
    presentSkills = skills.filter((name) => presentSkillSet.has(name));
    presentFiles = files.filter((item) => presentFileSet.has(item.rel));
  } else {
    presentSkills = skills;
    presentFiles = files;
  }
  const missing = [];
  if (presentSkills.length > 0 || presentFiles.length > 0) {
    if (!backupAgentDir || !safeLstat(backupAgentDir)?.isDirectory()) {
      missing.push('backup-agent-resources-dir');
    } else {
      const skillDigests = backupMarker?.agentResources?.skillDigests && typeof backupMarker.agentResources.skillDigests === 'object'
        ? backupMarker.agentResources.skillDigests
        : {};
      for (const name of presentSkills) {
        const dir = path.join(backupAgentDir, 'skills', name);
        if (!safeLstat(dir)?.isDirectory()) { missing.push('skills/' + name); continue; }
        const expectedDigest = skillDigests[name];
        if (typeof expectedDigest === 'string' && sha256DirectoryOrNull(dir) !== expectedDigest) missing.push('skills/' + name);
      }
      for (const item of presentFiles) {
        const payloadFile = path.join(backupAgentDir, ...item.rel.split('/'));
        if (!safeLstat(payloadFile)?.isFile()) { missing.push(item.rel); continue; }
        if (typeof item.sha256 === 'string' && sha256FileOrNull(payloadFile) !== item.sha256) missing.push(item.rel);
      }
    }
  }
  return { backupAgentDir, presentSkills, presentFiles, allSkills: skills, allFiles: files, missing };
}

function moveResourceAside(agentDir, txn, rel) {
  if (!txn.movedResources.includes(rel)) {
    txn.movedResources.push(rel);
    writeTxn(agentDir, txn);
  }
  const dest = path.join(agentDir, ...rel.split('/'));
  const st = safeLstat(dest);
  if (!st) return false;
  const aside = path.join(txn.asideResourcesDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(aside), { recursive: true });
  try {
    fs.renameSync(dest, aside);
  } catch (error) {
    if ((error.code === 'EACCES' || error.code === 'EPERM') && st.isDirectory()) {
      let parentWritable = false;
      try { fs.accessSync(path.dirname(dest), fs.constants.W_OK); parentWritable = true; } catch { /* parent read-only */ }
      if (!parentWritable) throw error;
      const originalMode = st.mode & 0o777;
      fs.chmodSync(dest, originalMode | 0o700);
      try {
        fs.renameSync(dest, aside);
      } catch (retryError) {
        try { fs.chmodSync(dest, originalMode); } catch { /* best effort */ }
        throw retryError;
      }
      txn.chmodRestores = txn.chmodRestores || {};
      txn.chmodRestores[rel] = originalMode;
      writeTxn(agentDir, txn);
      return true;
    }
    throw error;
  }
  return true;
}

function revertRollbackTransaction(agentDir, txn) {
  const errors = [];
  for (const rel of [...(txn.placedResources || [])].reverse()) {
    const dest = path.join(agentDir, ...String(rel).split('/'));
    try { if (safeLstat(dest)) removeTree(dest); }
    catch (error) { errors.push('remove-placed:' + rel + ':' + (error.code || error.message)); }
  }
  for (const tmp of [...(txn.stagedPaths || [])].reverse()) {
    try { if (tmp && safeLstat(tmp)) removeTree(tmp); }
    catch (error) { errors.push('remove-staged:' + (error.code || error.message)); }
  }
  for (const rel of [...(txn.movedResources || [])].reverse()) {
    const aside = path.join(txn.asideResourcesDir, ...String(rel).split('/'));
    if (!safeLstat(aside)) continue;
    const dest = path.join(agentDir, ...String(rel).split('/'));
    try {
      if (safeLstat(dest)) throw Object.assign(new Error('destination-exists'), { code: 'EEXIST' });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(aside, dest);
      if (txn.chmodRestores && Object.hasOwn(txn.chmodRestores, rel)) {
        try { fs.chmodSync(dest, txn.chmodRestores[rel]); } catch { /* best effort */ }
      }
    } catch (error) { errors.push('restore-aside:' + rel + ':' + (error.code || error.message)); }
  }
  if (errors.length === 0 && txn.asideResourcesDir && safeLstat(txn.asideResourcesDir)) {
    const leftover = (txn.movedResources || []).some((rel) => safeLstat(path.join(txn.asideResourcesDir, ...String(rel).split('/'))));
    if (leftover) errors.push('aside-resources-unrestored');
    else { try { removeTree(txn.asideResourcesDir); } catch (error) { errors.push('remove-aside-resources:' + (error.code || error.message)); } }
  }
  try {
    const targetExists = Boolean(safeLstat(txn.targetDir));
    const backupExists = Boolean(safeLstat(txn.backupDir));
    const asideExists = Boolean(txn.asideDir && safeLstat(txn.asideDir));
    if (txn.op === 'uninstall') {
      if (asideExists && !targetExists) {
        fs.mkdirSync(path.dirname(txn.targetDir), { recursive: true });
        fs.renameSync(txn.asideDir, txn.targetDir);
      }
    } else if (targetExists && !backupExists) {
      fs.mkdirSync(path.dirname(txn.backupDir), { recursive: true });
      fs.renameSync(txn.targetDir, txn.backupDir);
      if (asideExists) fs.renameSync(txn.asideDir, txn.targetDir);
    } else if (!targetExists && asideExists) {
      fs.mkdirSync(path.dirname(txn.targetDir), { recursive: true });
      fs.renameSync(txn.asideDir, txn.targetDir);
    }
    if (txn.asideDir && safeLstat(txn.asideDir)) errors.push('target-aside-unresolved');
  } catch (error) { errors.push('restore-target:' + (error.code || error.message)); }
  return { ok: errors.length === 0, errors };
}

function cleanupCommittedTransaction(agentDir, txn, extraDirs = []) {
  const residuals = [];
  for (const tmp of txn.stagedPaths || []) {
    try { if (tmp && safeLstat(tmp)) removeTree(tmp); } catch { residuals.push(tmp); }
  }
  for (const dir of [txn.asideDir, txn.asideResourcesDir, ...extraDirs]) {
    if (!dir) continue;
    try { if (safeLstat(dir)) removeTree(dir); } catch { residuals.push(dir); }
  }
  if (residuals.length === 0) clearTxn(agentDir);
  return residuals;
}

function applyRollbackResourcesTransaction(agentDir, txn, { spec, currentResources, backupInfo, force }) {
  if (!backupInfo) return { restoredSkills: 0, restoredFiles: 0, removedSkills: [], removedFiles: [] };
  const restoredSkills = [];
  const restoredFiles = [];
  const removedSkills = [];
  const removedFiles = [];
  const backupSkillSet = new Set(backupInfo.presentSkills);
  const backupFileByRel = new Map(backupInfo.presentFiles.map((item) => [item.rel, item]));
  const currentSkillNames = new Set();
  for (const name of Array.isArray(currentResources?.skills) ? currentResources.skills : []) {
    if (isSafeSkillName(name)) currentSkillNames.add(name);
  }
  const skillsRoot = path.join(agentDir, 'skills');
  try {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isOwnedPiSkillDir(path.join(skillsRoot, entry.name))) currentSkillNames.add(entry.name);
    }
  } catch { /* missing skills dir */ }
  const moveRels = [];
  for (const name of currentSkillNames) {
    const dest = path.join(skillsRoot, name);
    if (!safeLstat(dest)) continue;
    if (!isOwnedPiSkillDir(dest) && !force) {
      throw Object.assign(new Error('unmanaged-skill'), { taggedReason: 'agent-resource-conflict:unmanaged-skill:' + name });
    }
    moveRels.push('skills/' + name);
  }
  const currentFileShas = new Map((Array.isArray(currentResources?.files) ? currentResources.files : [])
    .filter((item) => item && isSafeResourceRel(item.rel))
    .map((item) => [item.rel, typeof item.sha256 === 'string' ? item.sha256 : null]));
  const candidateFiles = new Set([...backupFileByRel.keys(), ...currentFileShas.keys()]);
  for (const rel of candidateFiles) {
    const dest = path.join(agentDir, ...rel.split('/'));
    const st = safeLstat(dest);
    if (!st) continue;
    const curSha = st.isFile() ? sha256FileOrNull(dest) : null;
    const backupItem = backupFileByRel.get(rel);
    if (backupItem && curSha && backupItem.sha256 && curSha === backupItem.sha256) continue;
    const ownedCurrent = Boolean(curSha && currentFileShas.has(rel) && currentFileShas.get(rel) === curSha);
    const willBeReplaced = Boolean(backupItem);
    if (!ownedCurrent && !willBeReplaced) continue;
    if (!ownedCurrent && willBeReplaced && !force) {
      throw Object.assign(new Error('unmanaged-resource'), { taggedReason: 'agent-resource-conflict:unmanaged-agent-resource:' + rel });
    }
    moveRels.push(rel);
  }
  for (const rel of moveRels) {
    const moved = moveResourceAside(agentDir, txn, rel);
    if (!moved) continue;
    if (rel.startsWith('skills/')) removedSkills.push(rel.slice('skills/'.length));
    else removedFiles.push(rel);
  }
  const placeOne = (rel, copyFn) => {
    if (!txn.placedResources.includes(rel)) {
      txn.placedResources.push(rel);
      writeTxn(agentDir, txn);
    }
    const dest = path.join(agentDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = path.join(path.dirname(dest), '.deepstack-restore-tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
    txn.stagedPaths = Array.isArray(txn.stagedPaths) ? txn.stagedPaths : [];
    txn.stagedPaths.push(tmp);
    writeTxn(agentDir, txn);
    copyFn(tmp);
    fs.renameSync(tmp, dest);
  };
  for (const name of backupInfo.presentSkills) {
    const src = path.join(backupInfo.backupAgentDir, 'skills', name);
    placeOne('skills/' + name, (tmp) => fs.cpSync(src, tmp, { recursive: true }));
    restoredSkills.push(name);
  }
  for (const item of backupInfo.presentFiles) {
    const src = path.join(backupInfo.backupAgentDir, ...item.rel.split('/'));
    placeOne(item.rel, (tmp) => fs.copyFileSync(src, tmp));
    restoredFiles.push(item.rel);
  }
  if (backupSkillSet.size === 0 && backupFileByRel.size === 0 && restoredSkills.length === 0 && restoredFiles.length === 0) {
    // nothing backed up; moved-aside owned resources are still cleaned on commit
  }
  return {
    restoredSkills: restoredSkills.length,
    restoredFiles: restoredFiles.length,
    removedSkills,
    removedFiles,
  };
}

function rollbackAgentResourceConflicts(spec, agentDir, info) {
  if (!spec || spec.family !== 'pi') return [];
  if (!info || info.targetState !== 'managed' || !info.backupExists || info.backupState !== 'managed') return [];
  const backupAgentDir = agentResourceBackupDirFor(spec, agentDir);
  const backupResources = (backupAgentDir ? readJsonOrNull(path.join(backupAgentDir, 'resources.json')) : null)
    || info.backupMarker?.agentResources
    || null;
  if (!backupResources) return [];
  const currentResources = info.marker?.agentResources || {};
  const currentFileSha = new Map((Array.isArray(currentResources.files) ? currentResources.files : [])
    .filter((item) => item && typeof item.rel === 'string')
    .map((item) => [item.rel, typeof item.sha256 === 'string' ? item.sha256 : null]));
  const conflicts = [];
  const currentSkillDigests = currentResources.skillDigests && typeof currentResources.skillDigests === 'object'
    ? currentResources.skillDigests
    : {};
  for (const name of Array.isArray(backupResources.skills) ? backupResources.skills : []) {
    if (!isSafeSkillName(name)) continue;
    const dest = path.join(agentDir, 'skills', name);
    const st = safeLstat(dest);
    if (!st) continue;
    if (!st.isDirectory() || !isOwnedPiSkillDir(dest)) {
      conflicts.push(`unmanaged-skill:${name}`);
      continue;
    }
    const expectedDigest = currentSkillDigests[name];
    if (typeof expectedDigest === 'string' && sha256DirectoryOrNull(dest) !== expectedDigest) {
      conflicts.push(`modified-agent-skill:${name}`);
    }
  }
  for (const item of Array.isArray(backupResources.files) ? backupResources.files : []) {
    if (!item || !isSafeResourceRel(item.rel)) continue;
    const dest = path.join(agentDir, item.rel);
    const st = safeLstat(dest);
    if (!st) continue;
    const curSha = st.isFile() ? sha256FileOrNull(dest) : null;
    const matchesBackup = Boolean(curSha) && item.sha256 && curSha === item.sha256;
    const matchesCurrent = Boolean(curSha) && currentFileSha.has(item.rel) && currentFileSha.get(item.rel) === curSha;
    if (!matchesBackup && !matchesCurrent) conflicts.push(`unmanaged-agent-resource:${item.rel}`);
  }
  return conflicts;
}

/** Copy the current managed target into the single-slot previous-install backup (atomic staging). */
export function createBackup({ host, agentDir, preservePrevious = false } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  if (info.targetState !== 'managed') {
    return { ok: false, reason: info.targetState === 'absent' ? 'not-installed' : (info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target')) };
  }
  if (info.backupExists && info.backupState !== 'managed') {
    return { ok: false, reason: info.backupState === 'symlink' ? 'backup-target-symlink' : (info.backupState === 'not-directory' ? 'backup-target-not-directory' : 'backup-target-unmanaged') };
  }
  const agentDirResolved = dirCheck.agentDir;
  const backupAgentDir = agentResourceBackupDirFor(spec, agentDirResolved);
  const targetStaging = uniqueScratchPath(agentDirResolved, path.basename(info.backupDir) + '.staging');
  const resStaging = backupAgentDir ? uniqueScratchPath(agentDirResolved, path.basename(backupAgentDir) + '.staging') : null;
  let agentResourceResult = { staged: false, copiedSkills: 0, copiedFiles: 0 };
  try {
    removeTree(targetStaging);
    fs.cpSync(info.targetDir, targetStaging, { recursive: true });
    if (resStaging) agentResourceResult = buildAgentResourceBackupStaging(spec, agentDirResolved, info.marker, resStaging);
  } catch {
    try { removeTree(targetStaging); } catch { /* ignore */ }
    if (resStaging) { try { removeTree(resStaging); } catch { /* ignore */ } }
    return { ok: false, reason: 'backup-copy-failed' };
  }
  const oldBackup = uniqueScratchPath(agentDirResolved, path.basename(info.backupDir) + '.old');
  const hadBackup = Boolean(safeLstat(info.backupDir));
  const oldRes = backupAgentDir ? uniqueScratchPath(agentDirResolved, path.basename(backupAgentDir) + '.old') : null;
  const hadRes = backupAgentDir ? Boolean(safeLstat(backupAgentDir)) : false;
  try {
    if (hadBackup) fs.renameSync(info.backupDir, oldBackup);
    fs.renameSync(targetStaging, info.backupDir);
  } catch {
    try {
      if (hadBackup && !safeLstat(info.backupDir) && safeLstat(oldBackup)) fs.renameSync(oldBackup, info.backupDir);
    } catch { /* preserved by caller recovery */ }
    try { removeTree(targetStaging); } catch { /* ignore */ }
    if (resStaging) { try { removeTree(resStaging); } catch { /* ignore */ } }
    return { ok: false, reason: 'backup-swap-failed' };
  }
  try {
    if (backupAgentDir) {
      if (hadRes) fs.renameSync(backupAgentDir, oldRes);
      if (agentResourceResult.staged) fs.renameSync(resStaging, backupAgentDir);
    }
  } catch {
    try {
      if (safeLstat(info.backupDir)) removeTree(info.backupDir);
      if (hadBackup && safeLstat(oldBackup)) fs.renameSync(oldBackup, info.backupDir);
      if (backupAgentDir && hadRes && !safeLstat(backupAgentDir) && safeLstat(oldRes)) fs.renameSync(oldRes, backupAgentDir);
    } catch { /* caller sees failure */ }
    if (resStaging) { try { removeTree(resStaging); } catch { /* ignore */ } }
    return { ok: false, reason: 'agent-resource-backup-failed' };
  }
  if (!preservePrevious) {
    if (hadBackup) { try { removeTree(oldBackup); } catch { /* stray old dir */ } }
    if (backupAgentDir && hadRes) { try { removeTree(oldRes); } catch { /* stray old dir */ } }
  }
  return {
    ok: true,
    backupDir: info.backupDir,
    version: info.marker?.version ?? null,
    agentResourcesBackedUp: agentResourceResult.staged === true,
    agentResourcesCopied: { skills: agentResourceResult.copiedSkills || 0, files: agentResourceResult.copiedFiles || 0 },
  };
}

/** Restore the previous-install backup into the target transactionally; recover on every failure path. */
export function restoreBackup({ host, agentDir, allowUnmanagedTarget = false, force = false } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const agentDirResolved = dirCheck.agentDir;
  const info = targetStateInfo(spec.id, agentDirResolved);
  if (info.targetState === 'symlink') return { ok: false, reason: 'symlinked-target' };
  if (info.targetState !== 'managed' && !allowUnmanagedTarget) {
    return { ok: false, reason: info.targetState === 'absent' ? 'not-installed' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target') };
  }
  if (!info.backupExists) return { ok: false, reason: 'no-rollback-backup' };
  if (info.backupState !== 'managed') return { ok: false, reason: 'backup-unmanaged' };
  if (!allowUnmanagedTarget && !force) {
    const conflicts = rollbackAgentResourceConflicts(spec, agentDirResolved, info);
    if (conflicts.length > 0) return { ok: false, reason: 'agent-resource-conflict', blockers: conflicts };
  }
  const currentResources = info.targetState === 'managed' ? (info.marker?.agentResources || null) : null;
  const backupInfo = spec.family === 'pi' ? describeBackupResources(spec, agentDirResolved, info.backupMarker) : null;
  if (backupInfo && backupInfo.missing.length > 0) {
    return { ok: false, reason: 'backup-resource-payload-missing:' + backupInfo.missing.join(','), blockers: backupInfo.missing };
  }
  const txn = {
    schema: 1,
    op: 'rollback',
    host: spec.id,
    agentDir: agentDirResolved,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    backupAgentDir: backupInfo?.backupAgentDir ?? null,
    allowUnmanagedTarget: Boolean(allowUnmanagedTarget),
    force: Boolean(force),
    asideDir: uniqueScratchPath(agentDirResolved, '.deepstack-installer.aside'),
    asideResourcesDir: uniqueScratchPath(agentDirResolved, '.deepstack-installer-res-aside'),
    movedResources: [],
    placedResources: [],
    stagedPaths: [],
    phase: 'start',
    startedAt: new Date().toISOString(),
  };
  try { writeTxn(agentDirResolved, txn); }
  catch { return { ok: false, reason: 'transaction-journal-failed' }; }
  let stats = null;
  try {
    if (info.targetState !== 'absent') {
      try { fs.renameSync(info.targetDir, txn.asideDir); }
      catch { throw Object.assign(new Error('restore-target-failed'), { taggedReason: 'restore-target-failed' }); }
      txn.phase = 'target-aside';
      writeTxn(agentDirResolved, txn);
    }
    try { fs.renameSync(info.backupDir, info.targetDir); }
    catch { throw Object.assign(new Error('restore-target-failed'), { taggedReason: 'restore-target-failed' }); }
    txn.phase = 'target-restored';
    writeTxn(agentDirResolved, txn);
    if (spec.family === 'pi' && backupInfo) {
      stats = applyRollbackResourcesTransaction(agentDirResolved, txn, {
        spec, currentResources, backupInfo, force: force || allowUnmanagedTarget,
      });
    }
    txn.phase = 'committed';
    writeTxn(agentDirResolved, txn);
  } catch (error) {
    const reason = error?.taggedReason || 'agent-resource-restore-failed';
    const detail = error?.message || String(error);
    const revert = revertRollbackTransaction(agentDirResolved, txn);
    if (revert.ok) {
      clearTxn(agentDirResolved);
      return { ok: false, reason, detail, recovered: true, targetDir: info.targetDir, backupDir: info.backupDir };
    }
    return {
      ok: false, reason, detail, recovered: false, recoveryPending: true, recoveryBlockers: revert.errors,
      targetDir: info.targetDir, backupDir: info.backupDir,
    };
  }
  const residuals = cleanupCommittedTransaction(agentDirResolved, txn, [backupInfo?.backupAgentDir]);
  return {
    ok: true,
    targetDir: info.targetDir,
    restoredVersion: info.backupMarker?.version ?? null,
    consumedBackup: true,
    agentResourcesRestored: Boolean(stats),
    agentResources: stats,
    ...(residuals.length > 0 ? { cleanupPending: true, cleanupResiduals: residuals } : {}),
  };
}

/** Begin an upgrade transaction: journal + atomic backup. Recovery restores the backup if interrupted. */
export function beginUpgradeTransaction({ host, agentDir } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const txn = {
    schema: 1,
    op: 'upgrade',
    phase: 'preparing',
    host: spec.id,
    agentDir: dirCheck.agentDir,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    backupAgentDir: agentResourceBackupDirFor(spec, dirCheck.agentDir),
    startedAt: new Date().toISOString(),
  };
  try { writeTxn(dirCheck.agentDir, txn); }
  catch { return { ok: false, reason: 'transaction-journal-failed' }; }
  const backup = createBackup({ host, agentDir: dirCheck.agentDir, preservePrevious: true });
  if (!backup.ok) {
    clearTxn(dirCheck.agentDir);
    return { ok: false, reason: backup.reason, backup };
  }
  txn.phase = 'backup-ready';
  let journalReady = false;
  try { writeTxn(dirCheck.agentDir, txn); journalReady = true; } catch { /* preparing journal recovery keeps target untouched */ }
  if (journalReady) {
    // The backup is now committed; drop the previous slot only after the journal proves backup-ready.
    let names = [];
    try { names = fs.readdirSync(dirCheck.agentDir); } catch { names = []; }
    for (const dir of [txn.backupDir, txn.backupAgentDir]) {
      if (!dir) continue;
      const base = path.basename(dir);
      for (const name of names) {
        if (name.startsWith(base + '.old-') || name.startsWith(base + '.staging-')) {
          try { removeTree(path.join(dirCheck.agentDir, name)); } catch { /* best effort */ }
        }
      }
    }
  }
  return { ok: true, backup, transaction: txn };
}

/** Mark an upgrade transaction committed and drop the journal (backup stays as the rollback slot). */
export function markUpgradeCommitted({ host, agentDir } = {}) {
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return false;
  const txn = readTxn(dirCheck.agentDir);
  if (!txn || txn.op !== 'upgrade') return true;
  txn.phase = 'committed';
  try { writeTxn(dirCheck.agentDir, txn); } catch { return false; }
  clearTxn(dirCheck.agentDir);
  return true;
}

/** Recover an interrupted installer transaction when the CLI starts again. */
export function recoverPendingTransaction({ host, agentDir } = {}) {
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { found: false, ok: true };
  const agentDirResolved = dirCheck.agentDir;
  const txn = readTxn(agentDirResolved);
  if (!txn) return { found: false, ok: true };
  const spec = specFor(host || txn.host);
  if (!spec || spec.id !== txn.host) {
    return { found: true, ok: false, recovered: false, reason: 'transaction-host-mismatch', blockers: ['transaction-host-mismatch'] };
  }
  if (path.resolve(agentDirResolved) !== path.resolve(txn.agentDir)) {
    return { found: true, ok: false, recovered: false, reason: 'transaction-agent-dir-mismatch', blockers: ['transaction-agent-dir-mismatch'] };
  }
  const sweep = () => {
    sweepBackupScratch(agentDirResolved, txn.backupDir);
    if (txn.backupAgentDir) sweepBackupScratch(agentDirResolved, txn.backupAgentDir);
  };
  if (txn.op === 'upgrade') {
    if (txn.phase === 'preparing') {
      for (const dir of [txn.backupDir, txn.backupAgentDir]) {
        if (!dir) continue;
        if (!sweepBackupScratch(agentDirResolved, dir, { restorePrevious: true }).ok) {
          return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: ['backup-scratch-restore-failed'] };
        }
      }
      clearTxn(agentDirResolved);
      return { found: true, ok: true, recovered: true, op: 'upgrade', result: 'discarded-incomplete-preparation' };
    }
    if (txn.phase === 'committed') {
      sweep();
      clearTxn(agentDirResolved);
      return { found: true, ok: true, recovered: true, op: 'upgrade', result: 'completed-upgrade' };
    }
    const restored = restoreBackup({ host: spec.id, agentDir: agentDirResolved, allowUnmanagedTarget: true, force: true });
    if (restored.ok) {
      sweep();
      return {
        found: true, ok: true, recovered: true, op: 'upgrade',
        result: 'rolled-back-interrupted-upgrade', restoredVersion: restored.restoredVersion ?? null,
      };
    }
    return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: [restored.reason || 'restore-failed'] };
  }
  if (txn.op === 'rollback') {
    if (txn.phase === 'committed') {
      const residuals = cleanupCommittedTransaction(agentDirResolved, txn, [txn.backupAgentDir]);
      if (residuals.length === 0) return { found: true, ok: true, recovered: true, op: 'rollback', result: 'completed-cleanup' };
      return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: residuals.map((p) => 'cleanup:' + p) };
    }
    if (txn.allowUnmanagedTarget) {
      const revert = revertRollbackTransaction(agentDirResolved, txn);
      if (!revert.ok) {
        return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: revert.errors };
      }
      const retried = restoreBackup({ host: spec.id, agentDir: agentDirResolved, allowUnmanagedTarget: true, force: true });
      if (retried.ok) {
        sweep();
        return {
          found: true, ok: true, recovered: true, op: 'rollback',
          result: 'completed-interrupted-rollback', restoredVersion: retried.restoredVersion ?? null,
        };
      }
      return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: [retried.reason || 'restore-failed'] };
    }
    const revert = revertRollbackTransaction(agentDirResolved, txn);
    if (revert.ok) {
      sweep();
      clearTxn(agentDirResolved);
      return { found: true, ok: true, recovered: true, op: 'rollback', result: 'reverted-interrupted-rollback' };
    }
    return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: revert.errors };
  }
  if (txn.op === 'uninstall') {
    if (txn.phase === 'committed') {
      const residuals = cleanupCommittedTransaction(agentDirResolved, txn, []);
      if (residuals.length === 0) return { found: true, ok: true, recovered: true, op: 'uninstall', result: 'completed-cleanup' };
      return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: residuals.map((p) => 'cleanup:' + p) };
    }
    const revert = revertRollbackTransaction(agentDirResolved, txn);
    if (revert.ok) {
      sweep();
      clearTxn(agentDirResolved);
      return { found: true, ok: true, recovered: true, op: 'uninstall', result: 'reverted-interrupted-uninstall' };
    }
    return { found: true, ok: false, recovered: false, reason: 'transaction-recovery-failed', blockers: revert.errors };
  }
  return { found: true, ok: false, recovered: false, reason: 'transaction-unknown-op', blockers: ['transaction-unknown-op'] };
}

/** Write the MiniMax plugin ownership marker after staging into a target directory. */
export function writeMinimaxMarker({ targetDir, installMode = 'dev-link', version, coreVersion, deepstackRoot }) {
  const resolvedTarget = path.resolve(targetDir);
  const manifestPath = path.join(resolvedTarget, '.minimax-plugin', 'plugin.json');
  const mcpPath = path.join(resolvedTarget, 'miniapp', 'node', 'mcp-entry.mjs');
  const gitInfo = inspectSourceGit(path.resolve(deepstackRoot));
  const marker = {
    managedBy: MANAGED_BY_MINIMAX,
    host: 'minimax-code',
    installMode,
    version,
    coreVersion,
    deepstackRoot: path.resolve(deepstackRoot),
    pluginManifestSha256: sha256FileOrNull(manifestPath),
    mcpEntrySha256: sha256FileOrNull(mcpPath),
    gitStatus: gitInfo.status,
    gitReason: gitInfo.reason,
    gitHead: gitInfo.head,
    gitBranch: gitInfo.branch,
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(resolvedTarget, MANAGED_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return marker;
}

/** Remove a managed target and its owned agent resources transactionally; never touches backups, protocol locks or repo state. */
export function uninstallManagedTarget({ host, agentDir, force = false } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const agentDirResolved = dirCheck.agentDir;
  const info = targetStateInfo(spec.id, agentDirResolved);
  if (info.targetState === 'absent') {
    return {
      ok: true, removed: false, targetDir: info.targetDir, backupDir: info.backupDir,
      backupExists: info.backupExists, agentResourcesCleaned: { removedSkills: [], removedFiles: [] },
    };
  }
  if (info.targetState === 'symlink') return { ok: false, reason: 'symlinked-target', targetDir: info.targetDir, backupDir: info.backupDir };
  if (info.targetState !== 'managed' && !force) {
    return {
      ok: false,
      reason: info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target',
      targetDir: info.targetDir, backupDir: info.backupDir,
    };
  }
  const marker = info.marker;
  const txn = {
    schema: 1,
    op: 'uninstall',
    host: spec.id,
    agentDir: agentDirResolved,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    backupAgentDir: null,
    asideDir: uniqueScratchPath(agentDirResolved, '.deepstack-installer.aside'),
    asideResourcesDir: uniqueScratchPath(agentDirResolved, '.deepstack-installer-res-aside'),
    movedResources: [],
    placedResources: [],
    stagedPaths: [],
    phase: 'start',
    startedAt: new Date().toISOString(),
  };
  try { writeTxn(agentDirResolved, txn); }
  catch { return { ok: false, reason: 'transaction-journal-failed', targetDir: info.targetDir, backupDir: info.backupDir }; }
  const removedSkills = [];
  const removedFiles = [];
  try {
    try { fs.renameSync(info.targetDir, txn.asideDir); }
    catch { throw Object.assign(new Error('uninstall-target-failed'), { taggedReason: 'uninstall-target-failed' }); }
    txn.phase = 'target-aside';
    writeTxn(agentDirResolved, txn);
    if (spec.family === 'pi' && marker?.agentResources) {
      const resources = marker.agentResources;
      for (const name of Array.isArray(resources.skills) ? resources.skills : []) {
        if (!isSafeSkillName(name)) continue;
        const dest = path.join(agentDirResolved, 'skills', name);
        if (!safeLstat(dest) || !isOwnedPiSkillDir(dest)) continue;
        if (moveResourceAside(agentDirResolved, txn, 'skills/' + name)) removedSkills.push(name);
      }
      for (const item of Array.isArray(resources.files) ? resources.files : []) {
        if (!item || !isSafeResourceRel(item.rel)) continue;
        const dest = path.join(agentDirResolved, ...item.rel.split('/'));
        const cur = sha256FileOrNull(dest);
        if (!cur || !item.sha256 || cur !== item.sha256) continue;
        if (moveResourceAside(agentDirResolved, txn, item.rel)) removedFiles.push(item.rel);
      }
    }
    txn.phase = 'committed';
    writeTxn(agentDirResolved, txn);
  } catch (error) {
    const reason = error?.taggedReason || 'uninstall-agent-resource-failed';
    const revert = revertRollbackTransaction(agentDirResolved, txn);
    if (revert.ok) {
      clearTxn(agentDirResolved);
      return { ok: false, reason, recovered: true, targetDir: info.targetDir, backupDir: info.backupDir };
    }
    return {
      ok: false, reason, recovered: false, recoveryPending: true, recoveryBlockers: revert.errors,
      targetDir: info.targetDir, backupDir: info.backupDir,
    };
  }
  const residuals = cleanupCommittedTransaction(agentDirResolved, txn, []);
  return {
    ok: true,
    removed: true,
    targetDir: info.targetDir,
    backupDir: info.backupDir,
    backupExists: fs.existsSync(info.backupDir),
    agentResourcesCleaned: { removedSkills, removedFiles },
    ...(residuals.length > 0 ? { cleanupPending: true, cleanupResiduals: residuals } : {}),
  };
}

export async function installStatus({ host, agentDir, sourceRoot } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, action: 'status', status: 'INVALID', reason: 'unknown-host', host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'status', status: 'INVALID', reason: dirCheck.reason, host };
  const targetDir = targetDirFor(spec.id, dirCheck.agentDir);
  const info = dirKind(targetDir, spec.managedBy);
  const exists = info.exists;
  const marker = info.marker;
  if (!exists) {
    return {
      ok: true, action: 'status', host: spec.id, hostFamily: spec.family,
      agentDir: dirCheck.agentDir, targetDir,
      installed: false, managed: false, healthy: false, driftDetected: false, driftReasons: [],
      status: 'NOT_INSTALLED',
    };
  }
  if (!marker) {
    return {
      ok: true, action: 'status', host: spec.id, hostFamily: spec.family,
      agentDir: dirCheck.agentDir, targetDir,
      installed: true, managed: false, healthy: false, driftDetected: true,
      driftReasons: ['unmanaged-target'], status: 'UNMANAGED',
    };
  }
  const resolvedSource = sourceRoot ? path.resolve(sourceRoot) : (marker.deepstackRoot || null);
  const versions = resolvedSource ? readSourceVersions(resolvedSource) : { extVersion: null, coreVersion: null };
  const driftReasons = [];
  let gitNow = null;
  if (spec.family === 'pi') {
    const sourceEntry = marker.sourceEntry || (resolvedSource ? path.join(resolvedSource, 'extensions', 'deepstack-pi', 'index.js') : null);
    if (!sourceEntry || !fs.existsSync(sourceEntry)) driftReasons.push('install-source-missing');
    if (resolvedSource && !fs.existsSync(path.join(resolvedSource, 'scripts', 'governance-batch.mjs'))) driftReasons.push('core-scripts-missing');
    if (versions.extVersion && marker.version && versions.extVersion !== marker.version) driftReasons.push('extension-version-drift');
    if (versions.coreVersion && marker.coreVersion && versions.coreVersion !== marker.coreVersion) driftReasons.push('core-version-drift');
    if (versions.extVersion && versions.coreVersion && versions.extVersion !== versions.coreVersion) driftReasons.push('extension-core-version-mismatch');
    const currentEntrySha = sourceEntry ? sha256FileOrNull(sourceEntry) : null;
    if (marker.entrySha256 && currentEntrySha && currentEntrySha !== marker.entrySha256) driftReasons.push('entry-content-drift');
    if (marker.skillsCount > 0) {
      const skillsDir = path.join(targetDir, 'skills');
      let installedSkills = 0;
      try {
        installedSkills = fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))).length;
      } catch { /* missing skills dir */ }
      if (installedSkills < marker.skillsCount) driftReasons.push('skills-missing');
    }
    if (Array.isArray(marker.agentResources?.skills) && marker.agentResources.skills.length > 0) {
      const missingAgentSkills = marker.agentResources.skills
        .filter((name) => !fs.existsSync(path.join(dirCheck.agentDir, 'skills', name, 'SKILL.md')));
      if (missingAgentSkills.length > 0) driftReasons.push('agent-skills-missing');
    }
    if (Array.isArray(marker.agentResources?.files) && marker.agentResources.files.length > 0) {
      const changed = marker.agentResources.files.some((item) => {
        const cur = sha256FileOrNull(path.join(dirCheck.agentDir, item.rel));
        return !cur || (item.sha256 && cur !== item.sha256);
      });
      if (changed) driftReasons.push('agent-resource-drift');
    }
    if (marker.agentResources?.skillDigests && typeof marker.agentResources.skillDigests === 'object') {
      const drifted = Object.entries(marker.agentResources.skillDigests).some(([name, digest]) => {
        const dir = path.join(dirCheck.agentDir, 'skills', name);
        if (!fs.existsSync(dir)) return false;
        return sha256DirectoryOrNull(dir) !== digest;
      });
      if (drifted) driftReasons.push('agent-skills-drift');
    }
    if (marker.installMode === 'pinned' && !resolvedSource) driftReasons.push('source-root-missing');
    if (marker.installMode === 'pinned' && resolvedSource) {
      gitNow = inspectSourceGit(resolvedSource);
      if (gitNow.status === 'UNKNOWN') driftReasons.push(`source-git-status-unknown:${gitNow.reason}`);
      else if (marker.gitHead && gitNow.status === 'GIT' && gitNow.head && gitNow.head !== marker.gitHead) driftReasons.push('source-branch-or-commit-drift');
    }
    if (marker.installMode === 'pinned' && (marker.manifestSha256 || marker.buildManifestPath)) {
      const manifestPath = marker.buildManifestPath || path.join(targetDir, 'build-manifest.json');
      const expectedManifest = readJsonOrNull(manifestPath);
      if (!expectedManifest) driftReasons.push('build-manifest-missing');
      else if (!resolvedSource) {
        if (!driftReasons.includes('source-root-missing')) driftReasons.push('source-root-missing');
      }
      else {
        const manifestVerification = await verifyBuildManifestAsync(resolvedSource, expectedManifest, {
          expectedManifestSha256: marker.manifestSha256 || undefined,
          loaderDir: targetDir,
          loaderEntryPath: path.join(targetDir, 'index.js'),
          expectedManifestPath: manifestPath,
        });
        if (!manifestVerification.ok) driftReasons.push(`manifest-drift:${manifestVerification.reason}`);
      }
    }
  } else {
    if (!resolvedSource) driftReasons.push('source-root-missing');
    else if (!fs.existsSync(path.join(resolvedSource, 'package.json'))) driftReasons.push('install-source-missing');
    else if (!fs.existsSync(path.join(resolvedSource, 'adapters', 'minimax-code', 'deepstack-console', '.minimax-plugin', 'plugin.json'))) driftReasons.push('install-source-missing');
    const manifestPath = path.join(targetDir, '.minimax-plugin', 'plugin.json');
    const mcpPath = path.join(targetDir, 'miniapp', 'node', 'mcp-entry.mjs');
    const skillsDir = path.join(targetDir, 'skills');
    if (!fs.existsSync(manifestPath)) driftReasons.push('plugin-manifest-missing');
    if (!fs.existsSync(mcpPath)) driftReasons.push('mcp-entry-missing');
    let targetSkillCount = 0;
    try {
      targetSkillCount = fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))).length;
    } catch { /* missing dir handled below */ }
    if (targetSkillCount === 0) driftReasons.push('skills-missing');
    const manifestSha = sha256FileOrNull(manifestPath);
    const mcpSha = sha256FileOrNull(mcpPath);
    if (marker.pluginManifestSha256 && manifestSha && manifestSha !== marker.pluginManifestSha256) driftReasons.push('plugin-manifest-drift');
    if (marker.mcpEntrySha256 && mcpSha && mcpSha !== marker.mcpEntrySha256) driftReasons.push('mcp-entry-drift');
    if (versions.minimaxTemplateVersion && marker.version && versions.minimaxTemplateVersion !== marker.version) driftReasons.push('template-version-drift');
    if (versions.coreVersion && marker.coreVersion && versions.coreVersion !== marker.coreVersion) driftReasons.push('core-version-drift');
    if (versions.minimaxTemplateVersion && versions.coreVersion && versions.minimaxTemplateVersion !== versions.coreVersion) driftReasons.push('template-core-version-mismatch');
    if (marker.installMode === 'pinned' && !resolvedSource) driftReasons.push('source-root-missing');
    if (marker.installMode === 'pinned' && resolvedSource) {
      gitNow = inspectSourceGit(resolvedSource);
      if (gitNow.status === 'UNKNOWN') driftReasons.push(`source-git-status-unknown:${gitNow.reason}`);
      else if (marker.gitHead && gitNow.status === 'GIT' && gitNow.head && gitNow.head !== marker.gitHead) driftReasons.push('source-branch-or-commit-drift');
    }
  }
  const healthy = driftReasons.length === 0;
  return {
    ok: true,
    action: 'status',
    host: spec.id,
    hostFamily: spec.family,
    agentDir: dirCheck.agentDir,
    targetDir,
    installed: true,
    managed: true,
    healthy,
    driftDetected: !healthy,
    driftReasons,
    status: healthy ? 'INSTALLED_HEALTHY' : 'INSTALLED_DRIFT',
    version: marker.version || null,
    coreVersion: marker.coreVersion || null,
    installMode: marker.installMode || null,
    deepstackRoot: marker.deepstackRoot || null,
    installedAt: marker.installedAt || null,
    gitStatus: gitNow ? gitNow.status : null,
  };
}
