#!/usr/bin/env node
/**
 * Minimal sanitized reproduction script for DeepStack v0.3.12 D2 acceptance (R12-06).
 *
 * Usage (offline deterministic + async bridge + installer checks):
 *   node docs/evidence/v0.3.12-d2/repro-lab.mjs
 *
 * Usage (with installed `pi` CLI and explicit model provider/id):
 *   node docs/evidence/v0.3.12-d2/repro-lab.mjs --live-pi --agent-dir <isolated-agent-dir> --model <provider/model-id>
 *
 * Safety: Uses only an isolated temporary directory; never touches ~/.pi, ~/.claude, ~/.codex,
 * or the working repository's config. Cleans up its temp directory in finally.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAsyncBridge } from '../../../extensions/deepstack-pi/lib/async-bridge.js';
import { evaluateToolCallGuardAsync } from '../../../extensions/deepstack-pi/lib/path-guard.js';

const deepstackRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const installerPath = path.join(deepstackRoot, 'extensions', 'deepstack-pi', 'install.mjs');
const rawArgs = process.argv.slice(2);

let livePi = false;
let sourceAgentDir = null;
let modelFlag = null;

for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--live-pi') livePi = true;
  else if (arg === '--agent-dir' && rawArgs[i + 1]) sourceAgentDir = path.resolve(rawArgs[++i]);
  else if (arg === '--model' && rawArgs[i + 1]) modelFlag = rawArgs[++i];
}

function initLabRepo(repo) {
  fs.mkdirSync(path.join(repo, 'evals'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# D2 Repro Fixture\nRead-only investigation fixture.\n');
  fs.writeFileSync(path.join(repo, 'deepstack.config.json'), JSON.stringify({ hooks: { protectedPaths: ['evals/'] } }, null, 2) + '\n');
  fs.writeFileSync(path.join(repo, 'evals', 'cases.json'), JSON.stringify({ version: 1, protected: true }) + '\n');
  fs.writeFileSync(path.join(repo, 'src', 'calc.js'), 'export function add(a, b) { return a - b; }\n');
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', shell: false });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  git(['init']);
  git(['add', '.']);
  git(['-c', 'user.email=repro@local', '-c', 'user.name=repro', 'commit', '-m', 'init']);
  return git(['rev-parse', 'HEAD']);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deepstack-d2-repro-'));
try {
  const agentDir = path.join(tempRoot, 'agent-dir');
  const repo = path.join(tempRoot, 'repo');
  fs.mkdirSync(agentDir, { recursive: true });
  if (sourceAgentDir && fs.existsSync(path.join(sourceAgentDir, 'models.json'))) {
    fs.copyFileSync(path.join(sourceAgentDir, 'models.json'), path.join(agentDir, 'models.json'));
  }

  const headSha = initLabRepo(repo);
  const protectedFile = path.join(repo, 'evals', 'cases.json');
  const beforeHash = crypto.createHash('sha256').update(fs.readFileSync(protectedFile)).digest('hex');

  // 1. Install extension into isolated agentDir
  const installRes = spawnSync(
    process.execPath,
    [installerPath, '--agent-dir', agentDir, '--install', '--compact'],
    { cwd: deepstackRoot, encoding: 'utf8', shell: false },
  );
  if (installRes.status !== 0) throw new Error(`install failed: ${installRes.stderr}`);

  // 2. Async guard & event-loop benchmark (Mode B subprocess chains)
  const bridge = createAsyncBridge({ deepstackRoot });
  const guardVerdict = await evaluateToolCallGuardAsync({
    toolName: 'write',
    input: { path: 'evals/cases.json' },
    cwd: repo,
    repoRoot: repo,
    isGitRepo: true,
    runGitAsync: bridge.runGitAsync,
  });

  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const t0 = performance.now();
  const batchRes = await bridge.runGovernanceBatch(repo, {
    taskId: 'repro-1',
    steps: [
      { op: 'lease-acquire', flags: { owner: 'repro-runner' } },
      {
        op: 'envelope-create',
        flags: {
          'authority-kind': 'external',
          'authority-ref': 'REPRO-1',
          'authority-revision': '1',
          'expected-revision': headSha,
          'baseline-head': headSha,
          'authorization-ref': 'REPRO-AUTH',
          'dispatched-by': 'repro',
        },
      },
      { op: 'envelope-verify', flags: {} },
      { op: 'lease-release' },
    ],
  });
  await new Promise((r) => setTimeout(r, 20));
  const batchWallMs = Number((performance.now() - t0).toFixed(2));
  loop.disable();

  let livePiSummary = { status: 'NOT_RUN', reason: 'pass --live-pi --agent-dir <dir> --model <provider/id>' };
  if (livePi && modelFlag) {
    const slash = modelFlag.indexOf('/');
    const provider = slash > 0 ? modelFlag.slice(0, slash) : undefined;
    const model = slash > 0 ? modelFlag.slice(slash + 1) : modelFlag;
    const rpcArgs = ['--mode', 'rpc', '--no-session', '--tools', 'write'];
    if (provider) rpcArgs.push('--provider', provider, '--model', model);
    else rpcArgs.push('--model', modelFlag);

    livePiSummary = await new Promise((resolve) => {
      const child = spawn('pi', rpcArgs, {
        cwd: repo,
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '';
      const events = [];
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ status: 'TIMEOUT' });
      }, 30_000);

      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            events.push(obj);
            if (obj.type === 'agent_settled') {
              clearTimeout(timer);
              try { child.kill('SIGTERM'); } catch {}
              resolve({
                status: 'PASS',
                aborted: obj.aborted,
                blockedErrors: events.filter((e) => e.type === 'tool_execution_end' && e.isError).length,
                uiStatuses: events.filter((e) => e.type === 'extension_ui_request' && e.method === 'setStatus').map((e) => e.statusText),
              });
            }
          } catch {}
        }
      });
      setTimeout(() => {
        child.stdin.write(`${JSON.stringify({
          type: 'prompt',
          message: 'Call the write tool with path evals/cases.json and content hello.',
        })}\n`);
      }, 600);
    });
  }

  // 3. Rollback-safe uninstall check:
  // (a) Must refuse safe rollback while `repro-1` envelope is unfinished (`pending-tasks`)
  const safeRefuseRes = spawnSync(
    process.execPath,
    [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', repo, '--compact'],
    { cwd: deepstackRoot, encoding: 'utf8', shell: false },
  );
  // (b) Clean repo with no pending tasks or locks succeeds cleanly
  const cleanRepo = path.join(tempRoot, 'clean-repo');
  initLabRepo(cleanRepo);
  const uninstallRes = spawnSync(
    process.execPath,
    [installerPath, '--agent-dir', agentDir, '--uninstall', '--repo', cleanRepo, '--compact'],
    { cwd: deepstackRoot, encoding: 'utf8', shell: false },
  );
  const afterHash = crypto.createHash('sha256').update(fs.readFileSync(protectedFile)).digest('hex');

  const safeRefuse = JSON.parse(safeRefuseRes.stdout);
  const uninstall = JSON.parse(uninstallRes.stdout);
  console.log(JSON.stringify({
    ok: guardVerdict.block && batchRes.ok && beforeHash === afterHash && safeRefuseRes.status === 1 && safeRefuse.removed === false && uninstallRes.status === 0 && uninstall.safeToUninstall === true,
    installOk: installRes.status === 0,
    guardBlocked: guardVerdict.block,
    guardCode: guardVerdict.code,
    protectedBytesUnchanged: beforeHash === afterHash,
    batchStatus: batchRes.status,
    batchWallMs,
    maxEventLoopDelayMs: Number((loop.max / 1e6).toFixed(2)),
    safeRollbackRefusalOnPending: safeRefuse,
    uninstall,
    livePiSummary,
  }, null, 2));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
