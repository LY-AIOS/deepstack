#!/usr/bin/env node
/**
 * Unified DeepStack CLI foundation (v0.3.15 R1).
 * Commands: detect | plan | status | install | config.
 * Deterministic JSON output; zero network dependencies; explicit --agent-dir required for
 * any host path (never defaults to ~/.pi or another user profile).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectHosts, buildInstallPlan, installStatus } from '../lib/installer.mjs';
import { loadEffectiveConfigAsync } from '../lib/effective-config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(ROOT, 'extensions', 'deepstack-pi', 'install.mjs');

function usage() {
  console.error('用法：node scripts/deepstack.mjs <detect|plan|status|install|config> [选项]');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { command: null, json: false, compact: false, apply: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') usage();
    if (arg === '--json') opts.json = true;
    else if (arg === '--compact') opts.compact = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--force') opts.force = true;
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
    });
    if (!opts.apply) {
      emit({ ...plan, action: 'install', applied: false, note: 'dry-run plan; pass --apply to execute the native Pi-family install' }, opts.compact);
      if (!plan.ok) process.exit(1);
      return;
    }
    if (!plan.ok) {
      emit({ ok: false, action: 'install', applied: false, status: 'BLOCKED', plan }, opts.compact);
      process.exit(1);
    }
    if (!fs.existsSync(INSTALLER)) {
      emit({ ok: false, action: 'install', applied: false, reason: 'native-installer-missing' }, opts.compact);
      process.exit(1);
    }
    const args = [
      INSTALLER,
      '--agent-dir', plan.agentDir,
      '--install',
      '--mode', mode,
      '--source-root', sourceRoot,
      ...(opts.force ? ['--force'] : []),
      '--compact',
    ];
    const res = spawnSync(process.execPath, args, {
      cwd: sourceRoot,
      encoding: 'utf8',
      shell: false,
      timeout: 120_000,
      env: process.env,
    });
    let native = null;
    try { native = JSON.parse(String(res.stdout || '').trim()); } catch { /* keep raw below */ }
    const ok = res.status === 0 && native?.ok === true;
    emit({
      ok,
      action: 'install',
      applied: ok,
      host: plan.host,
      hostFamily: plan.hostFamily,
      agentDir: plan.agentDir,
      targetDir: plan.targetDir,
      mode,
      plan,
      native: native || null,
      stderr: res.stderr ? String(res.stderr).trim().slice(0, 1000) : '',
      exitCode: res.status,
    }, opts.compact);
    process.exit(ok ? 0 : (res.status && res.status !== 0 ? res.status : 1));
  }

  usage();
}

await main();
