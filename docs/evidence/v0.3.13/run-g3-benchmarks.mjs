#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { summarizeDurations } from '../../../lib/perf-metrics.mjs';
import { rewriteSearchCommand } from '../../../lib/search-rewrite.mjs';
import { cleanGitEnv, spawnGit } from '../../../lib/git-env.mjs';
import { acquireWriter, releaseWriter } from '../../../lib/writer-lease.mjs';
import { claimTask, completeTask, createTask, handoffTask, redispatchTask } from '../../../lib/task-envelope.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

function runTimed(bin, args, cwd, env = process.env) {
  const t0 = performance.now();
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8', shell: false });
  const durationMs = Number((performance.now() - t0).toFixed(3));
  const out = res.stdout || '';
  const lines = out ? out.split(/\r?\n/).filter(Boolean).length : 0;
  return {
    durationMs,
    exitCode: res.status,
    outputBytes: Buffer.byteLength(out, 'utf8'),
    estimatedContextTokens: Math.ceil(Buffer.byteLength(out, 'utf8') / 4),
    lines,
  };
}

function measureSearchModes(n = 9) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-g3b-bench-'));
  try {
    // Seed a realistic git repo with tracked, hidden (.hidden-cfg/), and .gitignored files
    spawnGit(['init', '-q'], { cwd: scratch });
    spawnGit(['config', 'user.email', 'bench@example.invalid'], { cwd: scratch });
    spawnGit(['config', 'user.name', 'bench'], { cwd: scratch });
    fs.writeFileSync(path.join(scratch, '.gitignore'), 'ignored.log\n', 'utf8');
    fs.mkdirSync(path.join(scratch, 'src'), { recursive: true });
    fs.mkdirSync(path.join(scratch, '.hidden-cfg'), { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(scratch, 'src', `mod-${i}.mjs`), `export const needle_${i} = 'DEEPSTACK_NEEDLE_${i}';\n`, 'utf8');
    }
    fs.writeFileSync(path.join(scratch, '.hidden-cfg', 'secret-shape.json'), '{"marker":"DEEPSTACK_NEEDLE_HIDDEN"}\n', 'utf8');
    fs.writeFileSync(path.join(scratch, 'ignored.log'), 'DEEPSTACK_NEEDLE_IGNORED\n', 'utf8');
    spawnGit(['add', '.gitignore', 'src', '.hidden-cfg'], { cwd: scratch });
    spawnGit(['commit', '-q', '-m', 'seed'], { cwd: scratch });

    const rwGrepExact = rewriteSearchCommand('grep -rn DEEPSTACK_NEEDLE .', { enabled: true });
    const rwGrepGitignore = rewriteSearchCommand('grep -rn DEEPSTACK_NEEDLE .', { enabled: true, respectGitignore: true });
    const rwFindExact = rewriteSearchCommand('find . -name mod-1.mjs', { enabled: true });

    const modes = {
      grepTraditional: [],
      rgNativePiEquivalent: [],
      rgExactRewrite: [],
      gitGrepTracked: [],
      findTraditional: [],
      fdNativePiEquivalent: [],
      fdExactRewrite: [],
      gitLsFilesTracked: [],
      rewriteOverheadMs: [],
    };

    for (let i = 0; i < n; i += 1) {
      const tRw = performance.now();
      rewriteSearchCommand('grep -rn DEEPSTACK_NEEDLE .', { enabled: true });
      modes.rewriteOverheadMs.push(Number((performance.now() - tRw).toFixed(4)));

      modes.grepTraditional.push(runTimed('grep', ['-rn', 'DEEPSTACK_NEEDLE', '.'], scratch));
      modes.rgNativePiEquivalent.push(runTimed('rg', ['--no-config', '--no-heading', '--color=never', '--hidden', '--', 'DEEPSTACK_NEEDLE', '.'], scratch));
      modes.rgExactRewrite.push(runTimed('rg', rwGrepExact.command.split(/\s+/).slice(1), scratch));
      modes.gitGrepTracked.push(runTimed('git', ['grep', '-n', 'DEEPSTACK_NEEDLE'], scratch, cleanGitEnv()));

      modes.findTraditional.push(runTimed('find', ['.', '-name', 'mod-1.mjs'], scratch));
      modes.fdNativePiEquivalent.push(runTimed('fd', ['--color=never', '--hidden', '--glob', 'mod-1.mjs', '.'], scratch));
      modes.fdExactRewrite.push(runTimed('fd', rwFindExact.command.split(/\s+/).slice(1), scratch));
      modes.gitLsFilesTracked.push(runTimed('git', ['ls-files', '*mod-1.mjs'], scratch, cleanGitEnv()));
    }

    const summarizeMode = (arr, groundTruthLines) => {
      const dur = summarizeDurations(arr.map((x) => x.durationMs));
      const sample = arr[arr.length - 1];
      return {
        ...dur,
        outputBytes: sample.outputBytes,
        estimatedContextTokens: sample.estimatedContextTokens,
        lines: sample.lines,
        omissionCountVsTraditional: Math.max(0, groundTruthLines - sample.lines),
      };
    };

    const grepBaselineLines = modes.grepTraditional[0].lines;
    const findBaselineLines = modes.findTraditional[0].lines;

    // Also measure real repo search latency (read-only)
    const repoGrepSample = runTimed('rg', ['--no-config', '--no-heading', '--color=never', '--hidden', '--', 'BRIDGE_TOOLS', 'lib'], repoRoot);

    return {
      samplesPerMode: n,
      rwGrepExactCommand: rwGrepExact.command,
      rwGrepGitignoreCommand: rwGrepGitignore.command,
      rwFindExactCommand: rwFindExact.command,
      rewriteOverhead: summarizeDurations(modes.rewriteOverheadMs),
      contentSearch: {
        grepTraditional: summarizeMode(modes.grepTraditional, grepBaselineLines),
        rgNativePiEquivalent: summarizeMode(modes.rgNativePiEquivalent, grepBaselineLines),
        rgExactRewrite: summarizeMode(modes.rgExactRewrite, grepBaselineLines),
        gitGrepTracked: summarizeMode(modes.gitGrepTracked, grepBaselineLines),
      },
      fileSearch: {
        findTraditional: summarizeMode(modes.findTraditional, findBaselineLines),
        fdNativePiEquivalent: summarizeMode(modes.fdNativePiEquivalent, findBaselineLines),
        fdExactRewrite: summarizeMode(modes.fdExactRewrite, findBaselineLines),
        gitLsFilesTracked: summarizeMode(modes.gitLsFilesTracked, findBaselineLines),
      },
      realRepoSample: repoGrepSample,
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function measureRecoveryChain(n = 5) {
  const durations = [];
  for (let i = 0; i < n; i += 1) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-g3-rec-'));
    try {
      spawnGit(['init', '-q'], { cwd: repo });
      spawnGit(['config', 'user.email', 'rec@example.invalid'], { cwd: repo });
      spawnGit(['config', 'user.name', 'rec'], { cwd: repo });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'init\n', 'utf8');
      spawnGit(['add', '.'], { cwd: repo });
      spawnGit(['commit', '-q', '-m', 'init'], { cwd: repo });
      const head = spawnGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
      const tree = spawnGit(['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();

      const t0 = performance.now();
      const l1 = acquireWriter(repo, 'w1', { ttlSeconds: 60 });
      createTask(repo, {
        taskId: 't-rec',
        authorityKind: 'external',
        authorityRef: 'ref-1',
        authorityRevision: '1',
        expectedRevision: head,
        baselineHeadSha: head,
        authorizationRef: 'auth-1',
        dispatchedBy: 'coord',
      });
      claimTask(repo, 't-rec', { attempt: 1, writerToken: l1.token, leaseId: l1.id, owner: 'w1', expectedRevision: head });
      handoffTask(repo, 't-rec', { attempt: 1, writerToken: l1.token, leaseId: l1.id, stopReason: 'interrupt', workspaceClean: true, leaseReleased: false });
      releaseWriter(repo, l1.token);
      redispatchTask(repo, 't-rec', { expectedRevision: head, baselineHeadSha: head, dispatchedBy: 'coord', authorizationRef: 'auth-2' });
      const l2 = acquireWriter(repo, 'w2', { ttlSeconds: 60 });
      claimTask(repo, 't-rec', { attempt: 2, writerToken: l2.token, leaseId: l2.id, owner: 'w2', expectedRevision: head });
      completeTask(repo, 't-rec', { attempt: 2, writerToken: l2.token, leaseId: l2.id, expectedRevision: head, candidateHeadSha: head, candidateTreeSha: tree, evidenceRefs: [`check:verify@${tree}`], resultStatus: 'completed' });
      releaseWriter(repo, l2.token);
      durations.push(Number((performance.now() - t0).toFixed(3)));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
  return summarizeDurations(durations);
}

const benchChainRes = spawnSync(process.execPath, ['scripts/bench-chain.mjs', '--n', '5'], {
  cwd: repoRoot,
  encoding: 'utf8',
  shell: false,
});
const benchChain = JSON.parse(benchChainRes.stdout);
const search = measureSearchModes(9);
const recoveryChain = measureRecoveryChain(5);

const report = {
  schema: 1,
  collectedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  governanceChain: benchChain,
  searchBenchmark: search,
  recoveryChain,
  liveHostMetrics: {
    piWebRoundtripMs: 'PENDING_LIVE_LAB',
    osKernelGitProcessCountInOpaqueLlmStream: 'UNKNOWN',
  },
};

const outPath = path.join(here, 'g3-performance-baseline.json');
fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: true, outPath, benchChainP50Ms: benchChain.batchChain.p50Ms, grepExactOmissions: search.contentSearch.rgExactRewrite.omissionCountVsTraditional, recoveryP50Ms: recoveryChain.p50Ms }, null, 2));
