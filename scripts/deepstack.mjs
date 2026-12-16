#!/usr/bin/env node
/**
 * Unified DeepStack CLI foundation (v0.3.15 R1–R2).
 * Commands: detect | plan | status | install | upgrade | rollback | uninstall | config.
 * Deterministic JSON output; zero network dependencies; explicit --agent-dir required for
 * any host path (never defaults to ~/.pi or ~/.minimax).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  detectHosts,
  buildInstallPlan,
  buildUpgradePlan,
  buildRollbackPlan,
  buildUninstallPlan,
  installStatus,
  createBackup,
  restoreBackup,
  uninstallManagedTarget,
  writeMinimaxMarker,
} from '../lib/installer.mjs';
import { loadEffectiveConfigAsync } from '../lib/effective-config.mjs';
import { stageMiniMaxPackage } from '../adapters/minimax-code/stage-package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(ROOT, 'extensions', 'deepstack-pi', 'install.mjs');

function usage() {
  console.error('用法：node scripts/deepstack.mjs <detect|plan|status|install|upgrade|rollback|uninstall|config> [选项]');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    command: null, json: false, compact: false, apply: false, force: false,
    forceRemove: false, allowUserProfile: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') usage();
    if (arg === '--json') opts.json = true;
    else if (arg === '--compact') opts.compact = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--force-remove') opts.forceRemove = true;
    else if (arg === '--allow-user-profile') opts.allowUserProfile = true;
    else if (['--host', '--agent-dir', '--source-root', '--mode', '--repo', '--home', '--search-path', '--user-config', '--host-config'].includes(arg)) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[++i];
      if (!value || value.startsWith('--')) usage();
      opts[key] = value;
    } else if (!arg.startsWith('-') && !opts.command) opts.command = arg;
    else usage();
  }
  if (!opts.command) usage();
  return opts;
}

function emit(payload, compact) {
  console.log(JSON.stringify(payload, null, compact ? 0 : 2));
}

function runNativeInstaller(args, cwd) {
  const res = spawnSync(process.execPath, [INSTALLER, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: 120_000,
    env: process.env,
  });
  let native = null;
  try { native = JSON.parse(String(res.stdout || '').trim()); } catch { /* keep raw below */ }
  return {
    native,
    stderr: res.stderr ? String(res.stderr).trim().slice(0, 1000) : '',
    exitCode: res.status,
    ok: res.status === 0 && native?.ok === true,
  };
}

