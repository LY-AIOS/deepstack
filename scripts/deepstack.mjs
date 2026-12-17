#!/usr/bin/env node
/**
 * Unified DeepStack CLI foundation (v0.3.15 R1–R2).
 * Commands: detect | plan | status | install | upgrade | rollback | uninstall | config |
 *           controller <status|capabilities|tasks|events|receipts|approvals|propose|message|
 *                     pause|resume|stop|retry|takeover|reconcile|approve>.
 * Deterministic JSON output; zero network dependencies; explicit --agent-dir required for
 * any host path (never defaults to ~/.pi or ~/.minimax).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  detectHosts,
  buildInstallPlan,
  buildUpgradePlan,
  buildRollbackPlan,
  buildUninstallPlan,
  installStatus,
  beginUpgradeTransaction,
  markUpgradeCommitted,
  recoverPendingTransaction,
  restoreBackup,
  uninstallManagedTarget,
  inspectRepoReadiness,
  writeMinimaxMarker,
} from '../lib/installer.mjs';
import { loadEffectiveConfigAsync } from '../lib/effective-config.mjs';
import { stageMiniMaxPackage } from '../adapters/minimax-code/stage-package.mjs';
import {
  COMMAND_KINDS,
  createControllerSdk,
  createLocalControllerProvider,
  listLocalTasksAsync,
  resolveDeepstackStateDirAsync,
} from '../lib/controller-sdk.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(ROOT, 'extensions', 'deepstack-pi', 'install.mjs');

function usage() {
  console.error('用法：node scripts/deepstack.mjs <detect|plan|status|install|upgrade|rollback|uninstall|config|controller> [选项]');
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
    else if (['--host', '--agent-dir', '--source-root', '--mode', '--repo', '--home', '--search-path', '--user-config', '--host-config', '--task', '--attempt', '--command-id', '--approval-id', '--instruction', '--goal', '--scope', '--acceptance', '--approved-by', '--action', '--client-id', '--host-id', '--role', '--limit', '--cursor'].includes(arg)) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) usage();
      opts[key] = value;
    } else if (!arg.startsWith('-') && !opts.command) opts.command = arg;
    else if (!arg.startsWith('-') && opts.command === 'controller' && !opts.controllerAction) opts.controllerAction = arg;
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

function recoverBeforeMutation(command, opts) {
  if (!opts.host || !opts.agentDir) return null;
  const journal = path.join(path.resolve(opts.agentDir), '.deepstack-installer.txn.json');
  if (!opts.apply) {
    // Dry-run plans must never mutate host state; only surface that recovery is pending.
    return fs.existsSync(journal) ? { found: true, ok: true, skipped: true, reason: 'dry-run-no-mutation' } : null;
  }
  if (!fs.existsSync(journal)) return null;
  // Pending recovery mutates the host: never let it bypass the repo readiness gate.
  // --force-remove is the explicit override that already waives repo readiness.
  if (!(command === 'uninstall' && opts.forceRemove)) {
    const readiness = inspectRepoReadiness(opts.repo ? path.resolve(opts.repo) : null);
    if (!readiness.safeToMutate) {
      emit({
        ok: false, action: command, applied: false, status: 'BLOCKED',
        reason: 'recovery-blocked-repo-not-ready',
        blockers: readiness.blockers,
        repoReadiness: readiness,
        recovery: { found: true, ok: false, skipped: true, reason: 'repo-not-ready' },
      }, opts.compact);
      process.exit(1);
    }
  }
  const recovery = recoverPendingTransaction({ host: opts.host, agentDir: opts.agentDir });
  if (recovery.found && recovery.ok === false) {
    emit({
      ok: false, action: command, applied: false, status: 'BLOCKED',
      reason: 'transaction-recovery-failed',
      blockers: recovery.blockers || [recovery.reason || 'recovery-failed'],
      recovery,
    }, opts.compact);
    process.exit(1);
  }
  return recovery.found ? recovery : null;
}

async function runController(opts) {
  const repoRoot = path.resolve(opts.repo || process.cwd());
  const dsDir = await resolveDeepstackStateDirAsync(repoRoot);
  const action = opts.controllerAction || 'status';
  if (!dsDir) {
    emit({ ok: false, action, reason: 'repository-state-dir-unavailable' }, opts.compact);
    process.exit(1);
  }
  const hostId = opts.hostId || 'cli';
  const clientId = opts.clientId || 'cli';
  const identity = { role: opts.role || 'Controller', clientId, hostId };
  const provider = createLocalControllerProvider({ repoRoot, dsDir });
  const sdk = createControllerSdk({ provider, identity, storeDir: path.join(dsDir, 'controller') });
  const finish = (payload) => {
    emit(payload, opts.compact);
    if (payload && payload.ok === false) process.exit(1);
  };
  if (action === 'status') {
    const snapshot = await sdk.snapshot({ receiptLimit: 20 });
    finish({ ok: true, action, ...snapshot, repoRoot });
    return;
  }
  if (action === 'capabilities') {
    const capabilities = await sdk.capabilities();
    finish({ ok: true, action, provider: { id: provider.id, kind: provider.kind }, capabilities });
    return;
  }
  if (action === 'tasks') {
    const tasks = await listLocalTasksAsync({ dsDir, limit: 50 });
    finish({ ok: true, action, tasks });
    return;
  }
  if (action === 'receipts') {
    const limit = opts.limit ? Number(opts.limit) : 50;
    const page = await sdk.listReceipts({ limit, cursor: opts.cursor || null });
    finish({ ok: true, action, ...page });
    return;
  }
  if (action === 'events') {
    const limit = opts.limit ? Number(opts.limit) : 100;
    const page = await sdk.listEvents({ limit, cursor: opts.cursor || null });
    finish({ ok: true, action, ...page });
    return;
  }
  if (action === 'approvals') {
    const page = await sdk.listApprovals({ limit: opts.limit ? Number(opts.limit) : 50 });
    finish({ ok: true, action, ...page });
    return;
  }
  if (action === 'approve') {
    const attempt = opts.attempt !== undefined && /^[0-9]+$/.test(opts.attempt) ? Number(opts.attempt) : null;
    const result = await sdk.recordApproval({
      approvalId: opts.approvalId || `apr-${crypto.randomUUID()}`,
      action: opts.action,
      target: { taskId: opts.task, attempt },
      approvedBy: opts.approvedBy,
    });
    finish(result);
    return;
  }
  if (action === 'reconcile') {
    if (!opts.commandId) usage();
    const result = await sdk.reconcile(opts.commandId);
    finish(result);
    return;
  }
  if (action === 'propose' || action === 'message' || COMMAND_KINDS.includes(action)) {
    const attempt = opts.attempt !== undefined && /^[0-9]+$/.test(opts.attempt) ? Number(opts.attempt) : null;
    const commandId = opts.commandId || `cmd-${crypto.randomUUID()}`;
    const target = { taskId: opts.task || commandId, attempt: action === 'propose' && !opts.attempt ? null : attempt };
    const payload = action === 'propose'
      ? { goal: opts.goal || '', scope: opts.scope || '', acceptance: opts.acceptance || '' }
      : action === 'message'
        ? { instruction: opts.instruction || '' }
        : { ...(opts.instruction || opts.goal ? { reason: opts.instruction || opts.goal } : {}) };
    const result = await sdk.submit({
      commandId,
      kind: action,
      target,
      payload,
      ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
    });
    finish({ ...result, action });
    return;
  }
  usage();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts.command;

  if (command === 'controller') {
    await runController(opts);
    return;
  }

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
    const recovery = recoverBeforeMutation('install', opts);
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
      emit({ ...plan, action: 'install', applied: false, note: 'dry-run plan; pass --apply to execute the install', ...(recovery ? { recovery } : {}) }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'install', applied: false, status: 'BLOCKED', plan, ...(recovery ? { recovery } : {}) }, opts.compact);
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
          ...(recovery ? { recovery } : {}),
        }, opts.compact);
      } catch (error) {
        cleanPartialTarget(plan);
        emit({ ok: false, action: 'install', applied: false, reason: error?.message || String(error), ...(recovery ? { recovery } : {}) }, opts.compact);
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
      ...(recovery ? { recovery } : {}),
    }, opts.compact);
    process.exit(ran.ok ? 0 : (ran.exitCode && ran.exitCode !== 0 ? ran.exitCode : 1));
  }

  if (command === 'upgrade') {
    if (!opts.host || !opts.agentDir) usage();
    const recovery = recoverBeforeMutation('upgrade', opts);
    const sourceRoot = opts.sourceRoot ? path.resolve(opts.sourceRoot) : ROOT;
    const mode = opts.mode || 'dev-link';
    const repo = opts.repo ? path.resolve(opts.repo) : null;
    const plan = buildUpgradePlan({
      host: opts.host,
      agentDir: opts.agentDir,
      sourceRoot,
      mode,
      force: opts.force,
      allowUserProfile: opts.allowUserProfile,
      repo,
    });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to execute the upgrade', ...(recovery ? { recovery } : {}) }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'upgrade', applied: false, status: 'BLOCKED', plan, ...(recovery ? { recovery } : {}) }, opts.compact);
      process.exit(1);
    }
    const readiness = inspectRepoReadiness(repo);
    if (!readiness.safeToMutate) {
      emit({
        ok: false, action: 'upgrade', applied: false, status: 'BLOCKED',
        blockers: readiness.blockers, repoReadiness: readiness, plan,
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
      process.exit(1);
    }
    const started = beginUpgradeTransaction({ host: plan.host, agentDir: plan.agentDir });
    if (!started.ok) {
      emit({ ok: false, action: 'upgrade', applied: false, reason: started.reason, plan, ...(recovery ? { recovery } : {}) }, opts.compact);
      process.exit(1);
    }
    const backup = started.backup;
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
          ok: false, action: 'upgrade', applied: false, status: 'ROLLED_BACK', host: plan.host, agentDir: plan.agentDir,
          targetDir: plan.targetDir, backupDir: backup.backupDir, native: ran.native,
          stderr: ran.stderr, exitCode: ran.exitCode, rolledBackOnFailure: restored.ok === true,
          restoreReason: restored.ok === true ? null : restored.reason || null,
          restoreDetail: restored.detail || null,
          agentResourcesRestored: restored.agentResourcesRestored === true,
          recovered: restored.recovered === true,
          recoveryPending: restored.recoveryPending === true,
          ...(restored.recoveryBlockers ? { recoveryBlockers: restored.recoveryBlockers } : {}),
          ...(recovery ? { recovery } : {}),
        }, opts.compact);
        process.exit(1);
      }
      markUpgradeCommitted({ host: plan.host, agentDir: plan.agentDir });
      emit({
        ok: true, action: 'upgrade', applied: true, host: plan.host, hostFamily: plan.hostFamily,
        agentDir: plan.agentDir, targetDir: plan.targetDir, backupDir: backup.backupDir,
        fromVersion: plan.fromVersion, version: plan.version, mode, native: ran.native,
        ...(recovery ? { recovery } : {}),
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
      markUpgradeCommitted({ host: plan.host, agentDir: plan.agentDir });
      emit({
        ok: true, action: 'upgrade', applied: true, host: plan.host, hostFamily: plan.hostFamily,
        agentDir: plan.agentDir, targetDir: plan.targetDir, backupDir: backup.backupDir,
        fromVersion: plan.fromVersion, version: plan.version, mode, staged, marker,
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
    } catch (error) {
      const restored = restoreBackup({ host: plan.host, agentDir: plan.agentDir, allowUnmanagedTarget: true, force: true });
      emit({
        ok: false, action: 'upgrade', applied: false, reason: error?.message || String(error),
        rolledBackOnFailure: restored.ok === true,
        restoreReason: restored.ok === true ? null : restored.reason || null,
        agentResourcesRestored: restored.agentResourcesRestored === true,
        recovered: restored.recovered === true,
        recoveryPending: restored.recoveryPending === true,
        ...(restored.recoveryBlockers ? { recoveryBlockers: restored.recoveryBlockers } : {}),
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
      process.exit(1);
    }
    return;
  }

  if (command === 'rollback') {
    if (!opts.host || !opts.agentDir) usage();
    const recovery = recoverBeforeMutation('rollback', opts);
    const repo = opts.repo ? path.resolve(opts.repo) : null;
    const plan = buildRollbackPlan({ host: opts.host, agentDir: opts.agentDir, force: opts.force === true, repo });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to restore the previous install', ...(recovery ? { recovery } : {}) }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'rollback', applied: false, status: 'BLOCKED', plan, ...(recovery ? { recovery } : {}) }, opts.compact);
      process.exit(1);
    }
    const readiness = inspectRepoReadiness(repo);
    if (!readiness.safeToMutate) {
      emit({
        ok: false, action: 'rollback', applied: false, status: 'BLOCKED',
        blockers: readiness.blockers, repoReadiness: readiness, plan,
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
      process.exit(1);
    }
    const restored = restoreBackup({ host: plan.host, agentDir: plan.agentDir, force: opts.force === true });
    if (!restored.ok) {
      emit({
        ok: false, action: 'rollback', applied: false, reason: restored.reason,
        blockers: restored.blockers || [], plan,
        recovered: restored.recovered === true,
        recoveryPending: restored.recoveryPending === true,
        ...(restored.recoveryBlockers ? { recoveryBlockers: restored.recoveryBlockers } : {}),
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
      process.exit(1);
    }
    emit({
      ok: true, action: 'rollback', applied: true, host: plan.host, hostFamily: plan.hostFamily,
      agentDir: plan.agentDir, targetDir: plan.targetDir,
      fromVersion: plan.currentVersion, restoredVersion: restored.restoredVersion,
      agentResourcesRestored: restored.agentResourcesRestored === true,
      ...(restored.cleanupPending ? { cleanupPending: true, cleanupResiduals: restored.cleanupResiduals } : {}),
      ...(recovery ? { recovery } : {}),
    }, opts.compact);
    return;
  }

  if (command === 'uninstall') {
    if (!opts.host || !opts.agentDir) usage();
    const recovery = recoverBeforeMutation('uninstall', opts);
    const repo = opts.repo ? path.resolve(opts.repo) : null;
    const plan = buildUninstallPlan({
      host: opts.host,
      agentDir: opts.agentDir,
      forceRemove: opts.forceRemove,
      force: opts.force,
      repo,
    });
    if (!opts.apply) {
      emit({ ...plan, applied: false, note: 'dry-run plan; pass --apply to execute uninstall', ...(recovery ? { recovery } : {}) }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (plan.status === 'NOT_INSTALLED') {
      emit({
        ok: true, action: 'uninstall', applied: false, removed: false, status: 'NOT_INSTALLED',
        host: plan.host, targetDir: plan.targetDir,
        ...(recovery ? { recovery } : {}),
      }, opts.compact);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'uninstall', applied: false, status: 'BLOCKED', plan, ...(recovery ? { recovery } : {}) }, opts.compact);
      process.exit(1);
    }
    if (!opts.forceRemove) {
      const readiness = inspectRepoReadiness(repo);
      if (!readiness.safeToMutate) {
        emit({
          ok: false, action: 'uninstall', applied: false, status: 'BLOCKED',
          blockers: readiness.blockers, repoReadiness: readiness, plan,
          ...(recovery ? { recovery } : {}),
        }, opts.compact);
        process.exit(1);
      }
    }
    const res = uninstallManagedTarget({ host: plan.host, agentDir: plan.agentDir, force: opts.force });
    emit({
      ok: res.ok === true,
      action: 'uninstall',
      applied: res.ok === true,
      removed: res.removed === true,
      uninstallMode: plan.uninstallMode,
      host: plan.host,
      hostFamily: plan.hostFamily,
      agentDir: plan.agentDir,
      targetDir: plan.targetDir,
      backupRetained: res.backupExists === true,
      locksUntouched: true,
      agentResourcesCleaned: res.agentResourcesCleaned ?? { removedSkills: [], removedFiles: [] },
      recovered: res.recovered === true,
      ...(res.recoveryPending ? { recoveryPending: true, recoveryBlockers: res.recoveryBlockers } : {}),
      ...(res.cleanupPending ? { cleanupPending: true, cleanupResiduals: res.cleanupResiduals } : {}),
      ...(res.ok ? {} : { reason: res.reason }),
      ...(recovery ? { recovery } : {}),
    }, opts.compact);
    if (!res.ok) process.exit(1);
    return;
  }

  usage();
}

await main();
