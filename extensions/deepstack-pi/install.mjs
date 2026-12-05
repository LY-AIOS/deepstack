#!/usr/bin/env node
/**
 * Explicit opt-in installer / uninstaller for DeepStack's native Pi Extension.
 *
 * Guarantees:
 * - Never auto-invoked; never guesses or mutates ~/.pi unless --agent-dir is explicitly supplied.
 * - Generates a clean ESM loader package (`package.json` + `index.js`) rather than bare `.mjs`
 *   so Pi CLI 1.8.0 and Pi-Web 0.15/0.20 directory discovery reliably load it.
 * - Rollback-safe (R12-05): on --uninstall, optionally checks writer-lease status in `--repo`,
 *   NEVER deletes `.tx.lock` or `writer.active/*.op`, and removes only files bearing the DeepStack
 *   managed marker unless `--force` is passed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAsyncBridge } from './lib/async-bridge.js';

const PACKAGE_VERSION = '0.3.11';
const MARKER_FILE = '.deepstack-managed.json';
const EXT_DIR_NAME = 'deepstack-pi';

const deepstackRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sourceEntry = path.join(deepstackRoot, 'extensions', 'deepstack-pi', 'index.js');

function usage() {
  console.error(
    'Usage: node extensions/deepstack-pi/install.mjs --agent-dir <dir> <--install|--uninstall|--status> [--repo <git-repo>] [--dry-run] [--force] [--compact]',
  );
  process.exit(2);
}

function parseArgs(argv) {
  let agentDir = null;
  let repo = null;
  let action = null;
  let dryRun = false;
  let force = false;
  let compact = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--agent-dir') {
      agentDir = argv[i + 1];
      if (!agentDir || agentDir.startsWith('-')) usage();
      i += 1;
    } else if (arg === '--repo') {
      repo = argv[i + 1];
      if (!repo || repo.startsWith('-')) usage();
      i += 1;
    } else if (arg === '--install' || arg === '--uninstall' || arg === '--status') {
      if (action) usage();
      action = arg.slice(2);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--compact') {
      compact = true;
    } else {
      usage();
    }
  }

  if (!agentDir || !action) usage();
  return {
    agentDir: path.resolve(agentDir),
    repo: repo ? path.resolve(repo) : null,
    action,
    dryRun,
    force,
    compact,
  };
}

function loaderPackageJson() {
  return `${JSON.stringify({
    name: '@deepstack/pi-extension-loader',
    version: PACKAGE_VERSION,
    private: true,
    type: 'module',
    main: './index.js',
    pi: {
      extensions: ['./index.js'],
    },
  }, null, 2)}\n`;
}

function loaderEntrySource(targetEntryAbs) {
  const entryUrl = pathToFileURL(targetEntryAbs).href;
  return [
    '// Managed by DeepStack opt-in installer; do not edit manually.',
    `import deepstackPiExtension from ${JSON.stringify(entryUrl)};`,
    'export default deepstackPiExtension;',
    '',
  ].join('\n');
}

function readManagedMarker(targetDir) {
  const markerPath = path.join(targetDir, MARKER_FILE);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return parsed?.managedBy === 'deepstack-pi-installer' ? parsed : null;
  } catch {
    return null;
  }
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const extensionsDir = path.join(opts.agentDir, 'extensions');
  const targetDir = path.join(extensionsDir, EXT_DIR_NAME);
  const targetStat = safeLstat(targetDir);
  const exists = Boolean(targetStat);
  const marker = exists && targetStat.isDirectory() ? readManagedMarker(targetDir) : null;

  if (opts.action === 'status') {
    const payload = {
      ok: true,
      action: 'status',
      agentDir: opts.agentDir,
      targetDir,
      installed: exists,
      managed: Boolean(marker),
      version: marker?.version || null,
      deepstackRoot: marker?.deepstackRoot || null,
    };
    console.log(opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
    return;
  }

  if (opts.action === 'install') {
    if (!fs.existsSync(sourceEntry)) {
      console.error(`install: missing extension source ${sourceEntry}`);
      process.exit(1);
    }
    if (exists && !marker && !opts.force) {
      console.error(`install: refusing to overwrite unmanaged directory ${targetDir} without --force`);
      process.exit(1);
    }
    if (targetStat?.isSymbolicLink() && !opts.force) {
      console.error(`install: refusing symlinked target ${targetDir} without --force`);
      process.exit(1);
    }

    if (!opts.dryRun) {
      if (exists) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'package.json'), loaderPackageJson(), 'utf8');
      fs.writeFileSync(path.join(targetDir, 'index.js'), loaderEntrySource(sourceEntry), 'utf8');
      fs.writeFileSync(
        path.join(targetDir, MARKER_FILE),
        `${JSON.stringify({
          managedBy: 'deepstack-pi-installer',
          version: PACKAGE_VERSION,
          deepstackRoot,
          sourceEntry,
          installedAt: new Date().toISOString(),
        }, null, 2)}\n`,
        'utf8',
      );
    }

    const payload = {
      ok: true,
      action: 'install',
      dryRun: opts.dryRun,
      agentDir: opts.agentDir,
      targetDir,
      version: PACKAGE_VERSION,
    };
    console.log(opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
    return;
  }

  // action === 'uninstall' (R12-05 rollback-safe: check lease, never delete locks)
  let writerLeaseStatus = null;
  if (opts.repo) {
    const bridge = createAsyncBridge({ deepstackRoot });
    const statusRes = await bridge.queryWriterStatus(opts.repo);
    writerLeaseStatus = statusRes.payload || { status: statusRes.status, reason: statusRes.reason };
  }

  if (!exists) {
    const payload = {
      ok: true,
      action: 'uninstall',
      dryRun: opts.dryRun,
      removed: false,
      targetDir,
      writerLeaseStatus,
      locksUntouched: true,
    };
    console.log(opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
    return;
  }

  if (!marker && !opts.force) {
    console.error(`uninstall: refusing to remove unmanaged directory ${targetDir} without --force`);
    process.exit(1);
  }

  if (!opts.dryRun) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  const payload = {
    ok: true,
    action: 'uninstall',
    dryRun: opts.dryRun,
    removed: true,
    targetDir,
    writerLeaseStatus,
    locksUntouched: true,
    warning: writerLeaseStatus?.status === 'LOCKED' || writerLeaseStatus?.status === 'UNKNOWN'
      ? 'Active or unresolved writer lease observed in repo; residual locks were NOT deleted.'
      : null,
  };
  console.log(opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
}

await run();
