import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  detectHosts,
  buildInstallPlan,
  installStatus,
  isMinimaxUserProfilePath,
  MANAGED_MARKER,
} from '../lib/installer.mjs';
import { ENFORCED_PROTECTED_PATHS } from '../lib/effective-config.mjs';
import { spawnGit } from '../lib/git-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(root, 'scripts', 'deepstack.mjs');
const isWin = process.platform === 'win32';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function writeFakeSource(sourceRoot, { version = '0.3.14', extVersion = version } = {}) {
  fs.mkdirSync(path.join(sourceRoot, 'extensions', 'deepstack-pi'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'package.json'), JSON.stringify({ name: 'fake-deepstack', version, type: 'module' }));
  fs.writeFileSync(path.join(sourceRoot, 'plugin.json'), JSON.stringify({ name: 'deepstack', version, description: 'fake source' }));
  fs.writeFileSync(
    path.join(sourceRoot, 'extensions', 'deepstack-pi', 'package.json'),
    JSON.stringify({ name: '@deepstack/pi-extension', version: extVersion, type: 'module', main: './index.js' }),
  );
  fs.writeFileSync(path.join(sourceRoot, 'extensions', 'deepstack-pi', 'index.js'), 'export default function fakeExtension() {}\n');
  fs.writeFileSync(path.join(sourceRoot, 'scripts', 'governance-batch.mjs'), '// fake core entry\n');
}

function writeExecutable(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  if (!isWin) fs.chmodSync(file, 0o755);
  return file;
}

