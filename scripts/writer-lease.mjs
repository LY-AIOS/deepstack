#!/usr/bin/env node
import { acquireWriter, verifyWriter, releaseWriter, inspectWriter, breakWriter } from '../lib/writer-lease.mjs';
const [command, repo, ...rest] = process.argv.slice(2);
if (!repo || !['acquire', 'verify', 'release', 'status', 'break'].includes(command)) {
  console.error('Usage: node scripts/writer-lease.mjs <acquire|verify|release|status|break> <repo> [owner|--force --reason <text> --expect-id <lease-id-from-status>]');
  console.error('acquire may bind the lease to an execution package: --package-id <id> [--role <role>] [--workspace <ws>]');
  console.error('verify/release use DEEPSTACK_WRITER_TOKEN environment variable, not argv');
  process.exit(2);
}
const flag = (name) => { const index = rest.indexOf(name); return index >= 0 ? (rest[index + 1] ?? '') : undefined; };
// The owner stays positional; the package binding is read from named flags so the two never
// collide (a flag value must not be mistaken for the owner).
const PACKAGE_FLAGS = new Set(['--package-id', '--role', '--workspace']);
const positional = [];
for (let index = 0; index < rest.length; index += 1) {
  const item = rest[index];
  if (PACKAGE_FLAGS.has(item)) { index += 1; continue; }
  if (item.startsWith('--')) continue;
  positional.push(item);
}
if (command === 'status') {
  const result = inspectWriter(repo);
  console.log(JSON.stringify(result));
  if (result.status === 'UNKNOWN') process.exitCode = 3;
  else if (result.status !== 'UNLOCKED' && result.status !== 'LOCKED') process.exitCode = 1;
} else if (command === 'break') {
  const result = breakWriter(repo, { force: rest.includes('--force'), reason: flag('--reason') ?? '', expectId: flag('--expect-id') ?? '' });
  console.log(JSON.stringify(result));
  if (result.status !== 'PASS') process.exitCode = result.status === 'UNKNOWN' ? 3 : 1;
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
  if (result.status !== 'PASS') process.exitCode = result.status === 'UNKNOWN' ? 3 : 1;
}
