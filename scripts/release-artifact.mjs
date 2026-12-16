#!/usr/bin/env node
/**
 * Public distribution artifact gate (Issue #36).
 *
 * Builds the real `npm pack` tarball, unpacks it into a clean directory, and verifies the
 * shipped artifact itself (not the git checkout):
 *   1. scripts/check-plugin.mjs passes in the unpack root
 *   2. every Skill/doc local reference resolves inside the package
 *   3. the Pi-Web extension actually loads and registers, with canonical Skills present
 *   4. MiniMax Code staging produces a runnable plugin (MCP entry + MiniApp runtime deps)
 *   5. packaged CLI bins behave as advertised; verify.mjs fails with its source-only limit
 *   6. file manifest, hashes, secret scan and zero-dependency import closure
 *
 * Source-development gate remains scripts/verify.mjs (needs tests/, fixtures/, CI workflows
 * that are intentionally not shipped).
 *
 * Usage:
 *   node scripts/release-artifact.mjs [--out <record.json>] [--tgz <existing.tgz>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

export const SKILL_DOC_CLOSURE = [
  "docs/HOST-CAPABILITIES.md",
  "docs/HOST-ACCEPTANCE.md",
  "docs/HOST-VALIDATION.md",
  "docs/MODEL-POLICY.md",
  "docs/ENGINEERING-GOVERNANCE.md",
  "docs/TASK-ENVELOPE.md",
  "docs/VERIFICATION.md",
];

const REQUIRED_FILES = [
  "package.json",
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  ".zcode-plugin/plugin.json",
  "LICENSE",
  "README.md",
  "extensions/deepstack-pi/index.js",
  "extensions/deepstack-pi/install.mjs",
  "extensions/deepstack-pi/package.json",
  "adapters/mcp-bridge/mcp-stdio-server.mjs",
  "adapters/mcp-bridge/ops-piweb-gateway.mjs",
  "adapters/mcp-bridge/serve-gateway.mjs",
  "adapters/minimax-code/stage-package.mjs",
  "adapters/minimax-code/deepstack-console/.minimax-plugin/plugin.json",
  "adapters/minimax-code/deepstack-console/deepstack-bridge.mcp.json",
  "adapters/minimax-code/deepstack-console/miniapp/miniapp.json",
  "adapters/minimax-code/deepstack-console/miniapp/node/server.mjs",
  ...SKILL_DOC_CLOSURE,
];

const ALLOWED_TOP_LEVEL = new Set([
  ".claude-plugin", ".zcode-plugin", "adapters", "docs", "evals", "extensions", "lib",
  "scripts", "skills", "package.json", "plugin.json", "LICENSE", "README.md",
  "README.en.md", "CHANGELOG.md",
]);
const FORBIDDEN_PREFIXES = ["tests/", "fixtures/", "templates/", ".github/", "node_modules/", ".git/", "docs/evidence/", "docs/reviews/", "docs/diagrams/"];
const SECRET_PATTERNS = [
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["openai-style-key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["npm-token", /\bnpm_[A-Za-z0-9]{20,}\b/],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
];

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function walkFiles(root, relDir = "") {
  const start = relDir ? path.join(root, relDir) : root;
  if (!fs.existsSync(start)) return [];
  const out = [];
  for (const entry of fs.readdirSync(start, { withFileTypes: true })) {
    const rel = relDir ? path.posix.join(relDir, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function stripFence(text) {
  return text.replace(/```[\s\S]*?```/g, "");
}

export function validateSkillReferences(root) {
  const broken = [];
  const visited = new Set();
  const queue = [];
  const skillsRoot = path.join(root, "skills");
  if (!fs.existsSync(skillsRoot)) return { ok: false, checkedFiles: 0, broken: ["skills/: missing directory"] };
  for (const rel of walkFiles(root, "skills")) {
    if (rel.endsWith(".md")) queue.push(rel);
  }
  for (const rel of ["README.md", "README.en.md", "CHANGELOG.md"]) {
    if (fs.existsSync(path.join(root, rel))) queue.push(rel);
  }
  let checkedFiles = 0;
  while (queue.length) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    checkedFiles += 1;
    const raw = fs.readFileSync(abs, "utf8");
    const text = stripFence(raw);
    const follow = [];
    // Backticked relative file references (mirrors check-plugin.mjs; includes runtime JSON such as goal-adapters.json).
    for (const match of raw.matchAll(/`((?:\.\.?\/)[^`\s]+)`/g)) {
      const ref = match[1];
      if (ref.includes("<") || ref.includes(">") || ref.includes("*")) continue;
      const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ref));
      if (targetRel.startsWith("../") || !fs.existsSync(path.join(root, targetRel))) {
        broken.push(`${rel}: broken local reference ${ref}`);
      } else if (targetRel.endsWith(".md")) {
        follow.push(targetRel);
      }
    }
    // Markdown links inside skills and inside the docs closure they pull in.
    for (const match of text.matchAll(/\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
      const rawTarget = match[1].trim();
      if (!rawTarget || rawTarget.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) continue;
      const targetPath = rawTarget.split("#")[0].split("?")[0];
      if (!targetPath) continue;
      const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), targetPath));
      if (targetRel.startsWith("../") || !fs.existsSync(path.join(root, targetRel))) {
        broken.push(`${rel}: broken markdown link ${rawTarget}`);
      } else if (targetRel.endsWith(".md")) {
        follow.push(targetRel);
      }
    }
    for (const next of follow) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return { ok: broken.length === 0, checkedFiles, broken };
}

function resolveRelativeImport(fromRel, specifier, root) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  if (base.startsWith("../")) return null;
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, `${base}/index.js`, `${base}/index.mjs`]) {
    if (fs.existsSync(path.join(root, candidate))) return candidate;
  }
  return null;
}

export function validateImportClosure(root, dirs) {
  const issues = [];
  let checked = 0;
  const files = [];
  for (const dir of dirs) {
    for (const rel of walkFiles(root, dir)) {
      if (rel.endsWith(".mjs") || rel.endsWith(".js")) files.push(rel);
    }
  }
  for (const rel of files) {
    checked += 1;
    const source = fs.readFileSync(path.join(root, rel), "utf8");
    const specifiers = new Set();
    for (const match of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) specifiers.add(match[1]);
    for (const match of source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) specifiers.add(match[1]);
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specifiers.add(match[1]);
    for (const spec of specifiers) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        if (!resolveRelativeImport(rel, spec, root)) issues.push(`${rel}: unresolved import ${spec}`);
      } else {
        issues.push(`${rel}: external dependency ${spec}`);
      }
    }
  }
  return { ok: issues.length === 0, checkedFiles: checked, issues };
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    shell: false,
    env: options.env ?? process.env,
  });
}

function resolveNpmInvocation() {
  const execPath = process.env.npm_execpath;
  if (execPath && execPath.endsWith(".js") && fs.existsSync(execPath)) {
    return { command: process.execPath, prefixArgs: [execPath] };
  }
  if (process.platform === "win32") {
    const candidates = [path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")];
    const where = run("where", ["npm"]);
    for (const line of String(where.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (line.toLowerCase().endsWith("npm.cmd")) {
        candidates.push(path.join(path.dirname(line), "node_modules", "npm", "bin", "npm-cli.js"));
      }
    }
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return { command: process.execPath, prefixArgs: [candidate] };
    }
    return null;
  }
  return { command: "npm", prefixArgs: [] };
}

function packTarball(packDir) {
  const npm = resolveNpmInvocation();
  if (!npm) throw new Error("npm-cli.js not found for artifact packing");
  const res = run(npm.command, [...npm.prefixArgs, "pack", "--pack-destination", packDir], { cwd: repoRoot });
  if (res.status !== 0) throw new Error(`npm pack failed (${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
  const tgzName = String(res.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
  if (!tgzName || !tgzName.endsWith(".tgz")) throw new Error(`npm pack produced no tarball: ${res.stdout}`);
  return path.join(packDir, tgzName);
}

async function checkExtensionAndSkills(unpackRoot, pkg) {
  const issues = [];
  const rootPi = pkg.pi ?? {};
  const extList = Array.isArray(rootPi.extensions) ? rootPi.extensions : [];
  if (extList.length === 0) issues.push("package.json: pi.extensions is empty");
  for (const rel of extList) {
    const abs = path.resolve(unpackRoot, rel);
    if (!abs.startsWith(unpackRoot + path.sep) || !fs.existsSync(abs)) issues.push(`package.json: pi extension missing ${rel}`);
  }
  const skillsRel = typeof rootPi.skills === "string" ? rootPi.skills : "./skills";
  const skillsDir = path.resolve(unpackRoot, skillsRel);
  if (!skillsDir.startsWith(unpackRoot + path.sep) || !fs.existsSync(skillsDir)) issues.push(`package.json: pi skills directory missing ${skillsRel}`);

  const extPkg = JSON.parse(fs.readFileSync(path.join(unpackRoot, "extensions/deepstack-pi/package.json"), "utf8"));
  if (extPkg.version !== pkg.version) issues.push(`extensions/deepstack-pi/package.json version ${extPkg.version} != ${pkg.version}`);
  for (const rel of extPkg.pi?.extensions ?? []) {
    const abs = path.resolve(unpackRoot, "extensions/deepstack-pi", rel);
    if (!fs.existsSync(abs)) issues.push(`core extension entry missing ${rel}`);
  }

  const mod = await import(pathToFileURL(path.join(unpackRoot, "extensions/deepstack-pi/index.js")).href);
  if (typeof mod.createDeepStackExtension !== "function") issues.push("extension index.js does not export createDeepStackExtension");
  let build = null;
  let registered = { commands: [], tools: [] };
  if (typeof mod.createDeepStackExtension === "function") {
    const ext = mod.createDeepStackExtension({ deepstackRoot: unpackRoot });
    build = await ext.verifyBuildIdentityAsync(unpackRoot);
    if (!build.ok) issues.push(`verifyBuildIdentityAsync failed: ${build.reason}`);
    else if (build.extVersion !== pkg.version) issues.push(`extension build identity version ${build.extVersion} != ${pkg.version}`);
    const commands = new Map();
    const tools = new Map();
    ext.register({
      on: () => {},
      registerCommand: (name, options) => commands.set(name, options),
      registerTool: (definition) => tools.set(definition.name, definition),
      events: { emit: () => {} },
    });
    registered = { commands: [...commands.keys()].sort(), tools: [...tools.keys()].sort() };
    if (!commands.has("deepstack")) issues.push("extension did not register /deepstack");
    if (!tools.has("deepstack_status")) issues.push("extension did not register deepstack_status");
  }

  const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const skillNames = [];
  for (const dir of skillDirs) {
    const file = path.join(skillsDir, dir, "SKILL.md");
    if (!fs.existsSync(file)) {
      issues.push(`skills/${dir}: missing SKILL.md`);
      continue;
    }
    const text = fs.readFileSync(file, "utf8");
    const match = text.match(/^---\r?\n[\s\S]*?\bname:\s*([^\r\n]+)/);
    const name = match ? match[1].trim().replace(/^['"]|['"]$/g, "") : null;
    if (name !== dir) issues.push(`skills/${dir}: frontmatter name ${name} != directory`);
    else skillNames.push(name);
  }
  if (!skillNames.includes("deepstack")) issues.push("skills: router skill deepstack missing");
  if (skillNames.length !== skillDirs.length) issues.push("skills: not every skill directory loaded a valid SKILL.md");

  return {
    ok: issues.length === 0,
    detail: `loaded extension=${registered.commands.join(",")} tools=${registered.tools.join(",")} skills=${skillNames.length}${build?.ok ? ` build=${build.extVersion}` : ""}`,
    issues,
  };
}

export async function validateMiniMaxStagedArtifact(outDir, pkg) {
  const issues = [];
  const required = [
    ".minimax-plugin/plugin.json",
    ".deepstack-staged",
    "deepstack-bridge.mcp.json",
    "miniapp/miniapp.json",
    "miniapp/node/server.mjs",
    "miniapp/node/mcp-entry.mjs",
    "miniapp/node/sdk-client.mjs",
    "miniapp/node/lib/agent-bridge.mjs",
    "miniapp/client/index.html",
    "evals/hosts.json",
    "evals/goal-adapters.json",
  ];
  for (const rel of required) {
    if (!fs.existsSync(path.join(outDir, rel))) issues.push(`staged package missing ${rel}`);
  }
  const pluginJson = JSON.parse(fs.readFileSync(path.join(outDir, ".minimax-plugin/plugin.json"), "utf8"));
  if (pluginJson.version !== pkg.version) issues.push(`staged plugin.json version ${pluginJson.version} != ${pkg.version}`);
  for (const rel of pluginJson.skills || []) {
    if (!fs.existsSync(path.join(outDir, rel))) issues.push(`staged skill missing ${rel}`);
  }
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(outDir, "deepstack-bridge.mcp.json"), "utf8"));
  const mcpArgs = mcpConfig.mcpServers?.["deepstack-bridge"]?.args ?? [];
  for (const arg of mcpArgs) {
    if (arg.startsWith("./") && !fs.existsSync(path.join(outDir, arg))) issues.push(`staged MCP entry missing ${arg}`);
  }
  const miniapp = JSON.parse(fs.readFileSync(path.join(outDir, "miniapp/miniapp.json"), "utf8"));
  const miniappEntry = miniapp.runtime?.entry;
  if (!miniappEntry || !fs.existsSync(path.join(outDir, miniappEntry))) issues.push(`staged MiniApp entry missing ${miniappEntry}`);

  const stagedDocs = walkFiles(outDir, "docs");
  const expectedDocs = [...SKILL_DOC_CLOSURE].sort();
  if (JSON.stringify(stagedDocs) !== JSON.stringify(expectedDocs)) {
    issues.push(`staged docs/ mismatch: ${JSON.stringify(stagedDocs)}`);
  }
  const skillRefs = validateSkillReferences(outDir);
  if (!skillRefs.ok) issues.push(...skillRefs.broken.map((item) => `staged: ${item}`));

  const closure = validateImportClosure(outDir, ["miniapp", "skills"]);
  if (!closure.ok) issues.push(...closure.issues.map((issue) => `staged: ${issue}`));

  const mcpMod = await import(pathToFileURL(path.join(outDir, "miniapp/node/mcp-entry.mjs")).href);
  if (typeof mcpMod.createMcpRouter !== "function") issues.push("staged mcp-entry.mjs does not export createMcpRouter");
  const serverMod = await import(pathToFileURL(path.join(outDir, "miniapp/node/server.mjs")).href);
  if (typeof serverMod.start !== "function") issues.push("staged miniapp server.mjs does not export start");

  return {
    ok: issues.length === 0,
    detail: `staged skills=${(pluginJson.skills || []).length} docs=${stagedDocs.length} refs=${skillRefs.checkedFiles} mcpEntry=${path.basename(mcpArgs[0] || "")} miniapp=${path.basename(miniappEntry || "")}`,
    issues,
  };
}

async function checkMiniMaxStaging(unpackRoot, pkg, tmpDir) {
  const stageMod = await import(pathToFileURL(path.join(unpackRoot, "adapters/minimax-code/stage-package.mjs")).href);
  const outDir = path.join(tmpDir, "minimax-stage");
  const staged = stageMod.stageMiniMaxPackage(outDir, { version: pkg.version });
  const versionIssues = [];
  if (staged.version !== pkg.version) versionIssues.push(`staged plugin version ${staged.version} != ${pkg.version}`);
  const validation = await validateMiniMaxStagedArtifact(outDir, pkg);
  return {
    ok: versionIssues.length === 0 && validation.ok,
    detail: validation.detail,
    issues: [...versionIssues, ...validation.issues],
  };
}

function checkCliEntries(unpackRoot, pkg) {
  const issues = [];
  const bins = pkg.bin ?? {};
  const expected = ["deepstack-doctor", "deepstack-hook", "deepstack-install-hooks"];
  if (Object.prototype.hasOwnProperty.call(bins, "deepstack-verify")) {
    issues.push("deepstack-verify must not be advertised in the package: scripts/verify.mjs is source-repository-only");
  }
  for (const name of expected) {
    if (!bins[name]) issues.push(`bin missing ${name}`);
  }
  const summaries = [];
  for (const [name, rel] of Object.entries(bins)) {
    const abs = path.resolve(unpackRoot, rel);
    if (!abs.startsWith(unpackRoot + path.sep) || !fs.existsSync(abs)) {
      issues.push(`bin ${name}: target missing ${rel}`);
      continue;
    }
    const res = run(process.execPath, [abs, "--help"], { cwd: unpackRoot });
    const firstLine = String(res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
    if (res.status !== 2 || !firstLine.includes("用法：")) {
      issues.push(`bin ${name} --help expected exit 2 with 用法, got exit ${res.status}: ${firstLine}`);
    } else {
      summaries.push(`${name}=exit${res.status}`);
    }
  }
  const verifyRes = run(process.execPath, [path.join(unpackRoot, "scripts/verify.mjs")], { cwd: unpackRoot });
  let verifyPayload = null;
  try { verifyPayload = JSON.parse(verifyRes.stdout); } catch { /* reported below */ }
  if (verifyRes.status !== 2 || verifyPayload?.status !== "SOURCE_REPOSITORY_ONLY") {
    issues.push(`packaged scripts/verify.mjs must fail with SOURCE_REPOSITORY_ONLY (got exit ${verifyRes.status})`);
  } else {
    summaries.push("verify=SOURCE_REPOSITORY_ONLY");
  }
  const benchRes = run(process.execPath, [path.join(unpackRoot, "scripts/offline-bench.mjs"), "--compact"], { cwd: unpackRoot });
  let benchPayload = null;
  try { benchPayload = JSON.parse(benchRes.stdout); } catch { /* reported below */ }
  if (benchRes.status !== 0 || benchPayload?.ok !== true) {
    issues.push(`packaged scripts/offline-bench.mjs --compact failed (exit ${benchRes.status})`);
  } else {
    summaries.push("offline-bench=ok");
  }
  return { ok: issues.length === 0, detail: summaries.join(" "), issues };
}