function runCli(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

function parseStdout(res) {
  assert.equal(res.status, 0, `cli failed (status ${res.status}): ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout);
}

function makeCleanRepo(t) {
  const repo = tmpDir(t, 'ds-clean-repo-');
  const res = spawnGit(['init', '-q'], { cwd: repo });
  assert.equal(res.status, 0, String(res.stderr || ''));
  return repo;
}

function hostById(payload, id) {
  return payload.hosts.find((host) => host.id === id);
}

test('detectHosts reports all three hosts with explicit profiles and no side effects', (t) => {
  const home = tmpDir(t, 'ds-home-');
  const emptyBin = tmpDir(t, 'ds-bin-');
  const payload = detectHosts({ env: { HOME: home, PATH: emptyBin } });
  assert.equal(payload.ok, true);
  assert.equal(payload.standalone, true);
  assert.equal(payload.externalAccountsRequired, false);
  assert.equal(payload.hosts.length, 3);
  const pi = hostById(payload, 'pi');
  const piWeb = hostById(payload, 'pi-web');
  const mcode = hostById(payload, 'minimax-code');
  assert.equal(pi.detected, false);
  assert.equal(pi.profile.path, path.join(home, '.pi'));
  assert.equal(pi.profile.source, 'default');
  assert.equal(pi.profile.exists, false);
  assert.equal(piWeb.profile.path, pi.profile.path);
  assert.equal(mcode.profile.path, path.join(home, '.minimax'));
  assert.equal(pi.installSupportedInR1, true);
  assert.equal(piWeb.installSupportedInR1, true);
  assert.equal(mcode.installSupportedInR1, false);
  assert.equal(mcode.binary, null);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('detectHosts maps PATH binaries per host and honors explicit env profiles', (t) => {
  const home = tmpDir(t, 'ds-home-');
  const mcodeBin = tmpDir(t, 'ds-mcode-bin-');
  const mcodePath = writeExecutable(mcodeBin, 'mcode');
  const profileDir = path.join(home, 'explicit-pi-profile');
  fs.mkdirSync(profileDir);
  const payload = detectHosts({
    env: {
      HOME: home,
      PATH: mcodeBin,
      PI_CODING_AGENT_DIR: profileDir,
      MINIMAX_HOME: path.join(home, 'missing-minimax'),
    },
  });
  const pi = hostById(payload, 'pi');
  const piWeb = hostById(payload, 'pi-web');
  const mcode = hostById(payload, 'minimax-code');
  assert.equal(pi.binary, null);
  assert.equal(pi.profile.path, profileDir);
  assert.equal(pi.profile.source, 'env');
  assert.equal(pi.profile.exists, true);
  assert.equal(pi.detected, true);
  assert.equal(piWeb.profile.path, profileDir);
  assert.equal(piWeb.detected, true);
  assert.equal(mcode.binary, 'mcode');
  assert.equal(mcode.binaryPath, mcodePath);
  assert.equal(mcode.binarySource, 'PATH');
  assert.equal(mcode.profile.path, path.join(home, 'missing-minimax'));
  assert.equal(mcode.profile.source, 'env');
  assert.equal(mcode.profile.exists, false);
  assert.equal(mcode.detected, true);

  const piBin = tmpDir(t, 'ds-pi-bin-');
  const piPath = writeExecutable(piBin, 'pi');
  const piHome = tmpDir(t, 'ds-pi-home-');
  const piOnly = detectHosts({ env: { HOME: piHome, PATH: piBin } });
  assert.equal(hostById(piOnly, 'pi').binaryPath, piPath);
  assert.equal(hostById(piOnly, 'pi').detected, true);
  assert.equal(hostById(piOnly, 'pi-web').detected, false);
  assert.equal(hostById(piOnly, 'pi-web').binary, null);
});

test('detectHosts treats an existing default profile as shared Pi-family detection', (t) => {
  const home = tmpDir(t, 'ds-home-');
  const emptyBin = tmpDir(t, 'ds-bin-');
  fs.mkdirSync(path.join(home, '.pi'));
  const payload = detectHosts({ env: { HOME: home, PATH: emptyBin } });
  const pi = hostById(payload, 'pi');
  const piWeb = hostById(payload, 'pi-web');
  assert.equal(pi.detected, true);
  assert.equal(piWeb.detected, true);
  assert.equal(pi.profile.path, piWeb.profile.path);
  assert.equal(pi.profile.exists, true);
  assert.equal(pi.profile.source, 'default');
});

test('buildInstallPlan rejects invalid inputs and reports minimax source blockers', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');

  const unknown = buildInstallPlan({ host: 'nope', agentDir, sourceRoot: source });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 'INVALID');
  assert.deepEqual(unknown.blockers, ['unknown-host']);

  const noDir = buildInstallPlan({ host: 'pi', sourceRoot: source });
  assert.equal(noDir.status, 'INVALID');
  assert.deepEqual(noDir.blockers, ['agent-dir-required']);

  const badMode = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: source, mode: 'copy' });
  assert.equal(badMode.status, 'INVALID');
  assert.deepEqual(badMode.blockers, ['invalid-install-mode']);

  const mcode = buildInstallPlan({ host: 'minimax-code', agentDir, sourceRoot: source });
  assert.equal(mcode.ok, false);
  assert.equal(mcode.status, 'BLOCKED');
  assert.ok(mcode.blockers.includes('minimax-template-version-missing'));
  assert.ok(mcode.blockers.includes('minimax-source-missing:skills'));
  assert.equal(mcode.targetDir, path.join(path.resolve(agentDir), 'plugins', 'deepstack'));
  assert.equal(mcode.backupDir, path.join(path.resolve(agentDir), '.deepstack.previous'));
  assert.equal(fs.existsSync(agentDir), false);
});

test('buildInstallPlan produces a deterministic read-only Pi-family plan with shared profile dedup', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const plan = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: source });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'PLAN_READY');
  assert.equal(plan.targetState, 'absent');
  assert.equal(plan.targetDir, path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi'));
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.preconditions.includes('version:0.3.14'));
  assert.equal(plan.dryRun, true);
  assert.equal(plan.requiresApply, true);
  assert.ok(plan.steps.some((step) => step.action === 'create-target' && step.path === plan.targetDir));
  assert.ok(plan.steps.some((step) => step.action === 'write-marker' && step.path === path.join(plan.targetDir, MANAGED_MARKER)));
  assert.equal(plan.sharedProfile.dedup, 'pi-family-single-profile');
  assert.deepEqual(plan.sharedProfile.hosts, ['pi', 'pi-web']);
  assert.deepEqual(plan.sharedProfile.appliesTo, ['pi', 'pi-web']);
  assert.equal(plan.ownership.markerFile, path.join(plan.targetDir, MANAGED_MARKER));
  assert.equal(plan.rollback.action, 'uninstall-safe-rollback');
  assert.equal(fs.existsSync(agentDir), false);

  const webPlan = buildInstallPlan({ host: 'pi-web', agentDir, sourceRoot: source });
  assert.equal(webPlan.ok, true);
  assert.equal(webPlan.targetDir, plan.targetDir);
  assert.deepEqual(webPlan.sharedProfile, plan.sharedProfile);
});

test('buildInstallPlan refuses unmanaged, symlinked and non-directory targets without force', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);

  const agentUnmanaged = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const unmanagedTarget = path.join(agentUnmanaged, 'extensions', 'deepstack-pi');
  fs.mkdirSync(unmanagedTarget, { recursive: true });
  fs.writeFileSync(path.join(unmanagedTarget, 'keep.txt'), 'user data');
  const blockedUnmanaged = buildInstallPlan({ host: 'pi', agentDir: agentUnmanaged, sourceRoot: source });
  assert.equal(blockedUnmanaged.ok, false);
  assert.equal(blockedUnmanaged.targetState, 'unmanaged');
  assert.ok(blockedUnmanaged.blockers.includes('unmanaged-target'));
  assert.ok(blockedUnmanaged.preconditions.includes('force-required-to-replace-unmanaged-target'));
  const forcedUnmanaged = buildInstallPlan({ host: 'pi', agentDir: agentUnmanaged, sourceRoot: source, force: true });
  assert.equal(forcedUnmanaged.ok, true);
  assert.ok(forcedUnmanaged.steps.some((step) => step.action === 'replace-target'));

  const agentSymlink = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const symlinkTarget = path.join(agentSymlink, 'extensions', 'deepstack-pi');
  const linkDest = tmpDir(t, 'ds-link-dest-');
  fs.mkdirSync(path.dirname(symlinkTarget), { recursive: true });
  fs.symlinkSync(linkDest, symlinkTarget, isWin ? 'junction' : 'dir');
  const blockedSymlink = buildInstallPlan({ host: 'pi', agentDir: agentSymlink, sourceRoot: source });
  assert.equal(blockedSymlink.ok, false);
  assert.equal(blockedSymlink.targetState, 'symlink');
  assert.ok(blockedSymlink.blockers.includes('symlinked-target'));
  const forcedSymlink = buildInstallPlan({ host: 'pi', agentDir: agentSymlink, sourceRoot: source, force: true });
  assert.equal(forcedSymlink.ok, true);

  const agentFile = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const fileTarget = path.join(agentFile, 'extensions', 'deepstack-pi');
  fs.mkdirSync(path.dirname(fileTarget), { recursive: true });
  fs.writeFileSync(fileTarget, 'not a directory');
  const blockedFile = buildInstallPlan({ host: 'pi', agentDir: agentFile, sourceRoot: source });
  assert.equal(blockedFile.ok, false);
  assert.equal(blockedFile.targetState, 'not-directory');
  assert.ok(blockedFile.blockers.includes('non-directory-target'));
  const forcedFile = buildInstallPlan({ host: 'pi', agentDir: agentFile, sourceRoot: source, force: true });
  assert.equal(forcedFile.ok, true);
});

test('buildInstallPlan surfaces source version and entry blockers', (t) => {
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const mismatched = tmpDir(t, 'ds-source-');
  writeFakeSource(mismatched, { version: '0.3.14', extVersion: '0.3.13' });
  const mismatchPlan = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: mismatched });
  assert.equal(mismatchPlan.ok, false);
  assert.ok(mismatchPlan.blockers.includes('version-mismatch:0.3.13!=0.3.14'));

  const empty = tmpDir(t, 'ds-empty-source-');
  const emptyPlan = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: empty });
  assert.equal(emptyPlan.ok, false);
  assert.ok(emptyPlan.blockers.includes('source-version-missing'));
  assert.ok(emptyPlan.blockers.includes('source-entry-missing'));
  assert.ok(emptyPlan.blockers.includes('core-scripts-missing'));
});

test('buildInstallPlan pinned mode requires an immutable source and records git status', (t) => {
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const nonGit = tmpDir(t, 'ds-source-');
  writeFakeSource(nonGit);
  const nonGitPlan = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: nonGit, mode: 'pinned' });
  assert.equal(nonGitPlan.ok, true);
  assert.equal(nonGitPlan.gitStatus, 'NOT_GIT');
  assert.ok(nonGitPlan.steps.some((step) => step.action === 'write-build-manifest'));

  const gitSource = path.join(tmpDir(t, 'ds-git-'), 'src');
  writeFakeSource(gitSource);
  const git = (args) => spawnGit(args, { cwd: gitSource });
  assert.equal(git(['init']).status, 0);
  assert.equal(git(['add', '.']).status, 0);
  const commit = git(['-c', 'user.email=test@local', '-c', 'user.name=test', 'commit', '-m', 'init']);
  assert.equal(commit.status, 0, commit.stderr);

  const onBranch = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: gitSource, mode: 'pinned' });
  assert.equal(onBranch.ok, false);
  assert.equal(onBranch.gitStatus, 'GIT');
  assert.ok(onBranch.blockers.includes('pinned-requires-immutable-source'));

  assert.equal(git(['checkout', '--detach', 'HEAD']).status, 0);
  const detached = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: gitSource, mode: 'pinned' });
  assert.equal(detached.ok, true);
  assert.equal(detached.gitStatus, 'GIT');

  fs.appendFileSync(path.join(gitSource, 'scripts', 'governance-batch.mjs'), '// dirty\n');
  const dirty = buildInstallPlan({ host: 'pi', agentDir, sourceRoot: gitSource, mode: 'pinned' });
  assert.equal(dirty.ok, false);
  assert.ok(dirty.blockers.includes('pinned-requires-immutable-source'));
});

test('installStatus distinguishes NOT_INSTALLED, UNMANAGED and INVALID hosts for all targets', async (t) => {
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const notInstalled = await installStatus({ host: 'pi', agentDir });
  assert.equal(notInstalled.ok, true);
  assert.equal(notInstalled.status, 'NOT_INSTALLED');
  assert.equal(notInstalled.installed, false);
  assert.equal(notInstalled.managed, false);
  assert.equal(notInstalled.healthy, false);
  assert.equal(notInstalled.driftDetected, false);

  assert.equal((await installStatus({ host: 'nope', agentDir })).status, 'INVALID');
  assert.equal((await installStatus({ host: 'pi' })).reason, 'agent-dir-required');
  const mcode = await installStatus({ host: 'minimax-code', agentDir });
  assert.equal(mcode.ok, true);
  assert.equal(mcode.status, 'NOT_INSTALLED');
  assert.equal(mcode.hostFamily, 'minimax');
  assert.equal(mcode.targetDir, path.join(path.resolve(agentDir), 'plugins', 'deepstack'));

  const targetDir = path.join(agentDir, 'extensions', 'deepstack-pi');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'foreign.txt'), 'not managed');
  const unmanaged = await installStatus({ host: 'pi', agentDir });
  assert.equal(unmanaged.status, 'UNMANAGED');
  assert.equal(unmanaged.installed, true);
  assert.equal(unmanaged.managed, false);
  assert.equal(unmanaged.driftDetected, true);
  assert.deepEqual(unmanaged.driftReasons, ['unmanaged-target']);
});

test('CLI usage contract exits 2 with 用法 for help, missing arguments and unknown input', () => {
  for (const args of [[], ['--help'], ['plan'], ['plan', '--host', 'pi'], ['unknown-command'], ['detect', '--bogus']]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status}`);
    const firstLine = String(res.stderr || res.stdout).trim().split(/\r?\n/)[0] || '';
    assert.ok(firstLine.includes('用法：'), `expected usage line for ${JSON.stringify(args)}, got: ${firstLine}`);
  }
});

