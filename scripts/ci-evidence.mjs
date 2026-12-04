#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { judgeCiEvidence } from '../lib/ci-evidence.mjs';
import { compactCiEvidence } from '../lib/compact-output.mjs';
import { cleanGitEnv } from '../lib/git-env.mjs';
import { statusExitCode } from '../lib/runtime.mjs';

const rawArgs = process.argv.slice(2);
const compact = rawArgs.includes('--compact');
const [repoArg, sha, ...args] = rawArgs.filter((arg) => arg !== '--compact');

function emit(payload) {
  console.log(JSON.stringify(compact ? compactCiEvidence(payload) : payload));
}

if (!repoArg || !sha) {
  console.error(
    'Usage: node scripts/ci-evidence.mjs <repo-path> <full-implementation-sha> --required <workflowName|path> [--required-job [<workflow>=]<jobName>]... [--compact]',
  );
  process.exit(2);
}
const repo = path.resolve(repoArg);
const requiredRaw = [];
const jobSpecs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--required') {
    if (!args[i + 1]) { console.error('bad --required'); process.exit(2); }
    requiredRaw.push(args[++i]);
  } else if (args[i] === '--required-job') {
    if (!args[i + 1]) { console.error('bad --required-job'); process.exit(2); }
    jobSpecs.push(args[++i]);
  } else {
    console.error(`unknown arg: ${args[i]}`);
    process.exit(2);
  }
}

const required = requiredRaw.map((item) => {
  const isPath = item.endsWith('.yml') || item.endsWith('.yaml') || item.startsWith('.github/workflows/');
  return isPath ? { path: item, requiredJobs: [] } : { name: item, requiredJobs: [] };
});
for (const spec of jobSpecs) {
  const eq = spec.indexOf('=');
  if (eq > 0) {
    const wf = spec.slice(0, eq).trim();
    const job = spec.slice(eq + 1).trim();
    const target = required.find((r) => r.name === wf || r.path === wf);
    if (!target || !job) { console.error(`bad --required-job: ${spec}`); process.exit(2); }
    target.requiredJobs.push(job);
  } else {
    if (required.length !== 1) {
      console.error('unqualified --required-job requires exactly one --required workflow');
      process.exit(2);
    }
    required[0].requiredJobs.push(spec.trim());
  }
}

const prereq = judgeCiEvidence(sha, required, []);
if (prereq.reasons.includes('invalid-full-sha') || prereq.reasons.includes('required-workflows-not-configured')) {
  emit(prereq); process.exit(statusExitCode(prereq.status));
}
const gh = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
  cwd: repo, encoding: 'utf8', timeout: 20_000, shell: false, env: cleanGitEnv(),
});
if (gh.status !== 0 || !gh.stdout.trim()) {
  emit({ status: 'UNKNOWN', reasons: ['github-repository-or-auth-unavailable'] }); process.exit(3);
}
const repository = gh.stdout.trim();
const runs = spawnSync('gh', ['run', 'list', '-R', repository, '--commit', sha, '--limit', '100',
  '--json', 'databaseId,workflowName,workflowDatabaseId,status,conclusion,headSha,event,createdAt,updatedAt,attempt'], {
  cwd: repo, encoding: 'utf8', timeout: 35_000, shell: false, env: cleanGitEnv(),
});
if (runs.status !== 0) {
  emit({ status: 'UNKNOWN', reasons: ['github-actions-unavailable'] }); process.exit(3);
}

try {
  const parsedRuns = JSON.parse(runs.stdout);
  if (Array.isArray(parsedRuns)) {
    const wfRes = spawnSync('gh', ['api', `repos/${repository}/actions/workflows`, '--jq', '.workflows'], {
      cwd: repo, encoding: 'utf8', timeout: 20_000, shell: false, env: cleanGitEnv(),
    });
    if (wfRes.status === 0 && wfRes.stdout.trim()) {
      try {
        const workflows = JSON.parse(wfRes.stdout);
        const pathById = new Map((workflows || []).map((w) => [w.id, w.path]));
        for (const run of parsedRuns) {
          if (run && run.workflowDatabaseId !== undefined && pathById.has(run.workflowDatabaseId)) {
            run.workflowPath = pathById.get(run.workflowDatabaseId);
          }
        }
      } catch {
        // Ignore workflow path enrichment failure unless a path-based rule rejects missing workflowPath.
      }
    }

    // Hydrate jobs for exact-SHA runs so zero-job / all-skipped / required-job checks run against real execution data.
    const hydratedIds = new Set();
    for (const run of parsedRuns) {
      if (run?.headSha === sha && run.status === 'completed' && run.conclusion === 'success' && Number.isFinite(run.databaseId)) {
        if (hydratedIds.has(run.databaseId)) continue;
        hydratedIds.add(run.databaseId);
        const view = spawnSync('gh', ['run', 'view', String(run.databaseId), '-R', repository, '--json', 'jobs,attempt,updatedAt,workflowDatabaseId'], {
          cwd: repo, encoding: 'utf8', timeout: 20_000, shell: false, env: cleanGitEnv(),
        });
        if (view.status === 0 && view.stdout.trim()) {
          try {
            const detail = JSON.parse(view.stdout);
            if (Array.isArray(detail.jobs)) run.jobs = detail.jobs;
            if (Number.isFinite(detail.attempt)) run.attempt = detail.attempt;
            if (detail.updatedAt) run.updatedAt = detail.updatedAt;
          } catch {
            // Leave jobs unhydrated if run view JSON is malformed.
          }
        }
      }
    }
  }

  const result = judgeCiEvidence(sha, required, parsedRuns);
  emit({ ...result, repository });
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
} catch {
  emit({ status: 'UNKNOWN', reasons: ['github-actions-response-malformed'] }); process.exitCode = 3;
}
