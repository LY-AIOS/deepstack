#!/usr/bin/env node
/**
 * Run one governance chain (writer lease + envelope operations) in a single process.
 *
 * The host pays ONE tool round trip instead of one per operation. The plan is a JSON document:
 *
 *   {
 *     "taskId": "t-1",
 *     "steps": [
 *       { "op": "lease-acquire", "flags": { "owner": "host" } },
 *       { "op": "envelope-create", "flags": { "authority-kind": "current", ... } },
 *       { "op": "envelope-claim",  "flags": { "attempt": 1, "expected-revision": "current", "owner": "host" } },
 *       { "op": "envelope-complete", "flags": { ... } },
 *       { "op": "envelope-record-verified", "flags": { ... } },
 *       { "op": "envelope-record-review", "flags": { ... } },
 *       { "op": "envelope-verify", "flags": { "verify-git-objects": true } },
 *       { "op": "lease-release" }
 *     ]
 *   }
 *
 * Flag names are the same as the `task-envelope` CLI. "expected-revision": "current" resolves the
 * revision the envelope has right now; the operation still compares it under the task lock, so a
 * concurrent change is still refused. The writer token is NEVER read from the plan: it comes
 * from DEEPSTACK_WRITER_TOKEN, or from a `lease-acquire` step that keeps it in memory.
 *
 * Exit codes: 0 PASS, 1 FAIL, 3 UNKNOWN.
 */
import fs from 'node:fs';
import { runGovernanceChain } from '../lib/governance-batch.mjs';
import { statusExitCode } from '../lib/runtime.mjs';

const [repo, ...rest] = process.argv.slice(2);

function usage() {
  console.error('Usage: node scripts/governance-batch.mjs <repo> --plan <file.json> | --plan-json <json>');
  console.error('  One process runs the whole chain; every step keeps its own verdict.');
  console.error('  The first non-PASS step stops the chain and is reported as stoppedAt.');
  console.error('  The writer token is read from DEEPSTACK_WRITER_TOKEN, never from the plan.');
  console.error('  --durability strict (default) fsyncs every published event; relaxed skips that fsync');
  console.error('  (atomic publish is kept, a power loss may lose the newest events) and is reported.');
  console.error('Exit codes: 0 PASS, 1 FAIL, 3 UNKNOWN.');
  process.exit(2);
}

function readPlan(rest) {
  let plan = null;
  let durability = 'strict';
  for (let index = 0; index < rest.length; index += 1) {
    const raw = rest[index];
    if (raw === '--durability') {
      const value = rest[index + 1];
      if (value !== 'strict' && value !== 'relaxed') {
        console.error('ERROR --durability must be strict|relaxed');
        process.exit(2);
      }
      durability = value;
      index += 1;
      continue;
    }
    if (raw === '--plan' || raw === '--plan-json') {
      const value = rest[index + 1];
      if (value === undefined) { console.error(`ERROR ${raw} requires a value`); process.exit(2); }
      try {
        plan = raw === '--plan' ? JSON.parse(fs.readFileSync(value, 'utf8')) : JSON.parse(value);
      } catch {
        // The parse error of JSON.parse carries a fragment of the INPUT. A plan may live in a
        // user-controlled file, so the message stays generic.
        console.error('ERROR invalid plan: not a readable JSON document');
        process.exit(2);
      }
      index += 1;
      continue;
    }
    console.error(`ERROR unknown flag: ${raw}`);
    process.exit(2);
  }
  if (plan === null) usage();
  return { plan, durability };
}

if (!repo) usage();
const { plan, durability } = readPlan(rest);
const result = runGovernanceChain(repo, plan, { durability });
console.log(JSON.stringify(result));
if (result.status !== 'PASS') process.exitCode = statusExitCode(result.status);