test('CLI detect honors explicit isolated home and search path', (t) => {
  const home = tmpDir(t, 'ds-home-');
  const bin = tmpDir(t, 'ds-bin-');
  const piPath = writeExecutable(bin, 'pi');
  const res = runCli(['detect', '--home', home, '--search-path', bin, '--compact']);
  const payload = parseStdout(res);
  assert.equal(payload.standalone, true);
  assert.equal(hostById(payload, 'pi').binaryPath, piPath);
  assert.equal(hostById(payload, 'pi').detected, true);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('CLI config resolves defaults, overrides, enforced policy and fails closed on invalid configuration', (t) => {
  const repo = tmpDir(t, 'ds-repo-');
  const defaults = parseStdout(runCli(['config', '--repo', repo, '--compact']));
  assert.equal(defaults.ok, true);
  assert.equal(defaults.status, 'OK');
  assert.equal(defaults.config.advisor.mode, 'off');
  assert.equal(defaults.provenance['advisor.mode'].sources[0].layer, 'default');
  assert.equal(defaults.config.security.bridgeLoopbackOnly, true);
  assert.equal(defaults.enforcedPolicy.externalConnectors, 'off');

  const userConfig = path.join(tmpDir(t, 'ds-cfg-'), 'user.json');
  fs.writeFileSync(userConfig, JSON.stringify({
    advisor: { mode: 'manual', externalSharing: true },
    security: { externalConnectors: 'on', bridgeLoopbackOnly: false },
    hooks: { protectedPaths: [] },
  }));
  const merged = parseStdout(runCli(['config', '--repo', repo, '--user-config', userConfig, '--compact']));
  assert.equal(merged.ok, true);
  assert.equal(merged.config.advisor.mode, 'manual');
  assert.equal(merged.provenance['advisor.mode'].sources[0].layer, 'user');
  assert.equal(merged.config.advisor.externalSharing, false);
  assert.equal(merged.config.security.externalConnectors, 'off');
  assert.equal(merged.config.security.bridgeLoopbackOnly, true);
  assert.ok(merged.conflicts.length >= 3);
  assert.ok(merged.conflicts.every((conflict) => conflict.reason === 'policy-cannot-widen'));
  for (const rule of ENFORCED_PROTECTED_PATHS) {
    assert.ok(merged.config.hooks.protectedPaths.includes(rule), `protectedPaths lost ${rule}`);
  }

  const projectConfig = path.join(repo, 'deepstack.config.json');
  fs.writeFileSync(projectConfig, JSON.stringify({ advisor: { mode: 'sometimes' } }));
  const invalidEnum = runCli(['config', '--repo', repo, '--compact']);
  assert.equal(invalidEnum.status, 1);
  const invalidPayload = JSON.parse(invalidEnum.stdout);
  assert.equal(invalidPayload.ok, false);
  assert.equal(invalidPayload.status, 'INVALID');
  assert.equal(invalidPayload.config, null);
  assert.ok(invalidPayload.errors.length > 0);

  fs.writeFileSync(projectConfig, JSON.stringify({ unexpected: true }));
  const unknownKey = runCli(['config', '--repo', repo, '--compact']);
  assert.equal(unknownKey.status, 1);
  assert.equal(JSON.parse(unknownKey.stdout).status, 'INVALID');

  fs.writeFileSync(projectConfig, '{ bad json');
  const malformed = runCli(['config', '--repo', repo, '--compact']);
  assert.equal(malformed.status, 1);
  const malformedPayload = JSON.parse(malformed.stdout);
  assert.equal(malformedPayload.status, 'INVALID');
  assert.equal(malformedPayload.config, null);
});

test('CLI plan and dry-run install never write; --apply installs the native Pi extension', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');

  const plan = parseStdout(runCli(['plan', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--compact']));
  assert.equal(plan.status, 'PLAN_READY');
  assert.equal(plan.targetState, 'absent');
  assert.equal(fs.existsSync(agentDir), false);

  const dryRun = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--compact']));
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.action, 'install');
  assert.equal(dryRun.applied, false);
  assert.equal(dryRun.status, 'PLAN_READY');
  assert.equal(dryRun.dryRun, true);
  assert.equal(fs.existsSync(agentDir), false);

  const applied = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact']));
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.exitCode, 0);
  assert.equal(applied.native.ok, true);
  assert.equal(applied.targetDir, targetDir);
  const marker = JSON.parse(fs.readFileSync(path.join(targetDir, MANAGED_MARKER), 'utf8'));
  assert.equal(marker.managedBy, 'deepstack-pi-installer');
  assert.equal(marker.version, '0.3.14');
  const loader = fs.readFileSync(path.join(targetDir, 'index.js'), 'utf8');
  const sourceEntryUrl = pathToFileURL(path.join(path.resolve(source), 'extensions', 'deepstack-pi', 'index.js')).href;
  assert.ok(loader.includes('createDeepStackExtension'));
  assert.ok(loader.includes(sourceEntryUrl));

  const status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.ok, true);
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.healthy, true);
  assert.equal(status.driftDetected, false);
  assert.equal(status.version, '0.3.14');
  assert.equal(status.coreVersion, '0.3.14');
  assert.equal(status.installMode, 'dev-link');
  assert.equal(status.deepstackRoot, path.resolve(source));
  assert.ok(typeof status.installedAt === 'string' && status.installedAt.length > 0);

  fs.appendFileSync(path.join(source, 'extensions', 'deepstack-pi', 'index.js'), '// drift\n');
  const entryDrift = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(entryDrift.status, 'INSTALLED_DRIFT');
  assert.equal(entryDrift.healthy, false);
  assert.ok(entryDrift.driftReasons.includes('entry-content-drift'));

  writeFakeSource(source, { version: '0.3.15' });
  const versionDrift = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(versionDrift.status, 'INSTALLED_DRIFT');
  assert.ok(versionDrift.driftReasons.includes('extension-version-drift'));
  assert.ok(versionDrift.driftReasons.includes('core-version-drift'));
});

