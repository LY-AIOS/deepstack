#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHooks } from '../lib/install-hooks.mjs';

const deepstackRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);

let targetRepo = null;
let installClaude = false;
let installGit = false;
let dryRun = false;
let force = false;
let compact = false;
let uninstall = false;

const usage =
  'Usage: node scripts/install-hooks.mjs <target-repo> [--claude] [--git] [--uninstall] [--dry-run] [--force] [--compact]';

for (const arg of rawArgs) {
  if (arg === '--claude') installClaude = true;
  else if (arg === '--git') installGit = true;
  else if (arg === '--dry-run') dryRun = true;
  else if (arg === '--force') force = true;
  else if (arg === '--compact') compact = true;
  else if (arg === '--uninstall') uninstall = true;
  else if (arg.startsWith('-')) {
    console.error(usage);
    process.exit(2);
  } else if (!targetRepo) {
    targetRepo = arg;
  } else {
    console.error(usage);
    process.exit(2);
  }
}

if (!targetRepo || (!installClaude && !installGit)) {
  console.error(usage);
  process.exit(2);
}

try {
  const result = installHooks({
    targetRepo,
    deepstackRoot,
    installClaude,
    installGit,
    dryRun,
    force,
    uninstall,
  });
  console.log(compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
} catch (error) {
  const errPayload = { ok: false, error: error.message };
  if (compact) console.log(JSON.stringify(errPayload));
  else console.error(`install-hooks: ${error.message}`);
  process.exit(1);
}
