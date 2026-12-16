import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  detectHosts,
  buildInstallPlan,
  installStatus,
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

test('buildInstallPlan rejects invalid inputs and blocks unsupported native hosts', (t) => {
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
  assert.deepEqual(mcode.blockers, ['host-install-not-supported-in-r1']);
  assert.equal(mcode.targetDir, path.join(path.resolve(agentDir), 'extensions', 'deepstack-pi'));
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

test('installStatus distinguishes NOT_INSTALLED, UNMANAGED, INVALID and BLOCKED hosts', async (t) => {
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
  assert.equal(mcode.ok, false);
  assert.equal(mcode.status, 'BLOCKED');
  assert.equal(mcode.reason, 'host-status-not-supported-in-r1');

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

test('CLI install --apply refuses unmanaged targets without force and blocks unsupported hosts', (t) => {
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
  assert.ok(mcodePayload.plan.blockers.includes('host-install-not-supported-in-r1'));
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
});
