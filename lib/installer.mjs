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
} = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, action: 'upgrade', status: 'INVALID', blockers: ['unknown-host'], host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'upgrade', status: 'INVALID', blockers: [dirCheck.reason], host };
  const resolvedSource = path.resolve(sourceRoot || '.');
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  const install = buildInstallPlan({ host, agentDir: dirCheck.agentDir, sourceRoot: resolvedSource, mode, force: force === true, allowUserProfile });
  const targetBlockers = new Set(['unmanaged-target', 'symlinked-target', 'non-directory-target', 'force-required-to-replace-unmanaged-target']);
  const blockers = install.blockers.filter((item) => !targetBlockers.has(item));
  if (info.targetState === 'absent') blockers.push('not-installed');
  else if (info.targetState !== 'managed') blockers.push(info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target'));
  if (info.backupExists && info.backupState !== 'managed') blockers.push('backup-target-unmanaged');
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

export function buildRollbackPlan({ host, agentDir, force = false } = {}) {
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

export function buildUninstallPlan({ host, agentDir, forceRemove = false, force = false } = {}) {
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
    requiresRepoReadinessCheck: spec.family === 'pi' && !forceRemove,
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
  const ok = blockers.length === 0;
  return {
    ...base,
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

function backupAgentResources(spec, agentDir, marker, backupAgentDir) {
  if (!backupAgentDir) return { ok: true, copied: false };
  fs.rmSync(backupAgentDir, { recursive: true, force: true });
  const resources = marker?.agentResources;
  if (!resources) return { ok: true, copied: false };
  fs.mkdirSync(backupAgentDir, { recursive: true });
  let copiedSkills = 0;
  for (const name of Array.isArray(resources.skills) ? resources.skills : []) {
    if (!isSafeSkillName(name)) continue;
    const src = path.join(agentDir, 'skills', name);
    if (!safeLstat(src)?.isDirectory()) continue;
    fs.cpSync(src, path.join(backupAgentDir, 'skills', name), { recursive: true });
    copiedSkills += 1;
  }
  let copiedFiles = 0;
  for (const item of Array.isArray(resources.files) ? resources.files : []) {
    if (!item || !isSafeResourceRel(item.rel)) continue;
    const src = path.join(agentDir, item.rel);
    if (!safeLstat(src)?.isFile()) continue;
    const dest = path.join(backupAgentDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copiedFiles += 1;
  }
  fs.writeFileSync(path.join(backupAgentDir, 'resources.json'), `${JSON.stringify({
    schema: 1,
    skills: Array.isArray(resources.skills) ? resources.skills : [],
    files: Array.isArray(resources.files) ? resources.files : [],
    copiedSkills,
    copiedFiles,
  }, null, 2)}\n`, 'utf8');
  return { ok: true, copied: true, copiedSkills, copiedFiles };
}

function restoreAgentResources(spec, agentDir, currentResources, backupResources, backupAgentDir) {
  if (!backupAgentDir || !backupResources) return { restored: false, removedSkills: [], removedFiles: [], restoredSkills: 0, restoredFiles: 0 };
  const removedSkills = [];
  const removedFiles = [];
  const removeSkill = (name) => {
    if (!isSafeSkillName(name)) return;
    const dest = path.join(agentDir, 'skills', name);
    if (isOwnedPiSkillDir(dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
      removedSkills.push(name);
    }
  };
  if (currentResources) {
    for (const name of Array.isArray(currentResources.skills) ? currentResources.skills : []) removeSkill(name);
    for (const item of Array.isArray(currentResources.files) ? currentResources.files : []) {
      if (!item || !isSafeResourceRel(item.rel)) continue;
      const dest = path.join(agentDir, item.rel);
      const cur = sha256FileOrNull(dest);
      if (cur && item.sha256 && cur === item.sha256) {
        try { fs.rmSync(dest, { force: true }); removedFiles.push(item.rel); } catch { /* best effort */ }
      }
    }
  } else {
    // No current marker (partial failure): remove only installer-owned skill dirs before restoring.
    const skillsRoot = path.join(agentDir, 'skills');
    try {
      for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (isOwnedPiSkillDir(path.join(skillsRoot, entry.name))) {
          fs.rmSync(path.join(skillsRoot, entry.name), { recursive: true, force: true });
          removedSkills.push(entry.name);
        }
      }
    } catch { /* missing skills dir */ }
  }
  let restoredSkills = 0;
  let restoredFiles = 0;
  for (const name of Array.isArray(backupResources.skills) ? backupResources.skills : []) {
    if (!isSafeSkillName(name)) continue;
    const src = path.join(backupAgentDir, 'skills', name);
    if (!safeLstat(src)?.isDirectory()) continue;
    const dest = path.join(agentDir, 'skills', name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
    restoredSkills += 1;
  }
  for (const item of Array.isArray(backupResources.files) ? backupResources.files : []) {
    if (!item || !isSafeResourceRel(item.rel)) continue;
    const src = path.join(backupAgentDir, item.rel);
    if (!safeLstat(src)?.isFile()) continue;
    const dest = path.join(agentDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    restoredFiles += 1;
  }
  fs.rmSync(backupAgentDir, { recursive: true, force: true });
  return { restored: true, removedSkills, removedFiles, restoredSkills, restoredFiles };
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

/** Copy the current managed target into the single-slot previous-install backup. */
export function createBackup({ host, agentDir } = {}) {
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
  if (info.backupExists) fs.rmSync(info.backupDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(info.backupDir), { recursive: true });
  fs.cpSync(info.targetDir, info.backupDir, { recursive: true });
  let agentResources = { copied: false };
  try {
    agentResources = backupAgentResources(spec, dirCheck.agentDir, info.marker, agentResourceBackupDirFor(spec, dirCheck.agentDir));
  } catch {
    fs.rmSync(info.backupDir, { recursive: true, force: true });
    return { ok: false, reason: 'agent-resource-backup-failed' };
  }
  return {
    ok: true,
    backupDir: info.backupDir,
    version: info.marker?.version ?? null,
    agentResourcesBackedUp: agentResources.copied === true,
    agentResourcesCopied: { skills: agentResources.copiedSkills || 0, files: agentResources.copiedFiles || 0 },
  };
}

/** Restore the previous-install backup into the target and consume the backup. */
export function restoreBackup({ host, agentDir, allowUnmanagedTarget = false, force = false } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  if (info.targetState !== 'managed' && !allowUnmanagedTarget) {
    return { ok: false, reason: info.targetState === 'absent' ? 'not-installed' : (info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target')) };
  }
  if (!info.backupExists) return { ok: false, reason: 'no-rollback-backup' };
  if (info.backupState !== 'managed') return { ok: false, reason: 'backup-unmanaged' };
  if (!allowUnmanagedTarget && !force) {
    const conflicts = rollbackAgentResourceConflicts(spec, dirCheck.agentDir, info);
    if (conflicts.length > 0) return { ok: false, reason: 'agent-resource-conflict', blockers: conflicts };
  }
  const currentResources = info.targetState === 'managed' ? (info.marker?.agentResources || null) : null;
  const agentBackupDir = agentResourceBackupDirFor(spec, dirCheck.agentDir);
  const backupResources = (agentBackupDir ? readJsonOrNull(path.join(agentBackupDir, 'resources.json')) : null)
    || info.backupMarker?.agentResources
    || null;
  try {
    if (info.targetExists) fs.rmSync(info.targetDir, { recursive: true, force: true });
    fs.renameSync(info.backupDir, info.targetDir);
  } catch {
    return { ok: false, reason: 'restore-target-failed' };
  }
  let agentResourcesRestored = false;
  let agentResources = null;
  try {
    agentResources = restoreAgentResources(spec, dirCheck.agentDir, currentResources, backupResources, agentBackupDir);
    agentResourcesRestored = agentResources.restored === true;
  } catch {
    return {
      ok: false, reason: 'agent-resource-restore-failed', targetDir: info.targetDir,
      restoredVersion: info.backupMarker?.version ?? null, consumedBackup: true,
    };
  }
  return {
    ok: true,
    targetDir: info.targetDir,
    restoredVersion: info.backupMarker?.version ?? null,
    consumedBackup: true,
    agentResourcesRestored,
    agentResources,
  };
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

/** Remove a managed target directory only; never touches backups, protocol locks or repo state. */
export function uninstallManagedTarget({ host, agentDir, force = false } = {}) {
  const spec = specFor(host);
  if (!spec) return { ok: false, reason: 'unknown-host' };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
  const info = targetStateInfo(spec.id, dirCheck.agentDir);
  if (info.targetState === 'absent') {
    return { ok: true, removed: false, targetDir: info.targetDir, backupDir: info.backupDir, backupExists: info.backupExists };
  }
  if (info.targetState !== 'managed' && !force) {
    return {
      ok: false,
      reason: info.targetState === 'symlink' ? 'symlinked-target' : (info.targetState === 'not-directory' ? 'non-directory-target' : 'unmanaged-target'),
      targetDir: info.targetDir,
      backupDir: info.backupDir,
    };
  }
  fs.rmSync(info.targetDir, { recursive: true, force: true });
  return { ok: true, removed: true, targetDir: info.targetDir, backupDir: info.backupDir, backupExists: info.backupExists };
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