test('CLI install --apply refuses unmanaged targets without force and blocks incomplete minimax sources', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'keep.txt'), 'user data');

  const blockedDryRun = runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--compact']);
  assert.equal(blockedDryRun.status, 1);
  const blockedPlan = JSON.parse(blockedDryRun.stdout);
  assert.equal(blockedPlan.ok, false);
  assert.equal(blockedPlan.status, 'BLOCKED');
  assert.ok(blockedPlan.blockers.includes('unmanaged-target'));

  const blockedApply = runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact']);
  assert.equal(blockedApply.status, 1);
  const blockedApplyPayload = JSON.parse(blockedApply.stdout);
  assert.equal(blockedApplyPayload.ok, false);
  assert.equal(blockedApplyPayload.applied, false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'user data');
  assert.equal(fs.existsSync(path.join(targetDir, MANAGED_MARKER)), false);

  const forced = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--force', '--compact']));
  assert.equal(forced.ok, true);
  assert.equal(forced.applied, true);
  assert.equal(fs.existsSync(path.join(targetDir, 'keep.txt')), false);
  assert.equal(fs.existsSync(path.join(targetDir, MANAGED_MARKER)), true);

  const mcodeAgent = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-mcode');
  const mcode = runCli(['install', '--host', 'minimax-code', '--agent-dir', mcodeAgent, '--source-root', source, '--apply', '--compact']);
  assert.equal(mcode.status, 1);
  const mcodePayload = JSON.parse(mcode.stdout);
  assert.equal(mcodePayload.ok, false);
  assert.equal(mcodePayload.applied, false);
  assert.ok(mcodePayload.plan.blockers.includes('minimax-template-version-missing'));
  assert.equal(fs.existsSync(mcodeAgent), false);
});

test('CLI plan against the real source tree is ready for the Pi family', (t) => {
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent');
  const plan = parseStdout(runCli(['plan', '--host', 'pi-web', '--agent-dir', agentDir, '--source-root', root, '--compact']));
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'PLAN_READY');
  assert.equal(plan.targetState, 'absent');
  assert.equal(fs.existsSync(agentDir), false);
});

test('standalone CLI commands run against a fresh isolated profile without external credentials', (t) => {
  const home = tmpDir(t, 'ds-iso-home-');
  const emptyBin = tmpDir(t, 'ds-iso-bin-');
  const repo = tmpDir(t, 'ds-iso-repo-');
  const agentDir = path.join(home, 'not-created-agent');
  const env = { ...process.env };
  for (const key of [
    'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'PI_CODING_AGENT_DIR', 'MINIMAX_HOME', 'DEEPSTACK_HOST_ACCEPTANCE',
    'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY',
    'MINIMAX_API_KEY', 'DEEPSEEK_API_KEY',
  ]) delete env[key];
  env.HOME = home;
  env.USERPROFILE = home;
  env.TMPDIR = home;
  env.TEMP = home;
  env.TMP = home;

  const run = (args) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: repo, encoding: 'utf8', shell: false, timeout: 60_000, env,
  });

  const detectRes = run(['detect', '--search-path', emptyBin, '--compact']);
  const detected = parseStdout(detectRes);
  assert.equal(detected.standalone, true);
  assert.equal(detected.externalAccountsRequired, false);
  assert.ok(detected.hosts.every((host) => host.detected === false));
  assert.ok(detected.hosts.every((host) => host.profile.path.startsWith(home)));

  const configRes = run(['config', '--repo', repo, '--compact']);
  const config = parseStdout(configRes);
  assert.equal(config.ok, true);
  assert.equal(config.status, 'OK');

  const planRes = run(['plan', '--host', 'pi', '--agent-dir', agentDir, '--source-root', root, '--compact']);
  const plan = parseStdout(planRes);
  assert.equal(plan.status, 'PLAN_READY');

  const statusRes = run(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']);
  const status = parseStdout(statusRes);
  assert.equal(status.status, 'NOT_INSTALLED');

  assert.deepEqual(fs.readdirSync(home), []);
});