function checkArtifactContents(unpackRoot, files, pkg) {
  const issues = [];
  for (const rel of REQUIRED_FILES) {
    if (!files.includes(rel)) issues.push(`missing required file ${rel}`);
  }
  const topLevel = new Set(files.map((rel) => rel.split("/")[0]));
  for (const top of topLevel) {
    if (!ALLOWED_TOP_LEVEL.has(top)) issues.push(`unexpected top-level entry ${top}`);
  }
  for (const rel of files) {
    for (const prefix of FORBIDDEN_PREFIXES) {
      if (rel.startsWith(prefix)) issues.push(`forbidden artifact entry ${rel}`);
    }
    if (rel.endsWith(".tgz")) issues.push(`nested tarball ${rel}`);
    if (/(^|\/)\.env(\.|$)|(^|\/)id_(rsa|ed25519|ecdsa)$|\.pem$/.test(rel)) issues.push(`secret-like file name ${rel}`);
  }
  const docsShipped = files.filter((rel) => rel.startsWith("docs/")).sort();
  const expectedDocs = [...SKILL_DOC_CLOSURE].sort();
  if (JSON.stringify(docsShipped) !== JSON.stringify(expectedDocs)) {
    issues.push(`docs/ shipped set mismatch: ${JSON.stringify(docsShipped)}`);
  }
  if (files.includes("tests/check-plugin.test.mjs")) issues.push("tests must not be shipped");
  if (pkg.bin && Object.prototype.hasOwnProperty.call(pkg.bin, "deepstack-verify")) issues.push("deepstack-verify bin still advertised");
  return { ok: issues.length === 0, detail: `files=${files.length} docs=${docsShipped.length}`, issues };
}

