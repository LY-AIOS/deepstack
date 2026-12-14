/**
 * R1 real-host lab (P0-01..P0-04 against a live Pi-Web).
 *
 * Runs OUTSIDE the agent sandbox, in a normal user terminal:
 *   pi-web -p 30199 -H 127.0.0.1 --no-open &
 *   node docs/evidence/v0.3.13/run-r1-real-host-lab.mjs
 *
 * Requires a configured pi model. It proves, against the host's own transcript:
 * the instruction reaches a real session and a real model answers it, a follow-up
 * reaches the same session, client-supplied host commands and stale attempts are
 * refused, pause/resume are declined, stop is host-confirmed, and a review needs
 * separate-session evidence. Writes /tmp/r1-lab-result.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createOpsPiWebGateway } from '../../../adapters/mcp-bridge/ops-piweb-gateway.mjs';

const M1 = 'R1V3-FIRST';
const M2 = 'R1V3-FOLLOW';
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-r1-v3-'));
const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', shell: false });
git('init', '-q'); git('config', 'user.email', 'lab@example.invalid'); git('config', 'user.name', 'lab');
fs.writeFileSync(path.join(repo, 'README.md'), '# lab\n');
git('add', '.'); git('commit', '-q', '-m', 'init');
const head = git('rev-parse', 'HEAD').stdout.trim();

const gateway = createOpsPiWebGateway({
  repoRoot: repo,
  piWebBaseUrl: 'http://127.0.0.1:30199',
  clients: {
    worker: { hostId: 'host-a', clientId: 'worker-lab', role: 'Worker' },
    reviewer: { hostId: 'host-b', clientId: 'reviewer-lab', role: 'Reviewer' },
  },
  grants: {
    gw: { repo, clientId: 'worker-lab', allowedTools: ['task_submit', 'task_message', 'task_control'] },
    gr: { repo, clientId: 'reviewer-lab', allowedTools: ['review_submit'] },
  },
});
const started = await gateway.start();
const call = (tool, extra) => gateway.handleToolCall(
  { tool, requestId: 'req-' + Math.random().toString(16).slice(2), ...extra },
  { hostId: 'host-a', clientId: 'worker-lab', role: 'Worker' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { ranAt: new Date().toISOString(), gateway: started.baseUrl, repo, head, steps: {}, checks: {} };

const sub = await call('task_submit', { authorization: { grantId: 'gw' }, taskId: 'task-v2', prompt: 'Reply with exactly: ' + M1 });
out.steps.submit = { status: sub.status, phase: sub.body.lifecyclePhase, dispatched: sub.body.promptDispatched };
const { taskId } = sub.body;
const { sessionId } = sub.body;

const transcriptPath = () => {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith('.jsonl') && e.name.includes(sessionId)) hits.push(p);
    }
  };
  walk(path.join(os.homedir(), '.pi', 'agent', 'sessions'), 0);
  return hits[0] || null;
};
const waitForMarkerReply = async (marker, label) => {
  for (let i = 0; i < 40; i += 1) {
    const f = transcriptPath();
    if (f) {
      const txt = fs.readFileSync(f, 'utf8');
      // user instruction + assistant reply both carry the marker => the model answered it
      if (txt.split(marker).length > 2) {
        out.steps['transcript_' + label] = { file: f, markerHits: txt.split(marker).length - 1 };
        return true;
      }
    }
    await sleep(1500);
  }
  return false;
};

out.checks.taskReachedRealSession = await waitForMarkerReply(M1, 'first');

const msg = await call('task_message', { authorization: { grantId: 'gw' }, taskId, attempt: 1, message: 'Reply with exactly: ' + M2 });
out.steps.message = { status: msg.status, ok: msg.body.ok };
out.checks.followUpDelivered = msg.status === 200;
out.checks.followUpAnswered = await waitForMarkerReply(M2, 'follow');

const inject = await gateway.handleToolCall(
  { tool: 'task_message', requestId: 'req-inj', taskId, attempt: 1, authorization: { grantId: 'gw' }, message: 'x', command: { type: 'exec', cmd: 'id' } },
  { hostId: 'host-a', clientId: 'worker-lab', role: 'Worker' },
);
out.steps.commandInjection = { status: inject.status, reason: inject.body.reason };
out.checks.commandInjectionRejected = inject.status === 400;

const stale = await call('task_message', { authorization: { grantId: 'gw' }, taskId, attempt: 9, message: 'x' });
out.steps.staleAttempt = { status: stale.status, reason: stale.body.reason };
out.checks.staleAttemptRejected = stale.status === 409;

const pause = await call('task_control', { authorization: { grantId: 'gw' }, taskId, attempt: 1, action: 'pause' });
const resume = await call('task_control', { authorization: { grantId: 'gw' }, taskId, attempt: 1, action: 'resume' });
out.steps.pause = { status: pause.status, reason: pause.body.reason, phase: pause.body.lifecyclePhase };
out.steps.resume = { status: resume.status, reason: resume.body.reason, phase: resume.body.lifecyclePhase };
out.checks.pauseDeclined = pause.status === 501 && pause.body.lifecyclePhase === 'running';
out.checks.resumeDeclined = resume.status === 501;

const noEvidence = await gateway.handleToolCall(
  { tool: 'review_submit', requestId: 'req-rv0', taskId, attempt: 1, authorization: { grantId: 'gr' }, candidateSha: head, reviewStatus: 'PASS' },
  { hostId: 'host-b', clientId: 'reviewer-lab', role: 'Reviewer' },
);
out.steps.reviewWithoutEvidence = { status: noEvidence.status, reason: noEvidence.body.reason };
out.checks.reviewNeedsEvidence = noEvidence.status === 400;

const stop = await call('task_control', { authorization: { grantId: 'gw' }, taskId, attempt: 1, action: 'stop' });
out.steps.stop = { status: stop.status, phase: stop.body.lifecyclePhase, hostConfirmed: stop.body.hostConfirmed, reason: stop.body.reason };
out.checks.stopHostConfirmed = stop.status === 200 && stop.body.hostConfirmed === true;

const review = await gateway.handleToolCall(
  { tool: 'review_submit', requestId: 'req-rv1', taskId, attempt: 1, authorization: { grantId: 'gr' }, candidateSha: head, reviewStatus: 'PASS',
    reviewEvidence: { reviewerSessionId: 'reviewer-host-session-1', evidenceRefs: [path.basename(transcriptPath() || 'transcript')] } },
  { hostId: 'host-b', clientId: 'reviewer-lab', role: 'Reviewer' },
);
out.steps.review = { status: review.status, independence: review.body.review && review.body.review.independence, formal: review.body.formalAcceptanceGranted };
out.checks.reviewVerifiedSeparate = review.status === 200 && review.body.review.independence === 'verified-separate-session' && review.body.formalAcceptanceGranted === false;

out.failed = Object.entries(out.checks).filter(([, v]) => v !== true).map(([k]) => k);
out.verdict = out.failed.length === 0 ? 'ALL_CHECKS_PASSED' : 'CHECKS_FAILED';
fs.writeFileSync('/tmp/r1-lab-result.json', JSON.stringify(out, null, 2));
console.log('VERDICT ' + out.verdict + (out.failed.length ? ' FAILED=' + out.failed.join(',') : ''));
await Promise.race([gateway.stop(), sleep(5000)]);
process.exit(0);