test('CLI pinned install verifies its build manifest in status and reports closure drift', (t) => {
  const source = tmpDir(t, 'ds-pinned-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pinned');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');

  const applied = parseStdout(runCli([
    'install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source,
    '--mode', 'pinned', '--apply', '--compact',
  ]));
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.mode, 'pinned');
  assert.equal(applied.native.installMode, 'pinned');
  const marker = JSON.parse(fs.readFileSync(path.join(targetDir, MANAGED_MARKER), 'utf8'));
  assert.equal(marker.installMode, 'pinned');
  assert.match(marker.manifestSha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(marker.artifactCount) && marker.artifactCount >= 5);
  assert.equal(fs.existsSync(path.join(targetDir, 'build-manifest.json')), true);
  const loader = fs.readFileSync(path.join(targetDir, 'index.js'), 'utf8');
  assert.ok(loader.includes(marker.manifestSha256));
  assert.ok(loader.includes(marker.entrySha256));

  const healthy = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(healthy.status, 'INSTALLED_HEALTHY');
  assert.equal(healthy.healthy, true);
  assert.equal(healthy.installMode, 'pinned');
  assert.deepEqual(healthy.driftReasons, []);

  // Mutate a closure file without touching the entry or git state: only manifest verification catches it.
  fs.appendFileSync(path.join(source, 'scripts', 'governance-batch.mjs'), '// tampered\n');
  const drifted = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(drifted.status, 'INSTALLED_DRIFT');
  assert.equal(drifted.healthy, false);
  assert.ok(drifted.driftReasons.some((reason) => reason.startsWith('manifest-drift:')), JSON.stringify(drifted.driftReasons));

  fs.rmSync(path.join(targetDir, 'build-manifest.json'));
  const missing = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(missing.status, 'INSTALLED_DRIFT');
  assert.ok(missing.driftReasons.includes('build-manifest-missing'));

  // A hand-edited pinned marker without deepstackRoot must not report healthy.
  const markerPath = path.join(targetDir, MANAGED_MARKER);
  const tampered = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  delete tampered.deepstackRoot;
  fs.writeFileSync(markerPath, JSON.stringify(tampered));
  const noRoot = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(noRoot.status, 'INSTALLED_DRIFT');
  assert.ok(noRoot.driftReasons.includes('source-root-missing'));
});


function cloneSource(t, { version = '0.3.14' } = {}) {
  const dir = path.join(tmpDir(t, 'ds-clone-'), 'src');
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['skills', 'docs', 'evals', 'lib', 'adapters', 'scripts', 'extensions']) {
    fs.cpSync(path.join(root, rel), path.join(dir, rel), { recursive: true });
  }
  for (const file of ['package.json', 'plugin.json']) {
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  const bump = (rel) => {
    const p = path.join(dir, rel);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    data.version = version;
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
  };
  for (const rel of [
    'package.json',
    'plugin.json',
    'extensions/deepstack-pi/package.json',
    'adapters/minimax-code/deepstack-console/.minimax-plugin/plugin.json',
    'adapters/minimax-code/deepstack-console/package.json',
  ]) bump(rel);
  return dir;
}

test('minimax user-profile paths require explicit opt-in detection without touching host data', () => {
  assert.equal(isMinimaxUserProfilePath('/Users/someone/.minimax', { home: '/Users/someone' }), true);
  assert.equal(isMinimaxUserProfilePath('/Users/someone/.minimax/plugins/deepstack', { home: '/Users/someone' }), true);
  assert.equal(isMinimaxUserProfilePath('/tmp/agent', { home: '/Users/someone' }), false);
  assert.equal(isMinimaxUserProfilePath('', { home: '/Users/someone' }), false);
});

