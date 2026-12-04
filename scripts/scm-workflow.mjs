#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { inspectWorkflow, issuePreflight, verifyPreflight, checkPush, loadWorkflowConfig } from '../lib/scm-workflow.mjs';
import { statusExitCode } from '../lib/runtime.mjs';

const rawArgs = process.argv.slice(2);
const compact = rawArgs.includes('--compact');
const filteredArgs = rawArgs.filter((arg) => arg !== '--compact');
const [cmd, repoArg, ...args] = filteredArgs;
const repo = path.resolve(repoArg || '.');
let policy;

try {
  policy = loadWorkflowConfig(repo);
  let remoteName;
  let remoteUrl;
  let usePrePushStdin = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--workflow') {
      if (policy) throw new Error('cannot-override-repository-workflow-config');
      if (cmd !== 'check') throw new Error('write-preflight-requires-tracked-project-config');
      policy = { workflow: args[++i] };
    } else if (arg === '--remote-name' && args[i + 1] !== undefined) {
      remoteName = args[++i];
    } else if (arg === '--remote-url' && args[i + 1] !== undefined) {
      remoteUrl = args[++i];
    } else if (arg === '--pre-push-stdin') {
      usePrePushStdin = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  let prePushStdin;
  if (usePrePushStdin) {
    prePushStdin = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
  }

  const pushOptions =
    remoteName !== undefined || remoteUrl !== undefined || usePrePushStdin
      ? {
          prePush: true,
          ...(remoteName !== undefined ? { pushRemoteName: remoteName } : {}),
          ...(remoteUrl !== undefined ? { pushRemoteUrl: remoteUrl } : {}),
          ...(usePrePushStdin ? { prePushStdin } : {}),
        }
      : {};

  const result = cmd === 'check' ? inspectWorkflow(repo, policy)
    : cmd === 'preflight' ? issuePreflight(repo, policy)
    : cmd === 'verify-preflight' ? verifyPreflight(repo, policy)
    : cmd === 'push-check' ? checkPush(repo, policy, pushOptions) : null;
  if (!result) throw new Error('Usage: node scripts/scm-workflow.mjs <check|preflight|verify-preflight|push-check> <repo> [--workflow main-only|branch-pr] [--compact]');
  console.log(compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
} catch (error) {
  console.error(error.message); process.exitCode = 2;
}