function scanSecrets(unpackRoot, files) {
  const hits = [];
  for (const rel of files) {
    if (rel.endsWith(".png") || rel.endsWith(".ico") || rel.endsWith(".jpg")) continue;
    const buffer = fs.readFileSync(path.join(unpackRoot, rel));
    if (buffer.includes(0)) continue;
    const text = buffer.toString("utf8");
    for (const [label, pattern] of SECRET_PATTERNS) {
      if (pattern.test(text)) hits.push(`${rel}: ${label}`);
    }
  }
  return { ok: hits.length === 0, detail: hits.length ? hits.join("; ") : `scanned ${files.length} files`, issues: hits };
}

function checkPluginInUnpack(unpackRoot) {
  const res = run(process.execPath, [path.join(unpackRoot, "scripts/check-plugin.mjs")], { cwd: unpackRoot });
  const out = `${res.stdout || ""}${res.stderr || ""}`.trim();
  return {
    ok: res.status === 0,
    detail: out.split(/\r?\n/).slice(0, 3).join(" | "),
    issues: res.status === 0 ? [] : out.split(/\r?\n/),
  };
}

export async function runArtifactGate({ tgzPath = null, outPath = null } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deepstack-release-"));
  const checks = [];
  const record = (name, result) => checks.push({ name, ok: Boolean(result.ok), detail: result.detail || "", issues: result.issues || [] });
  const safe = async (name, fn) => {
    try {
      record(name, await fn());
    } catch (error) {
      record(name, { ok: false, detail: error.message, issues: [error.message] });
    }
  };
  try {
    let tgz = tgzPath ? path.resolve(tgzPath) : null;
    if (tgz && !fs.existsSync(tgz)) throw new Error(`tarball not found: ${tgz}`);
    if (!tgz) {
      const packDir = path.join(tmpRoot, "pack");
      fs.mkdirSync(packDir, { recursive: true });
      await safe("npm-pack", () => {
        tgz = packTarball(packDir);
        return { ok: true, detail: path.basename(tgz) };
      });
    }
    if (!tgz) {
      const failureBody = {
        schema: 1,
        gate: "release-artifact",
        ok: false,
        version: null,
        tarball: null,
        checks,
        files: [],
      };
      if (outPath) {
        const absOut = path.resolve(outPath);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, `${JSON.stringify(failureBody, null, 2)}\n`, "utf8");
      }
      return { ...failureBody, files: "0 files" };
    }
    const tgzBuffer = fs.readFileSync(tgz);
    const unpackDir = path.join(tmpRoot, "unpack");
    fs.mkdirSync(unpackDir, { recursive: true });
    const tarRes = run("tar", ["-xzf", tgz, "-C", unpackDir]);
    if (tarRes.status !== 0) throw new Error(`tar extraction failed: ${(tarRes.stderr || "").trim()}`);
    const unpackRoot = path.join(unpackDir, "package");
    if (!fs.existsSync(unpackRoot)) throw new Error("tarball has no package/ root");

    const pkg = JSON.parse(fs.readFileSync(path.join(unpackRoot, "package.json"), "utf8"));
    const files = walkFiles(unpackRoot);
    const fileRecords = files.map((rel) => {
      const buffer = fs.readFileSync(path.join(unpackRoot, rel));
      return { path: rel, bytes: buffer.length, sha256: sha256(buffer) };
    });
    const totalBytes = fileRecords.reduce((sum, item) => sum + item.bytes, 0);

    await safe("check-plugin", () => checkPluginInUnpack(unpackRoot));
    await safe("skill-doc-references", () => {
      const r = validateSkillReferences(unpackRoot);
      return { ok: r.ok, detail: `checked ${r.checkedFiles} markdown files`, issues: r.broken };
    });
    await safe("piweb-extension-and-skills", () => checkExtensionAndSkills(unpackRoot, pkg));
    await safe("minimax-code-staging", () => checkMiniMaxStaging(unpackRoot, pkg, tmpRoot));
    await safe("cli-entries", () => checkCliEntries(unpackRoot, pkg));
    await safe("artifact-contents", () => checkArtifactContents(unpackRoot, files, pkg));
    await safe("secret-scan", () => scanSecrets(unpackRoot, files));
    await safe("dependency-closure", () => {
      const r = validateImportClosure(unpackRoot, ["scripts", "lib", "extensions", "adapters"]);
      return { ok: r.ok, detail: `checked ${r.checkedFiles} modules`, issues: r.issues };
    });

    const ok = checks.every((check) => check.ok);
    const recordBody = {
      schema: 1,
      gate: "release-artifact",
      ok,
      version: pkg.version,
      tarball: {
        filename: path.basename(tgz),
        bytes: tgzBuffer.length,
        sha256: sha256(tgzBuffer),
        unpackedFileCount: files.length,
        unpackedBytes: totalBytes,
      },
      checks,
      files: fileRecords,
    };
    if (outPath) {
      const absOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, `${JSON.stringify(recordBody, null, 2)}\n`, "utf8");
    }
    const summary = { ...recordBody, files: `${fileRecords.length} files (${totalBytes} bytes); pass --out to write the full list` };
    return summary;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = { outPath: null, tgzPath: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else if (argv[i] === "--out") args.outPath = argv[++i] ?? null;
    else if (argv[i] === "--tgz") args.tgzPath = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log("用法：node scripts/release-artifact.mjs [--out <record.json>] [--tgz <existing.tgz>]");
      process.exit(0);
    }
    const result = await runArtifactGate({ tgzPath: args.tgzPath, outPath: args.outPath });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`ERROR ${error.message}`);
    process.exitCode = 2;
  }
}
