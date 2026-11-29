#!/usr/bin/env node
import { inspectProject } from '../lib/project-doctor.mjs';
import { compactProjectDoctor } from '../lib/compact-output.mjs';

let repo = null;
let compact = false;
let invalid = false;

for (const arg of process.argv.slice(2)) {
  if (arg === '--compact') compact = true;
  else if (arg.startsWith('-') || repo) { invalid = true; break; }
  else repo = arg;
}

if (!repo || invalid) {
  console.error('Usage: node scripts/project-doctor.mjs <project-repo-or-child-dir> [--compact]');
  process.exit(2);
}

const result = inspectProject(repo);
console.log(compact ? JSON.stringify(compactProjectDoctor(result)) : JSON.stringify(result, null, 2));
if (result.status === 'BLOCKED' || result.status === 'CONFLICT') process.exitCode = 1;
else if (result.status !== 'READONLY_READY') process.exitCode = 3;
