/**
 * Unified installer foundation (v0.3.15 R1).
 *
 * Minimal host detection, deterministic install plan, status query and Pi-family native
 * install planning. Apply reuses the existing opt-in Pi installer (extensions/deepstack-pi/
 * install.mjs) so all ownership/pinned-immutability guards stay in one place.
 * Never mutates a host directory in this module; never defaults to ~/.pi.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inspectSourceGit } from './git-probe.mjs';
import { verifyBuildManifestAsync } from './build-manifest.mjs';

export const INSTALLER_PLAN_VERSION = 1;
export const MANAGED_MARKER = '.deepstack-managed.json';
export const MANAGED_BY = 'deepstack-pi-installer';
export const PI_EXTENSION_DIR = 'deepstack-pi';

export const HOST_SPECS = Object.freeze({
  pi: { id: 'pi', family: 'pi', label: 'Pi CLI', binaries: ['pi'], envProfile: 'PI_CODING_AGENT_DIR', defaultProfile: '.pi' },
  'pi-web': { id: 'pi-web', family: 'pi', label: 'Pi-Web', binaries: ['pi-web'], envProfile: 'PI_CODING_AGENT_DIR', defaultProfile: '.pi' },
  'minimax-code': { id: 'minimax-code', family: 'minimax', label: 'MiniMax Code CLI', binaries: ['minimax', 'minimax-code', 'mcode'], envProfile: 'MINIMAX_HOME', defaultProfile: '.minimax' },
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
  // Explicitly supplied paths are honored; this module never auto-selects ~/.pi.
  return { ok: true, agentDir: path.resolve(agentDir.trim()) };
}

function readSourceVersions(sourceRoot) {
  const extPkg = readJsonOrNull(path.join(sourceRoot, 'extensions', 'deepstack-pi', 'package.json'));
  const corePkg = readJsonOrNull(path.join(sourceRoot, 'package.json'));
  return {
    extVersion: typeof extPkg?.version === 'string' ? extPkg.version : null,
    coreVersion: typeof corePkg?.version === 'string' ? corePkg.version : null,
  };
}

function readManagedMarker(targetDir) {
  const marker = readJsonOrNull(path.join(targetDir, MANAGED_MARKER));
  return marker?.managedBy === MANAGED_BY ? marker : null;
}

export function buildInstallPlan({
  host,
  agentDir,
  sourceRoot,
  mode = 'dev-link',
  force = false,
} = {}) {
  const spec = Object.hasOwn(HOST_SPECS, host) ? HOST_SPECS[host] : null;
  if (!spec) {
    return { ok: false, planVersion: INSTALLER_PLAN_VERSION, action: 'plan', status: 'INVALID', blockers: ['unknown-host'], host };
  }
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) {
    return { ok: false, planVersion: INSTALLER_PLAN_VERSION, action: 'plan', status: 'INVALID', blockers: [dirCheck.reason], host };
  }
  const resolvedSource = path.resolve(sourceRoot || '.');
  const base = {
    planVersion: INSTALLER_PLAN_VERSION,
    action: 'plan',
    host: spec.id,
    hostFamily: spec.family,
    hostLabel: spec.label,
    agentDir: dirCheck.agentDir,
    targetDir: path.join(dirCheck.agentDir, 'extensions', PI_EXTENSION_DIR),
    sourceRoot: resolvedSource,
    mode,
    force: Boolean(force),
  };
  if (spec.family !== 'pi') {
    return { ...base, ok: false, status: 'BLOCKED', blockers: ['host-install-not-supported-in-r1'] };
  }
  if (mode !== 'dev-link' && mode !== 'pinned') {
    return { ...base, ok: false, status: 'INVALID', blockers: ['invalid-install-mode'] };
  }

  const blockers = [];
  const preconditions = [];
  const { extVersion, coreVersion } = readSourceVersions(resolvedSource);
  const sourceEntry = path.join(resolvedSource, 'extensions', 'deepstack-pi', 'index.js');
  const coreEntry = path.join(resolvedSource, 'scripts', 'governance-batch.mjs');
  if (!extVersion || !coreVersion) blockers.push('source-version-missing');
  else if (extVersion !== coreVersion) blockers.push(`version-mismatch:${extVersion}!=${coreVersion}`);
  else preconditions.push(`version:${coreVersion}`);
  if (!fs.existsSync(sourceEntry)) blockers.push('source-entry-missing');
  if (!fs.existsSync(coreEntry)) blockers.push('core-scripts-missing');

  const targetStat = safeLstat(base.targetDir);
  const exists = Boolean(targetStat);
  const marker = exists && targetStat.isDirectory() ? readManagedMarker(base.targetDir) : null;
  const targetState = !exists
    ? 'absent'
    : (targetStat.isSymbolicLink() ? 'symlink' : (!targetStat.isDirectory() ? 'not-directory' : (marker ? 'managed' : 'unmanaged')));
  if (targetStat?.isSymbolicLink() && !force) blockers.push('symlinked-target');
  if (targetState === 'not-directory' && !force) blockers.push('non-directory-target');
  if (targetState === 'unmanaged' && !force) blockers.push('unmanaged-target');
  if (targetState === 'unmanaged') preconditions.push('force-required-to-replace-unmanaged-target');

  let gitInfo = null;
  if (mode === 'pinned') {
    gitInfo = inspectSourceGit(resolvedSource);
    if (gitInfo.status === 'UNKNOWN') blockers.push(`pinned-source-git-unknown:${gitInfo.reason}`);
    else if (gitInfo.status === 'GIT' && (gitInfo.dirty || gitInfo.branch)) blockers.push('pinned-requires-immutable-source');
  }

  const targetDir = base.targetDir;
  const steps = [
    { action: 'ensure-dir', path: path.join(dirCheck.agentDir, 'extensions') },
    { action: targetState === 'managed' || targetState === 'unmanaged' ? 'replace-target' : 'create-target', path: targetDir },
    { action: 'write-package', path: path.join(targetDir, 'package.json') },
    { action: 'write-loader-entry', path: path.join(targetDir, 'index.js') },
    ...(mode === 'pinned' ? [{ action: 'write-build-manifest', path: path.join(targetDir, 'build-manifest.json') }] : []),
    { action: 'write-marker', path: path.join(targetDir, MANAGED_MARKER) },
  ];

  const ok = blockers.length === 0;
  return {
    ...base,
    ok,
    status: ok ? 'PLAN_READY' : 'BLOCKED',
    version: extVersion,
    coreVersion,
    targetState,
    targetExists: exists,
    managed: Boolean(marker),
    blockers,
    preconditions,
    gitStatus: gitInfo ? gitInfo.status : null,
    sharedProfile: {
      family: spec.family,
      dedup: 'pi-family-single-profile',
      hosts: [...PI_FAMILY_HOSTS],
      appliesTo: PI_FAMILY_HOSTS.includes(spec.id) ? [...PI_FAMILY_HOSTS] : [spec.id],
    },
    ownership: {
      managedBy: MANAGED_BY,
      markerFile: path.join(targetDir, MANAGED_MARKER),
      replacesOnlyManagedTarget: true,
    },
    steps,
    rollback: {
      action: 'uninstall-safe-rollback',
      requiresRepoReadinessCheck: true,
      forceRemoveNeverDeletesLocks: true,
    },
    dryRun: true,
    requiresApply: true,
  };
}

export async function installStatus({ host, agentDir, sourceRoot } = {}) {
  const spec = Object.hasOwn(HOST_SPECS, host) ? HOST_SPECS[host] : null;
  if (!spec) return { ok: false, action: 'status', status: 'INVALID', reason: 'unknown-host', host };
  const dirCheck = validateAgentDir(agentDir);
  if (!dirCheck.ok) return { ok: false, action: 'status', status: 'INVALID', reason: dirCheck.reason, host };
  if (spec.family !== 'pi') {
    return { ok: false, action: 'status', status: 'BLOCKED', reason: 'host-status-not-supported-in-r1', host };
  }
  const targetDir = path.join(dirCheck.agentDir, 'extensions', PI_EXTENSION_DIR);
  const targetStat = safeLstat(targetDir);
  const exists = Boolean(targetStat);
  const marker = exists && targetStat.isDirectory() ? readManagedMarker(targetDir) : null;
  const resolvedSource = sourceRoot ? path.resolve(sourceRoot) : (marker?.deepstackRoot || null);
  const { extVersion, coreVersion } = resolvedSource ? readSourceVersions(resolvedSource) : { extVersion: null, coreVersion: null };
  const driftReasons = [];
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
  const sourceEntry = marker.sourceEntry || (resolvedSource ? path.join(resolvedSource, 'extensions', 'deepstack-pi', 'index.js') : null);
  if (!sourceEntry || !fs.existsSync(sourceEntry)) driftReasons.push('install-source-missing');
  if (resolvedSource && !fs.existsSync(path.join(resolvedSource, 'scripts', 'governance-batch.mjs'))) driftReasons.push('core-scripts-missing');
  if (extVersion && marker.version && extVersion !== marker.version) driftReasons.push('extension-version-drift');
  if (coreVersion && marker.coreVersion && coreVersion !== marker.coreVersion) driftReasons.push('core-version-drift');
  if (extVersion && coreVersion && extVersion !== coreVersion) driftReasons.push('extension-core-version-mismatch');
  const currentEntrySha = sourceEntry ? sha256FileOrNull(sourceEntry) : null;
  if (marker.entrySha256 && currentEntrySha && currentEntrySha !== marker.entrySha256) driftReasons.push('entry-content-drift');
  let gitNow = null;
  if (marker.installMode === 'pinned' && resolvedSource) {
    gitNow = inspectSourceGit(resolvedSource);
    if (gitNow.status === 'UNKNOWN') driftReasons.push(`source-git-status-unknown:${gitNow.reason}`);
    else if (marker.gitHead && gitNow.status === 'GIT' && gitNow.head && gitNow.head !== marker.gitHead) driftReasons.push('source-branch-or-commit-drift');
  }
  // A pinned install claims an immutable closure: verify the recorded build manifest exactly like
  // extensions/deepstack-pi/install.mjs --status so the unified CLI cannot report HEALTHY while
  // closure content drifted with an unchanged git head.
  if (marker.installMode === 'pinned' && (marker.manifestSha256 || marker.buildManifestPath)) {
    const manifestPath = marker.buildManifestPath || path.join(targetDir, 'build-manifest.json');
    const expectedManifest = readJsonOrNull(manifestPath);
    if (!expectedManifest) driftReasons.push('build-manifest-missing');
    else if (resolvedSource) {
      const manifestVerification = await verifyBuildManifestAsync(resolvedSource, expectedManifest, {
        expectedManifestSha256: marker.manifestSha256 || undefined,
        loaderDir: targetDir,
        loaderEntryPath: path.join(targetDir, 'index.js'),
        expectedManifestPath: manifestPath,
      });
      if (!manifestVerification.ok) driftReasons.push(`manifest-drift:${manifestVerification.reason}`);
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
  };
}
