#!/usr/bin/env node
/**
 * Stages a self-contained, installable MiniMax Code 3.1.26 plugin + MiniApp package
 * into an isolated target directory (e.g. `/tmp/...`), preserving `skills/` as the
 * single canonical authority in git (zero duplicated SKILL.md files committed).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_DOC_CLOSURE } from '../../scripts/release-artifact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const templateRoot = path.join(here, 'deepstack-console');

// Written by this script into every directory it stages. Its absence is what makes a
// recursive delete of the target unsafe: we would be deleting someone else's data.
const STAGE_MARKER = '.deepstack-staged';

function assertSafeTarget(out) {
  const root = path.parse(out).root;
  if (out === root) throw new Error('refuse-filesystem-root-target');
  if (out === repoRoot || out.startsWith(repoRoot + path.sep)) {
    throw new Error('refuse-target-inside-repository: stage into a temp directory instead');
  }
  const home = os.homedir();
  if (out === home || out.startsWith(path.join(home, '.minimax') + path.sep) || out === path.join(home, '.minimax')) {
    throw new Error('refuse-target-in-user-data: never overwrite ~/.minimax');
  }
  if (!fs.existsSync(out)) return;
  const stat = fs.lstatSync(out);
  if (stat.isSymbolicLink()) throw new Error('refuse-symlink-target');
  if (!stat.isDirectory()) throw new Error('refuse-non-directory-target');
  if (!fs.existsSync(path.join(out, STAGE_MARKER))) {
    throw new Error('refuse-unmanaged-directory: target was not staged by this script');
  }
}

export function stageMiniMaxPackage(targetDir, { version = null } = {}) {
  const out = path.resolve(targetDir);
  assertSafeTarget(out);
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(templateRoot, out, { recursive: true });
  fs.writeFileSync(path.join(out, STAGE_MARKER), `${new Date().toISOString()}\n`, 'utf8');

  // Stage canonical skills as FULL directories (SKILL.md plus playbooks/ and
  // references/): the host loads plugin-level skills from the staged tree, so
  // copying only SKILL.md yields progressive-disclosure skills with no payload.
  const skillsOut = path.join(out, 'skills');
  fs.mkdirSync(skillsOut, { recursive: true });
  const skillRefs = [];
  const srcSkills = path.join(repoRoot, 'skills');
  for (const entry of fs.readdirSync(srcSkills, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(srcSkills, entry.name, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      fs.cpSync(path.join(srcSkills, entry.name), path.join(skillsOut, entry.name), { recursive: true });
      skillRefs.push(`skills/${entry.name}/SKILL.md`);
    }
  }

  // Skills reference the same docs closure the npm artifact ships (../../docs/*.md).
  for (const rel of SKILL_DOC_CLOSURE) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) throw new Error(`missing skill doc: ${rel}`);
    const dest = path.join(out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  // Docs link ../evals/hosts.json and Skills read ../../evals/goal-adapters.json.
  for (const rel of ['evals/hosts.json', 'evals/goal-adapters.json']) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) throw new Error(`missing skill dependency: ${rel}`);
    const dest = path.join(out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }

  // Stage self-contained MCP bridge entry under miniapp/node/
  const nodeOut = path.join(out, 'miniapp', 'node');
  fs.mkdirSync(path.join(nodeOut, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'lib', 'agent-bridge.mjs'), path.join(nodeOut, 'lib', 'agent-bridge.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'adapters', 'mcp-bridge', 'sdk-client.mjs'), path.join(nodeOut, 'sdk-client.mjs'));
  const mcpServerSrc = fs.readFileSync(path.join(repoRoot, 'adapters', 'mcp-bridge', 'mcp-stdio-server.mjs'), 'utf8')
    .replace("'../../lib/agent-bridge.mjs'", "'./lib/agent-bridge.mjs'");
  fs.writeFileSync(path.join(nodeOut, 'mcp-entry.mjs'), mcpServerSrc, 'utf8');

  // Update plugin manifest skills list and optional version (for rollback/upgrade drills)
  const pluginJsonPath = path.join(out, '.minimax-plugin', 'plugin.json');
  const pluginJson = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
  pluginJson.skills = skillRefs.sort();
  if (version) pluginJson.version = version;
  fs.writeFileSync(pluginJsonPath, `${JSON.stringify(pluginJson, null, 2)}\n`, 'utf8');

  if (version) {
    const pkgPath = path.join(out, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = version;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }

  return {
    outDir: out,
    version: pluginJson.version,
    skillsCount: skillRefs.length,
    docsCount: SKILL_DOC_CLOSURE.length,
    mcpEntry: path.join(nodeOut, 'mcp-entry.mjs'),
    miniappEntry: path.join(nodeOut, 'server.mjs'),
  };
}

if (process.argv[1] && process.argv[1].endsWith('stage-package.mjs')) {
  const target = process.argv[2];
  if (!target) {
    console.error('用法：node adapters/minimax-code/stage-package.mjs <targetDir>');
    process.exit(2);
  }
  console.log(JSON.stringify(stageMiniMaxPackage(target), null, 2));
}