test('minimax-code install, status, upgrade, rollback and uninstall round-trip with owned backup', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-minimax');
  const targetDir = path.join(path.resolve(agentDir), 'plugins', 'deepstack');
  const backupDir = path.join(path.resolve(agentDir), '.deepstack.previous');

  const plan = parseStdout(runCli(['plan', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceA, '--compact']));
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'PLAN_READY');
  assert.equal(plan.hostFamily, 'minimax');
  assert.equal(plan.targetDir, targetDir);
  assert.equal(plan.backupDir, backupDir);
  assert.equal(plan.sharedProfile.dedup, 'minimax-single-plugin-target');
  assert.ok(plan.steps.some((step) => step.action === 'stage-minimax-package'));
  assert.equal(fs.existsSync(agentDir), false);

  const dryInstall = parseStdout(runCli(['install', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceA, '--compact']));
  assert.equal(dryInstall.applied, false);
  assert.equal(dryInstall.status, 'PLAN_READY');
  assert.equal(fs.existsSync(agentDir), false);

  const notInstalledUninstall = parseStdout(runCli(['uninstall', '--host', 'minimax-code', '--agent-dir', agentDir, '--apply', '--compact']));
  assert.equal(notInstalledUninstall.ok, true);
  assert.equal(notInstalledUninstall.status, 'NOT_INSTALLED');

  const installed = parseStdout(runCli(['install', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact']));
  assert.equal(installed.ok, true);
  assert.equal(installed.applied, true);
  assert.equal(installed.hostFamily, 'minimax');
  assert.equal(installed.targetDir, targetDir);
  assert.equal(installed.version, '0.3.14');
  assert.equal(installed.marker.managedBy, 'deepstack-mcode-installer');
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(targetDir, '.minimax-plugin', 'plugin.json'), 'utf8'));
  assert.equal(pluginManifest.version, '0.3.14');
  assert.ok(pluginManifest.skills.length > 0);
  assert.equal(fs.existsSync(path.join(targetDir, 'miniapp', 'node', 'mcp-entry.mjs')), true);
  assert.equal(fs.existsSync(path.join(targetDir, MANAGED_MARKER)), true);

  let status = parseStdout(runCli(['status', '--host', 'minimax-code', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.hostFamily, 'minimax');
  assert.equal(status.version, '0.3.14');
  assert.equal(status.coreVersion, '0.3.14');
  assert.equal(status.installMode, 'dev-link');
  assert.equal(status.deepstackRoot, path.resolve(sourceA));
  assert.deepEqual(status.driftReasons, []);

  const upgradeDry = parseStdout(runCli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--compact']));
  assert.equal(upgradeDry.ok, true);
  assert.equal(upgradeDry.status, 'PLAN_READY');
  assert.equal(upgradeDry.fromVersion, '0.3.14');
  assert.equal(upgradeDry.version, '0.3.15');
  assert.equal(fs.existsSync(backupDir), false);

  const upgraded = parseStdout(runCli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.applied, true);
  assert.equal(upgraded.fromVersion, '0.3.14');
  assert.equal(upgraded.version, '0.3.15');
  assert.equal(fs.existsSync(backupDir), true);
  // MCode scans <agentDir>/plugins/* including hidden directories; the backup must stay outside it.
  assert.equal(path.dirname(backupDir), path.resolve(agentDir));
  assert.equal(fs.existsSync(path.join(path.resolve(agentDir), 'plugins', '.deepstack.previous')), false);
  const backupMarker = JSON.parse(fs.readFileSync(path.join(backupDir, MANAGED_MARKER), 'utf8'));
  assert.equal(backupMarker.version, '0.3.14');
  status = parseStdout(runCli(['status', '--host', 'minimax-code', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.version, '0.3.15');

  const rollbackDry = parseStdout(runCli(['rollback', '--host', 'minimax-code', '--agent-dir', agentDir, '--repo', repo, '--compact']));
  assert.equal(rollbackDry.ok, true);
  assert.equal(rollbackDry.restoreVersion, '0.3.14');
  assert.equal(rollbackDry.currentVersion, '0.3.15');
  const rolledBack = parseStdout(runCli(['rollback', '--host', 'minimax-code', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.restoredVersion, '0.3.14');
  assert.equal(fs.existsSync(backupDir), false);
  const afterManifest = JSON.parse(fs.readFileSync(path.join(targetDir, '.minimax-plugin', 'plugin.json'), 'utf8'));
  assert.equal(afterManifest.version, '0.3.14');
  status = parseStdout(runCli(['status', '--host', 'minimax-code', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.version, '0.3.14');

  const secondRollback = runCli(['rollback', '--host', 'minimax-code', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(secondRollback.status, 1);
  assert.ok(JSON.parse(secondRollback.stdout).plan.blockers.includes('no-rollback-backup'));

  const uninstallDry = parseStdout(runCli(['uninstall', '--host', 'minimax-code', '--agent-dir', agentDir, '--repo', repo, '--compact']));
  assert.equal(uninstallDry.ok, true);
  assert.equal(uninstallDry.status, 'PLAN_READY');
  assert.equal(fs.existsSync(targetDir), true);
  const uninstalled = parseStdout(runCli(['uninstall', '--host', 'minimax-code', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.removed, true);
  assert.equal(uninstalled.locksUntouched, true);
  assert.equal(fs.existsSync(targetDir), false);
  status = parseStdout(runCli(['status', '--host', 'minimax-code', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'NOT_INSTALLED');
});

test('Pi-family upgrade and rollback restore the previous managed install and uninstall keeps safe-rollback guard', (t) => {
  const sourceA = tmpDir(t, 'ds-pi-upgrade-a-');
  writeFakeSource(sourceA, { version: '0.3.14' });
  const sourceB = tmpDir(t, 'ds-pi-upgrade-b-');
  writeFakeSource(sourceB, { version: '0.3.15' });
  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-upgrade');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');
  const backupDir = path.join(path.resolve(agentDir), '.deepstack-pi.previous');

  const installed = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact']));
  assert.equal(installed.ok, true);
  assert.equal(installed.applied, true);

  const upgradeDry = parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--compact']));
  assert.equal(upgradeDry.ok, true);
  assert.equal(upgradeDry.fromVersion, '0.3.14');
  assert.equal(upgradeDry.version, '0.3.15');
  assert.equal(fs.existsSync(backupDir), false);

  const upgraded = parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.applied, true);
  assert.equal(upgraded.fromVersion, '0.3.14');
  assert.equal(upgraded.version, '0.3.15');
  assert.equal(fs.existsSync(backupDir), true);
  // Pi extension discovery scans <agentDir>/extensions; backup must stay outside it.
  assert.equal(path.dirname(backupDir), path.resolve(agentDir));
  assert.equal(fs.existsSync(path.join(path.resolve(agentDir), 'extensions', '.deepstack-pi.previous')), false);
  let status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.version, '0.3.15');
  assert.equal(status.deepstackRoot, path.resolve(sourceB));

  const rolledBack = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.restoredVersion, '0.3.14');
  assert.equal(fs.existsSync(backupDir), false);
  status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.version, '0.3.14');
  assert.equal(status.deepstackRoot, path.resolve(sourceA));

  const safeUninstall = runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--compact']);
  assert.equal(safeUninstall.status, 1);
  const safePayload = JSON.parse(safeUninstall.stdout);
  assert.equal(safePayload.ok, false);
  assert.equal(safePayload.status, 'BLOCKED');
  assert.ok(safePayload.plan.blockers.includes('repo-not-checked'));
  assert.equal(fs.existsSync(targetDir), true);

  const forced = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--force-remove', '--compact']));
  assert.equal(forced.ok, true);
  assert.equal(forced.uninstallMode, 'force-remove');
  assert.equal(forced.locksUntouched, true);
  assert.equal(fs.existsSync(targetDir), false);
  status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'NOT_INSTALLED');
});

test('upgrade refuses unmanaged targets without creating a backup', (t) => {
  const source = tmpDir(t, 'ds-source-');
  writeFakeSource(source);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-unmanaged-upgrade');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'keep.txt'), 'user data');
  const res = runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--compact']);
  assert.equal(res.status, 1);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.ok(payload.blockers.includes('unmanaged-target'));
  assert.equal(fs.existsSync(path.join(path.resolve(agentDir), '.deepstack-pi.previous')), false);
  assert.equal(fs.existsSync(path.join(path.resolve(agentDir), 'extensions', '.deepstack-pi.previous')), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'user data');
});


test('Pi-family install stages the canonical skills closure into the managed target', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-skills');
  const targetDir = path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi');
  const applied = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact']));
  assert.equal(applied.ok, true);
  const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.pi.skills, ['./skills']);
  assert.equal(fs.existsSync(path.join(targetDir, 'skills', 'deepstack', 'SKILL.md')), true);
  const skillDirs = fs.readdirSync(path.join(targetDir, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  assert.ok(skillDirs >= 1);
  assert.ok(fs.readdirSync(path.join(targetDir, 'docs')).length >= 1);
  const marker = JSON.parse(fs.readFileSync(path.join(targetDir, MANAGED_MARKER), 'utf8'));
  assert.ok(marker.skillsCount >= 1);
  const status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  fs.rmSync(path.join(targetDir, 'skills', 'deepstack'), { recursive: true, force: true });
  const drift = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(drift.status, 'INSTALLED_DRIFT');
  assert.ok(drift.driftReasons.includes('skills-missing'));

  assert.equal(fs.existsSync(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(agentDir, 'skills', 'deepstack', '.deepstack-owned.json')), true);
  fs.rmSync(path.join(agentDir, 'skills', 'deepstack', 'SKILL.md'), { force: true });
  const agentDrift = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(agentDrift.status, 'INSTALLED_DRIFT');
  assert.ok(agentDrift.driftReasons.includes('agent-skills-missing'));
  const uninstall = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--force-remove', '--compact']));
  assert.equal(uninstall.ok, true);
  assert.equal(uninstall.agentResourcesCleaned.removedSkills.includes('deepstack'), true);
  assert.equal(fs.existsSync(path.join(agentDir, 'skills', 'deepstack')), false);
});

test('Pi-family install refuses to overwrite unmanaged agent-dir skills without force', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-conflict');
  const foreignSkill = path.join(agentDir, 'skills', 'deepstack');
  fs.mkdirSync(foreignSkill, { recursive: true });
  fs.writeFileSync(path.join(foreignSkill, 'SKILL.md'), 'user custom skill\n');
  const plan = runCli(['plan', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--compact']);
  assert.equal(plan.status, 1);
  const planPayload = JSON.parse(plan.stdout);
  assert.ok(planPayload.blockers.includes('unmanaged-skill:deepstack'));
  const blocked = runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact']);
  assert.equal(blocked.status, 1);
  assert.equal(fs.readFileSync(path.join(foreignSkill, 'SKILL.md'), 'utf8'), 'user custom skill\n');
  assert.equal(fs.existsSync(path.join(foreignSkill, '.deepstack-owned.json')), false);

  const agentDir2 = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-resource-conflict');
  const foreignDoc = path.join(agentDir2, 'docs', 'HOST-CAPABILITIES.md');
  fs.mkdirSync(path.dirname(foreignDoc), { recursive: true });
  fs.writeFileSync(foreignDoc, 'user custom doc\n');
  const plan2 = runCli(['plan', '--host', 'pi', '--agent-dir', agentDir2, '--source-root', source, '--compact']);
  assert.equal(plan2.status, 1);
  assert.ok(JSON.parse(plan2.stdout).blockers.includes('unmanaged-agent-resource:docs/HOST-CAPABILITIES.md'));
  const blocked2 = runCli(['install', '--host', 'pi', '--agent-dir', agentDir2, '--source-root', source, '--apply', '--compact']);
  assert.equal(blocked2.status, 1);
  assert.equal(fs.readFileSync(foreignDoc, 'utf8'), 'user custom doc\n');
});
test('Pi-family cross-version upgrade replaces managed docs/skills and rollback restores agentDir resources', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const docRel = path.join('docs', 'HOST-CAPABILITIES.md');
  const skillRel = path.join('skills', 'deepstack', 'SKILL.md');
  fs.appendFileSync(path.join(sourceB, docRel), '\n<!-- v15 doc -->\n');
  fs.appendFileSync(path.join(sourceB, skillRel), '\n<!-- v15 skill -->\n');
  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-resource-upgrade');
  const agentDoc = path.join(agentDir, docRel);
  const agentSkill = path.join(agentDir, skillRel);

  const installed = parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact']));
  assert.equal(installed.ok, true);
  assert.equal(fs.readFileSync(agentDoc, 'utf8'), fs.readFileSync(path.join(sourceA, docRel), 'utf8'));
  assert.equal(fs.readFileSync(agentSkill, 'utf8'), fs.readFileSync(path.join(sourceA, skillRel), 'utf8'));

  const upgraded = parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']));
  assert.equal(upgraded.ok, true, 'managed old docs/skills must be replaceable without --force');
  assert.equal(upgraded.version, '0.3.15');
  assert.equal(fs.readFileSync(agentDoc, 'utf8'), fs.readFileSync(path.join(sourceB, docRel), 'utf8'));
  assert.equal(fs.readFileSync(agentSkill, 'utf8'), fs.readFileSync(path.join(sourceB, skillRel), 'utf8'));
  let status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.deepEqual(status.driftReasons, []);

  const rolledBack = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']));
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.agentResourcesRestored, true);
  assert.equal(fs.readFileSync(agentDoc, 'utf8'), fs.readFileSync(path.join(sourceA, docRel), 'utf8'));
  assert.equal(fs.readFileSync(agentSkill, 'utf8'), fs.readFileSync(path.join(sourceA, skillRel), 'utf8'));
  status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.deepEqual(status.driftReasons, []);

  // A locally modified managed doc still requires explicit --force to overwrite.
  fs.appendFileSync(agentDoc, '\nlocal user edit\n');
  const blocked = runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
  assert.equal(blocked.status, 1);
  assert.ok(JSON.parse(blocked.stdout).plan.blockers.includes('unmanaged-agent-resource:docs/HOST-CAPABILITIES.md'));
  const forced = parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--force', '--compact']));
  assert.equal(forced.ok, true);
  assert.equal(forced.version, '0.3.15');
  assert.equal(fs.readFileSync(agentDoc, 'utf8'), fs.readFileSync(path.join(sourceB, docRel), 'utf8'));

  // Content drift inside an installed agent-dir skill is detected, not hidden behind existence checks.
  fs.appendFileSync(agentSkill, '\nlocal skill edit\n');
  status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_DRIFT');
  assert.ok(status.driftReasons.includes('agent-skills-drift'));
});

test('minimax-code plan blocks missing docs closure and mid-stage upgrade failure restores the previous managed install', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const missingDocs = cloneSource(t, { version: '0.3.15' });
  fs.rmSync(path.join(missingDocs, 'docs', 'HOST-CAPABILITIES.md'));
  const missingPlan = runCli(['plan', '--host', 'minimax-code', '--agent-dir', path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-minimax-missing-docs'), '--source-root', missingDocs, '--compact']);
  assert.equal(missingPlan.status, 1);
  assert.ok(JSON.parse(missingPlan.stdout).blockers.includes('minimax-source-missing:docs/HOST-CAPABILITIES.md'));

  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-minimax-failed-upgrade');
  const targetDir = path.join(path.resolve(agentDir), 'plugins', 'deepstack');
  assert.equal(parseStdout(runCli(['install', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact'])).ok, true);

  // Plan still passes (existence check), but staging fails after replacing the target directory.
  const brokenMcp = path.join(sourceB, 'adapters', 'mcp-bridge', 'mcp-stdio-server.mjs');
  fs.rmSync(brokenMcp);
  fs.mkdirSync(brokenMcp);
  const failed = runCli(['upgrade', '--host', 'minimax-code', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact']);
  assert.equal(failed.status, 1);
  const payload = JSON.parse(failed.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.rolledBackOnFailure, true);
  const status = parseStdout(runCli(['status', '--host', 'minimax-code', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_HEALTHY');
  assert.equal(status.version, '0.3.14');
  assert.equal(fs.existsSync(path.join(targetDir, '.minimax-plugin', 'plugin.json')), true);
});
test('Pi-family uninstall refuses path traversal entries in a tampered marker', (t) => {
  const source = cloneSource(t, { version: '0.3.14' });
  const parent = tmpDir(t, 'ds-agent-parent-');
  const agentDir = path.join(parent, 'agent-pi-traversal');
  assert.equal(parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', source, '--apply', '--compact'])).ok, true);
  const markerPath = path.join(agentDir, 'extensions', 'deepstack-pi', MANAGED_MARKER);
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  const victim = path.join(parent, 'victim-outside.txt');
  fs.writeFileSync(victim, 'outside secret\n');
  const victimSha = crypto.createHash('sha256').update(fs.readFileSync(victim)).digest('hex');
  marker.agentResources.files.push({ rel: '../victim-outside.txt', sha256: victimSha });
  const evilDir = path.join(parent, 'evil-owned');
  fs.mkdirSync(evilDir, { recursive: true });
  fs.writeFileSync(path.join(evilDir, 'SKILL.md'), 'evil\n');
  fs.writeFileSync(path.join(evilDir, '.deepstack-owned.json'), JSON.stringify({ managedBy: 'deepstack-pi-installer' }));
  marker.agentResources.skills.push('../evil-owned');
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2));

  const uninstall = parseStdout(runCli(['uninstall', '--host', 'pi', '--agent-dir', agentDir, '--apply', '--force-remove', '--compact']));
  assert.equal(uninstall.ok, true);
  assert.equal(fs.existsSync(victim), true, 'traversal file outside agentDir must never be deleted');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'outside secret\n');
  assert.equal(fs.existsSync(evilDir), true, 'traversal skill dir outside agentDir must never be deleted');
  assert.equal(uninstall.agentResourcesCleaned.removedSkills.includes('deepstack'), true, 'valid owned skills are still cleaned');
});

test('Pi-family rollback refuses to overwrite unmanaged or locally modified agentDir resources without force', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const docRel = path.join('docs', 'HOST-CAPABILITIES.md');
  const skillRel = path.join('skills', 'deepstack', 'SKILL.md');
  fs.appendFileSync(path.join(sourceB, docRel), '\n<!-- v15 doc -->\n');
  fs.appendFileSync(path.join(sourceB, skillRel), '\n<!-- v15 skill -->\n');
  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-rollback-conflict');
  assert.equal(parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact'])).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);

  const skillDir = path.join(agentDir, 'skills', 'deepstack');
  fs.rmSync(skillDir, { recursive: true, force: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'user unmanaged skill\n');
  const agentDoc = path.join(agentDir, docRel);
  fs.appendFileSync(agentDoc, '\nlocal user edit\n');

  const dry = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--compact']);
  assert.equal(dry.status, 1);
  assert.ok(JSON.parse(dry.stdout).blockers.includes('unmanaged-skill:deepstack'));
  const blocked = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(blocked.status, 1);
  const payload = JSON.parse(blocked.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.status, 'BLOCKED');
  assert.ok(payload.plan.blockers.includes('unmanaged-skill:deepstack'));
  assert.ok(payload.plan.blockers.includes('unmanaged-agent-resource:docs/HOST-CAPABILITIES.md'));
  assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), 'user unmanaged skill\n');
  assert.ok(fs.readFileSync(agentDoc, 'utf8').includes('local user edit'));

  const forced = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--force', '--compact']));
  assert.equal(forced.ok, true);
  assert.equal(forced.restoredVersion, '0.3.14');
  assert.equal(forced.agentResourcesRestored, true);
  assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), fs.readFileSync(path.join(sourceA, skillRel), 'utf8'));
  assert.equal(fs.readFileSync(agentDoc, 'utf8'), fs.readFileSync(path.join(sourceA, docRel), 'utf8'));
});
test('Pi-family rollback blocks local edits inside owned skill dirs without force', (t) => {
  const sourceA = cloneSource(t, { version: '0.3.14' });
  const sourceB = cloneSource(t, { version: '0.3.15' });
  const skillRel = path.join('skills', 'deepstack', 'SKILL.md');
  fs.appendFileSync(path.join(sourceB, skillRel), '\n<!-- v15 skill -->\n');
  const repo = makeCleanRepo(t);
  const agentDir = path.join(tmpDir(t, 'ds-agent-parent-'), 'agent-pi-skill-edit-rollback');
  const skillFile = path.join(agentDir, skillRel);
  assert.equal(parseStdout(runCli(['install', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceA, '--apply', '--compact'])).ok, true);
  assert.equal(parseStdout(runCli(['upgrade', '--host', 'pi', '--agent-dir', agentDir, '--source-root', sourceB, '--repo', repo, '--apply', '--compact'])).ok, true);
  fs.appendFileSync(skillFile, '\nlocal skill edit\n');
  const status = parseStdout(runCli(['status', '--host', 'pi', '--agent-dir', agentDir, '--compact']));
  assert.equal(status.status, 'INSTALLED_DRIFT');
  assert.ok(status.driftReasons.includes('agent-skills-drift'));

  const dry = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--compact']);
  assert.equal(dry.status, 1);
  assert.ok(JSON.parse(dry.stdout).blockers.includes('modified-agent-skill:deepstack'));
  const blocked = runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--compact']);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).status, 'BLOCKED');
  assert.ok(fs.readFileSync(skillFile, 'utf8').includes('local skill edit'));
  const forced = parseStdout(runCli(['rollback', '--host', 'pi', '--agent-dir', agentDir, '--repo', repo, '--apply', '--force', '--compact']));
  assert.equal(forced.ok, true);
  assert.equal(forced.restoredVersion, '0.3.14');
  assert.equal(fs.readFileSync(skillFile, 'utf8'), fs.readFileSync(path.join(sourceA, skillRel), 'utf8'));
});
