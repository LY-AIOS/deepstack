#!/usr/bin/env node
/** R4 remote read-only inspection helper (Linux lab host). Prints one JSON line; never prints raw tokens. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : fallback;
}
function hasFlag(name) { return process.argv.includes(`--${name}`); }
const sourceRoot = arg('source-root');
const repo = arg('repo');
const taskId = arg('task');
const piwebPort = arg('piweb-port');
const runTests = hasFlag('run-tests');
const probeWrite = hasFlag('probe-write');

const envelope = await import(pathToFileURL(path.join(sourceRoot, 'lib', 'task-envelope.mjs')).href);
const leaseLib = await import(pathToFileURL(path.join(sourceRoot, 'lib', 'writer-lease.mjs')).href);

function git(args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  return { status: r.status, out: r.status === 0 ? String(r.stdout || '').trim() : null };
}
function hashPrefix(v) {
  return typeof v === 'string' && v ? crypto.createHash('sha256').update(v).digest('hex').slice(0, 16) : null;
}
const out = { repo, taskId, observedAt: new Date().toISOString() };
const semantic = git(['rev-parse', 'HEAD']);
out.git = {
  head: semantic.out,
  tree: git(['rev-parse', 'HEAD^{tree}']).out,
  commitCount: Number(git(['rev-list', '--count', 'HEAD']).out || 0),
  log: (git(['log', '--oneline', '-6']).out || '').split('\n').filter(Boolean),
  status: git(['status', '--porcelain']).out,
  files: fs.existsSync(repo) ? fs.readdirSync(repo).filter((f) => !f.startsWith('.')).sort() : [],
  sumFile: fs.existsSync(path.join(repo, 'src', 'sum.mjs')) ? fs.readFileSync(path.join(repo, 'src', 'sum.mjs'), 'utf8').trim() : null,
  notesFile: fs.existsSync(path.join(repo, 'NOTES.md')) ? fs.readFileSync(path.join(repo, 'NOTES.md'), 'utf8').trim() : null,
};
const lease = leaseLib.inspectWriter(repo);
out.lease = { status: lease.status, held: lease.held, id: lease.id ?? null, activeOps: lease.activeOps ?? 0 };
const env = envelope.showEnvelope(repo, taskId);
if (env && env.status === 'PASS' && env.view) {
  const v = env.view;
  out.envelope = {
    status: env.status,
    attempt: v.attempt,
    state: v.state,
    resultStatus: v.resultStatus,
    stopReason: v.stopReason,
    candidateHeadSha: v.candidateHeadSha,
    candidateTreeSha: v.candidateTreeSha,
    evidenceRefs: v.evidenceRefs,
    leaseId: v.leaseId,
    authorizationRef: v.authorizationRef,
    problems: v.problems,
    notes: v.notes,
  };
  const verify = envelope.verifyTask(repo, taskId, { verifyGitObjects: true });
  out.verify = { status: verify.status, reason: verify.reason ?? null, evidenceCount: verify.evidenceCount ?? null, candidateTreeSha: verify.candidateTreeSha ?? null };
} else {
  out.envelope = { status: env?.status ?? 'FAIL', reason: env?.reason ?? 'unavailable' };
}
const stateFile = path.join(repo, '.git', 'deepstack', 'ops-lab-state.json');
if (fs.existsSync(stateFile)) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const ts = state.tasks && state.tasks[taskId];
    if (ts) {
      const previous = Array.isArray(ts.previousLeases) ? ts.previousLeases : [];
      out.stateTask = {
        attempt: ts.attempt,
        sessionId: ts.sessionId,
        status: ts.status,
        leaseId: ts.leaseId ?? null,
        leaseTokenSha256Prefix: hashPrefix(ts.leaseToken),
        leaseReleased: ts.leaseReleased === true,
        previousLeaseCount: previous.length,
        previousLeaseTokenHashes: previous.map((p) => hashPrefix(p.leaseToken)),
      };
      out.oldWriterChecks = [];
      for (const p of [...previous, ...(ts.leaseToken ? [{ attempt: ts.attempt, leaseId: ts.leaseId, leaseToken: ts.leaseToken }] : [])]) {
        const v = leaseLib.verifyWriter(repo, p.leaseToken);
        out.oldWriterChecks.push({ attempt: p.attempt, leaseId: p.leaseId, tokenHash: hashPrefix(p.leaseToken), verifyStatus: v.status, reason: v.reason ?? null });
      }
      if (probeWrite && ts.leaseToken && out.envelope?.attempt) {
        const head = out.git.head;
        const tree = out.git.tree;
        const probe = envelope.completeTask(repo, taskId, {
          attempt: out.envelope.attempt,
          expectedRevision: ts.baselineHeadSha,
          candidateHeadSha: head,
          candidateTreeSha: tree,
          evidenceRefs: [`lab:stale-writer@${tree}`],
          resultStatus: 'completed',
          leaseId: ts.previousLeases?.[0]?.leaseId || ts.leaseId,
          writerToken: ts.previousLeases?.[0]?.leaseToken || ts.leaseToken,
        });
        out.staleWriterWrite = { status: probe.status, reason: probe.reason ?? null };
      }
    }
  } catch (error) {
    out.stateError = String(error?.message || error).slice(0, 200);
  }
}
if (piwebPort) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const ts = state.tasks && state.tasks[taskId];
    if (ts?.sessionId) {
      const res = await fetch(`http://127.0.0.1:${piwebPort}/api/agent/${encodeURIComponent(ts.sessionId)}?systemPrompt=0`);
      if (res.ok) {
        const j = await res.json();
        out.piweb = {
          reachable: true,
          running: j.running ?? null,
          isStreaming: j.state?.isStreaming ?? null,
          isPromptRunning: j.state?.isPromptRunning ?? null,
        };
      } else {
        out.piweb = { reachable: false, status: res.status };
      }
    }
  } catch (error) {
    out.piweb = { reachable: false, error: String(error?.message || error).slice(0, 120) };
  }
}
if (runTests) {
  const r = spawnSync('node', ['--test'], { cwd: repo, encoding: 'utf8', timeout: 60_000 });
  out.tests = { exitCode: r.status, summary: String(r.stdout || '').split('\n').slice(-6).join(' | ').slice(0, 400) };
}
process.stdout.write(`R4_INSPECT ${JSON.stringify(out)}\n`);
