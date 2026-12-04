#!/usr/bin/env node
import { acquireWriter, verifyWriter, releaseWriter, inspectWriter, breakWriter, recoverWriterOpLock } from '../lib/writer-lease.mjs';
import { statusExitCode } from '../lib/runtime.mjs';
const [command, repo, ...rest] = process.argv.slice(2);
if (!repo || !['acquire', 'verify', 'release', 'status', 'break', 'recover-op-lock'].includes(command)) {
  console.error('Usage: node scripts/writer-lease.mjs <acquire|verify|release|status|break|recover-op-lock> <repo> [owner|--force --reason <text> [--expect-id <lease-id-from-status>]]');
  console.error('acquire may bind the lease to an execution package: --package-id <id> [--role <role>] [--workspace <ws>]');
  console.error('verify/release use DEEPSTACK_WRITER_TOKEN environment variable, not argv');
  process.exit(2);
}
const allowed = command === 'acquire' ? new Set(['--package-id', '--role', '--workspace'])
  : command === 'break' ? new Set(['--force', '--reason', '--expect-id'])
  : command === 'recover-op-lock' ? new Set(['--force', '--reason']) : new Set();
const flags = new Map();
const positional = [];
function invalidArgs() {
  console.error('invalid writer-lease arguments');
  process.exit(2);
}
for (let index = 0; index < rest.length; index += 1) {
  const item = rest[index];
  if (item.startsWith('-')) {
    if (!allowed.has(item) || flags.has(item)) invalidArgs();
    if (item === '--force') { flags.set(item, true); continue; }
    const value = rest[++index];
    if (value === undefined || value.startsWith('--') || value === '') invalidArgs();
    flags.set(item, value);
  } else {
    if (command !== 'acquire' || positional.length) invalidArgs();
    positional.push(item);
  }
}
const flag = (name) => flags.get(name);
if (command === 'status') {
  const result = inspectWriter(repo);
  console.log(JSON.stringify(result));
  if (result.status === 'UNKNOWN') process.exitCode = 3;
  else if (result.status !== 'UNLOCKED' && result.status !== 'LOCKED') process.exitCode = 1;
} else if (command === 'break') {
  const result = breakWriter(repo, { force: flags.has('--force'), reason: flag('--reason') ?? '', expectId: flag('--expect-id') ?? '' });
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
} else if (command === 'recover-op-lock') {
  const result = recoverWriterOpLock(repo, { force: flags.has('--force'), reason: flag('--reason') ?? '' });
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
} else {
  const result = command === 'acquire'
    ? acquireWriter(repo, positional[0] || 'local-agent', {
      packageId: flag('--package-id') ?? null,
      role: flag('--role') ?? null,
      workspace: flag('--workspace') ?? null,
    })
    : command === 'verify' ? verifyWriter(repo, process.env.DEEPSTACK_WRITER_TOKEN)
      : releaseWriter(repo, process.env.DEEPSTACK_WRITER_TOKEN);
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
}