function cleanPartialTarget(plan) {
  if (plan && (plan.targetState === 'absent' || plan.targetState === 'managed')) {
    try { fs.rmSync(plan.targetDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts.command;

  if (command === 'detect') {
    const env = { ...process.env };
    if (opts.home) env.HOME = path.resolve(opts.home);
    if (opts.searchPath) env.PATH = opts.searchPath;
    emit(detectHosts({ env }), opts.compact);
    return;
  }

  if (command === 'config') {
    const repoRoot = path.resolve(opts.repo || process.cwd());
    const result = await loadEffectiveConfigAsync({
      repoRoot,
      userConfigPath: opts.userConfig ? path.resolve(opts.userConfig) : null,
      hostConfigPath: opts.hostConfig ? path.resolve(opts.hostConfig) : null,
    });
    emit(result, opts.compact);
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === 'plan') {
    if (!opts.host || !opts.agentDir) usage();
    const plan = buildInstallPlan({
      host: opts.host,
      agentDir: opts.agentDir,
      sourceRoot: opts.sourceRoot ? path.resolve(opts.sourceRoot) : ROOT,
      mode: opts.mode || 'dev-link',
      force: opts.force,
      allowUserProfile: opts.allowUserProfile,
    });
    emit(plan, opts.compact);
    if (!plan.ok) process.exit(1);
    return;
  }

  if (command === 'status') {
    if (!opts.host || !opts.agentDir) usage();
    const status = await installStatus({
      host: opts.host,
      agentDir: opts.agentDir,
      sourceRoot: opts.sourceRoot ? path.resolve(opts.sourceRoot) : null,
    });
    emit(status, opts.compact);
    if (!status.ok) process.exit(1);
    return;
  }

  if (command === 'install') {
    if (!opts.host || !opts.agentDir) usage();
    const sourceRoot = opts.sourceRoot ? path.resolve(opts.sourceRoot) : ROOT;
    const mode = opts.mode || 'dev-link';
    const plan = buildInstallPlan({
      host: opts.host,
      agentDir: opts.agentDir,
      sourceRoot,
      mode,
      force: opts.force,
      allowUserProfile: opts.allowUserProfile,
    });
    if (!opts.apply) {
      emit({ ...plan, action: 'install', applied: false, note: 'dry-run plan; pass --apply to execute the install' }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'install', applied: false, status: 'BLOCKED', plan }, opts.compact);
      process.exit(1);
    }
    if (plan.hostFamily === 'minimax') {
      try {
        const staged = stageMiniMaxPackage(plan.targetDir, {
          version: plan.version,
          sourceRoot,
          allowUserProfile: opts.allowUserProfile === true,
        });
        const marker = writeMinimaxMarker({
          targetDir: plan.targetDir,
          installMode: mode,
          version: plan.version,
          coreVersion: plan.coreVersion,
          deepstackRoot: sourceRoot,
        });
        emit({
          ok: true, action: 'install', applied: true, host: plan.host, hostFamily: plan.hostFamily,
          agentDir: plan.agentDir, targetDir: plan.targetDir, mode, version: plan.version,
          coreVersion: plan.coreVersion, staged, marker,
        }, opts.compact);
      } catch (error) {
        cleanPartialTarget(plan);
        emit({ ok: false, action: 'install', applied: false, reason: error?.message || String(error) }, opts.compact);
        process.exit(1);
      }
      return;
    }
    if (!fs.existsSync(INSTALLER)) {
      emit({ ok: false, action: 'install', applied: false, reason: 'native-installer-missing' }, opts.compact);
      process.exit(1);
    }
    const ran = runNativeInstaller([
      '--agent-dir', plan.agentDir,
      '--install',
      '--mode', mode,
      '--source-root', sourceRoot,
      ...(opts.force ? ['--force'] : []),
      '--compact',
    ], sourceRoot);
    emit({
      ok: ran.ok,
      action: 'install',
      applied: ran.ok,
      host: plan.host,
      hostFamily: plan.hostFamily,
      agentDir: plan.agentDir,
      targetDir: plan.targetDir,
      mode,
      plan,
      native: ran.native,
      stderr: ran.stderr,
      exitCode: ran.exitCode,
    }, opts.compact);
    process.exit(ran.ok ? 0 : (ran.exitCode && ran.exitCode !== 0 ? ran.exitCode : 1));
  }

  if (command === 'upgrade') {
    if (!opts.host || !opts.agentDir) usage();
    const sourceRoot = opts.sourceRoot ? path.resolve(opts.sourceRoot) : ROOT;
    const mode = opts.mode || 'dev-link';
    const plan = buildUpgradePlan({
      host: opts.host,
      agentDir: opts.agentDir,
      sourceRoot,
      mode,
      force: opts.force,
      allowUserProfile: opts.allowUserProfile,
    });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to execute the upgrade' }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'upgrade', applied: false, status: 'BLOCKED', plan }, opts.compact);
      process.exit(1);
    }
    const backup = createBackup({ host: plan.host, agentDir: plan.agentDir });
    if (!backup.ok) {
      emit({ ok: false, action: 'upgrade', applied: false, reason: backup.reason, plan }, opts.compact);
      process.exit(1);
    }
    if (plan.hostFamily === 'pi') {
      const ran = runNativeInstaller([
        '--agent-dir', plan.agentDir,
        '--install',
        '--mode', mode,
        '--source-root', sourceRoot,
        ...(opts.force ? ['--force'] : []),
        '--compact',
      ], sourceRoot);
      if (!ran.ok) {
        const restored = restoreBackup({ host: plan.host, agentDir: plan.agentDir, allowUnmanagedTarget: true, force: true });
        emit({
          ok: false, action: 'upgrade', applied: false, host: plan.host, agentDir: plan.agentDir,
          targetDir: plan.targetDir, backupDir: backup.backupDir, native: ran.native,
          stderr: ran.stderr, exitCode: ran.exitCode, rolledBackOnFailure: restored.ok === true,
          restoreReason: restored.ok === true ? null : restored.reason || null,
          agentResourcesRestored: restored.agentResourcesRestored === true,
        }, opts.compact);
        process.exit(1);
      }
      emit({
        ok: true, action: 'upgrade', applied: true, host: plan.host, hostFamily: plan.hostFamily,
        agentDir: plan.agentDir, targetDir: plan.targetDir, backupDir: backup.backupDir,
        fromVersion: plan.fromVersion, version: plan.version, mode, native: ran.native,
      }, opts.compact);
      return;
    }
    try {
      const staged = stageMiniMaxPackage(plan.targetDir, {
        version: plan.version,
        sourceRoot,
        allowUserProfile: opts.allowUserProfile === true,
      });
      const marker = writeMinimaxMarker({
        targetDir: plan.targetDir,
        installMode: mode,
        version: plan.version,
        coreVersion: plan.coreVersion,
        deepstackRoot: sourceRoot,
      });
      emit({
        ok: true, action: 'upgrade', applied: true, host: plan.host, hostFamily: plan.hostFamily,
        agentDir: plan.agentDir, targetDir: plan.targetDir, backupDir: backup.backupDir,
        fromVersion: plan.fromVersion, version: plan.version, mode, staged, marker,
      }, opts.compact);
    } catch (error) {
      const restored = restoreBackup({ host: plan.host, agentDir: plan.agentDir, allowUnmanagedTarget: true });
      emit({
        ok: false, action: 'upgrade', applied: false, reason: error?.message || String(error),
        rolledBackOnFailure: restored.ok === true,
        restoreReason: restored.ok === true ? null : restored.reason || null,
        agentResourcesRestored: restored.agentResourcesRestored === true,
      }, opts.compact);
      process.exit(1);
    }
    return;
  }

  if (command === 'rollback') {
    if (!opts.host || !opts.agentDir) usage();
    const plan = buildRollbackPlan({ host: opts.host, agentDir: opts.agentDir, force: opts.force === true });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to restore the previous install' }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'rollback', applied: false, status: 'BLOCKED', plan }, opts.compact);
      process.exit(1);
    }
    const restored = restoreBackup({ host: plan.host, agentDir: plan.agentDir, force: opts.force === true });
    if (!restored.ok) {
      emit({
        ok: false, action: 'rollback', applied: false, reason: restored.reason,
        blockers: restored.blockers || [], plan,
      }, opts.compact);
      process.exit(1);
    }
    emit({
      ok: true, action: 'rollback', applied: true, host: plan.host, hostFamily: plan.hostFamily,
      agentDir: plan.agentDir, targetDir: plan.targetDir,
      fromVersion: plan.currentVersion, restoredVersion: restored.restoredVersion,
      agentResourcesRestored: restored.agentResourcesRestored === true,
    }, opts.compact);
    return;
  }

  if (command === 'uninstall') {
    if (!opts.host || !opts.agentDir) usage();
    const plan = buildUninstallPlan({
      host: opts.host,
      agentDir: opts.agentDir,
      forceRemove: opts.forceRemove,
      force: opts.force,
    });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to execute uninstall' }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (plan.status === 'NOT_INSTALLED') {
      emit({
        ok: true, action: 'uninstall', applied: false, removed: false, status: 'NOT_INSTALLED',
        host: plan.host, targetDir: plan.targetDir,
      }, opts.compact);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'uninstall', applied: false, status: 'BLOCKED', plan }, opts.compact);
      process.exit(1);
    }
    if (plan.hostFamily === 'pi') {
      const ran = runNativeInstaller([
        '--agent-dir', plan.agentDir,
        '--uninstall',
        ...(opts.forceRemove ? ['--force-remove'] : []),
        ...(opts.repo ? ['--repo', path.resolve(opts.repo)] : []),
        ...(opts.force ? ['--force'] : []),
        '--compact',
      ], ROOT);
      emit({
        ok: ran.ok,
        action: 'uninstall',
        applied: ran.ok,
        host: plan.host,
        hostFamily: plan.hostFamily,
        agentDir: plan.agentDir,
        targetDir: plan.targetDir,
        uninstallMode: opts.forceRemove ? 'force-remove' : 'safe-rollback',
        backupRetained: fs.existsSync(plan.backupDir),
        locksUntouched: true,
        agentResourcesCleaned: ran.native?.agentResourcesCleaned ?? null,
        native: ran.native,
        stderr: ran.stderr,
        exitCode: ran.exitCode,
      }, opts.compact);
      process.exit(ran.ok ? 0 : (ran.exitCode && ran.exitCode !== 0 ? ran.exitCode : 1));
    }
    const res = uninstallManagedTarget({ host: plan.host, agentDir: plan.agentDir, force: opts.force });
    emit({
      ok: res.ok === true,
      action: 'uninstall',
      applied: res.ok === true,
      removed: res.removed === true,
      uninstallMode: opts.forceRemove ? 'force-remove' : 'owned-removal',
      host: plan.host,
      hostFamily: plan.hostFamily,
      agentDir: plan.agentDir,
      targetDir: plan.targetDir,
      backupRetained: res.backupExists === true,
      locksUntouched: true,
      ...(res.ok ? {} : { reason: res.reason }),
    }, opts.compact);
    if (!res.ok) process.exit(1);
    return;
  }

  usage();
}

await main();
