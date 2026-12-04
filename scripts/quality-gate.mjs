import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactQualityGatePlan, compactQualityGateRun } from "../lib/compact-output.mjs";
import { canonicalPath } from "../lib/path-utils.mjs";
import { cleanGitEnv } from "../lib/git-env.mjs";
import { pathUsesFilter } from "../lib/git-filters.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATEGORIES = ["format", "lint", "type", "test", "security"];
const REPORT_STATUS = new Set(["PASS", "FAIL", "NOT_CONFIGURED", "SKIPPED", "NOT_RUN", "TIMEOUT", "REJECTED"]);

function usage() {
  console.error("Usage: node scripts/quality-gate.mjs <plan|validate|run> ...");
  console.error("  plan <repo> [--manifest <file>] [--compact]");
  console.error("  validate <report.json>");
  console.error("  run <repo> --manifest <file> --mode <readonly|write-authorized> [--category <name>] [--component <id>] [--allow-command <cmd>] [--timeout-ms <n>] [--compact]");
  process.exitCode = 2;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function commandFor(repo, category) {
  const packageFile = path.join(repo, "package.json");
  if (fs.existsSync(packageFile)) {
    const pkg = readJson(packageFile);
    const scripts = pkg.scripts || {};
    const aliases = {
      format: ["format:check", "format", "fmt", "prettier", "format:write"],
      lint: ["lint", "check:lint"],
      type: ["typecheck", "type-check", "check-types", "tsc"],
      test: ["test", "test:unit", "test:pass", "test:fail"],
      security: ["security", "check:security", "audit"],
    };
    const key = aliases[category].find((candidate) => scripts[candidate]);
    if (key) {
      return { status: "NOT_RUN", command: `npm run ${key}`, source: `package.json#scripts.${key}` };
    }
  }
  return { status: "NOT_CONFIGURED", command: null, source: null };
}

function unsafeShell(command) {
  return /[;&|`$><]/.test(command) || command.includes("\n");
}

function trustCommand(repo, command, manifest, category) {
  if (!command) return { ok: false, reason: "missing-command" };
  if (unsafeShell(command)) return { ok: false, reason: "unsafe-shell-metacharacters" };
  const match = command.match(/^npm run ([a-zA-Z0-9:_-]+)$/);
  if (!match) return { ok: false, reason: "unsupported-command-shape" };
  const script = match[1];
  const packageFile = path.join(repo, "package.json");
  if (!fs.existsSync(packageFile)) return { ok: false, reason: "missing-package-json" };
  const scripts = readJson(packageFile).scripts || {};
  if (!scripts[script]) return { ok: false, reason: "script-not-in-package-json" };
  const allowed = manifest?.allow?.[category];
  if (allowed !== command) return { ok: false, reason: "command-not-in-manifest" };
  return { ok: true, script };
}

function resolveSpawnTarget(executable, args) {
  if (process.platform === "win32" && String(executable).toLowerCase() === "npm") {
    const execDir = path.dirname(process.execPath);
    const candidates = [
      path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
      path.join(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ];
    if (
      typeof process.env.npm_execpath === "string" &&
      path.basename(process.env.npm_execpath).toLowerCase() === "npm-cli.js"
    ) {
      candidates.push(process.env.npm_execpath);
    }
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { executable: process.execPath, args: [candidate, ...args] };
        }
      } catch {
        // Continue checking fallback npm-cli.js locations.
      }
    }
  }
  return { executable, args };
}

/**
 * Runs a command in its own process group and kills the whole tree on timeout.
 * spawnSync's timeout only terminates the direct child: on Windows an `npm -> node` descendant
 * keeps running (and can keep writing into the repository) after the gate already reported
 * TIMEOUT. Killing while the direct child is still alive is what lets taskkill /T find the tree.
 */
function spawnWithTimeout(target, { cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(target.executable, target.args, {
      cwd, shell: false, env, windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;
    const finish = (status, exitCode, extraStderr = "") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve({
        status,
        exitCode,
        elapsedMs: Date.now() - started,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8") || extraStderr,
      });
    };
    const killTree = () => {
      if (!Number.isInteger(child.pid)) return;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          shell: false, timeout: 15_000, encoding: "utf8", windowsHide: true,
        });
        return;
      }
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      // A command that cannot even be SPAWNED (missing executable, Windows `npm.cmd` that
      // Node cannot exec with shell:false) is an execution FAILURE, not "nothing configured".
      // Reporting NOT_CONFIGURED here turns "the gate never ran" into "the gate passed".
      finish("FAIL", null, error.message);
    });
    child.on("close", (code) => {
      finish(timedOut ? "TIMEOUT" : code === 0 ? "PASS" : "FAIL", code);
    });
    timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // Never hang the gate on an unkillable descendant.
      graceTimer = setTimeout(() => finish("TIMEOUT", null), 5_000);
    }, timeoutMs);
  });
}

async function execute(repo, command, timeoutMs) {
  const target = resolveSpawnTarget("npm", ["run", command.match(/^npm run ([a-zA-Z0-9:_-]+)$/)[1]]);
  return spawnWithTimeout(target, { cwd: repo, timeoutMs, env: cleanGitEnv() });
}

function plan(repoInput, manifestInput = null, options = {}) {
  const formatPlan = (result) =>
    options.compact ? JSON.stringify(compactQualityGatePlan(result)) : JSON.stringify(result, null, 2);

  if (manifestInput) {
    const manifest = readJson(path.resolve(manifestInput));
    if (manifest.schema === 2) {
      const components = {};
      for (const [id, component] of Object.entries(manifest.components || {})) {
        components[id] = Object.fromEntries(CATEGORIES.map(category => [category,
          component.allow?.[category] ? { status: "NOT_RUN", command: component.allow[category] }
            : { status: "NOT_CONFIGURED", command: null }]));
      }
      const result = { schema: 2, command: "plan", status: "NOT_RUN", components };
      console.log(formatPlan(result));
      return result;
    }
  }
  const repo = path.resolve(repoInput);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) throw new Error(`repository directory not found: ${repo}`);
  const checks = Object.fromEntries(CATEGORIES.map((category) => [category, commandFor(repo, category)]));
  const configured = CATEGORIES.filter((category) => checks[category].status === "NOT_RUN");
  const result = {
    schema: 1,
    command: "plan",
    repo,
    status: "NOT_RUN",
    checks,
    configured,
    unverified: configured.map((category) => `${category}: command discovered but not executed`),
  };
  console.log(formatPlan(result));
  return result;
}

function validateReport(reportInput) {
  const report = readJson(path.resolve(reportInput));
  const errors = [];
  if (report.schema !== 1 || !report.checks) errors.push("report requires schema 1 and checks");
  for (const category of CATEGORIES) {
    const item = report.checks?.[category];
    if (!item) errors.push(`missing check: ${category}`);
    else if (!REPORT_STATUS.has(item.status)) errors.push(`${category}: invalid status ${item.status}`);
    else if (item.status === "PASS" && !item.command) errors.push(`${category}: PASS requires command`);
  }
  const payload = { ok: errors.length === 0, command: "validate", errors };
  console.log(JSON.stringify(payload, null, 2));
  if (errors.length) process.exitCode = 1;
  return payload;
}

// Schema 2: explicitly configured, trusted, argv-based commands for mixed stacks.
// This is a command runner, NOT a sandbox. The repository's tracked manifest is trusted code.
// Shells and indirection wrappers: `env sh -c '…'` would otherwise bypass the shell ban.
const UNSAFE_EXECUTABLES = new Set(["sh", "bash", "dash", "zsh", "fish", "pwsh", "powershell", "cmd", "cmd.exe", "env", "xargs", "nohup", "timeout", "sudo", "doas", "su", "caffeinate"]);

function within(base, file) {
  const relative = path.relative(base, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function committedBytesMatch(repo, full) {
  const gitRoot = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repo, encoding: "utf8", shell: false, env: cleanGitEnv(), timeout: 15_000,
  });
  if (gitRoot.status !== 0) return { ok: false };
  let root;
  let repoReal;
  let realFull;
  try {
    root = canonicalPath(gitRoot.stdout.trim());
    repoReal = canonicalPath(repo);
    realFull = canonicalPath(full);
  } catch {
    return { ok: false };
  }
  if (!within(root, realFull) || !within(repoReal, realFull)) return { ok: false };
  const relative = path.relative(root, realFull).split(path.sep).join("/");
  // `git hash-object --path` would execute a repository-controlled clean filter.
  if (pathUsesFilter(root, relative)) return { ok: false, reason: "path-uses-git-filter" };

  // An index entry (even `git add -N`) does not establish authorization.
  // Only the exact committed policy bytes may authorize a spawned command.
  const committed = spawnSync("git", ["show", `HEAD:${relative}`], {
    cwd: root, encoding: null, shell: false, timeout: 15_000,
    maxBuffer: 1024 * 1024, env: cleanGitEnv(),
  });
  if (committed.status !== 0 || !Buffer.isBuffer(committed.stdout)) return { ok: false };
  try {
    const live = fs.readFileSync(realFull);
    if (live.length > 1024 * 1024) return { ok: false };
    if (live.equals(committed.stdout)) return { ok: true, buffer: live };
    // Normalize CRLF -> LF for Windows core.autocrlf=true checkouts of UTF-8 JSON files.
    const liveLf = Buffer.from(live.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
    const committedLf = Buffer.from(committed.stdout.toString("utf8").replaceAll("\r\n", "\n"), "utf8");
    return liveLf.equals(committedLf) ? { ok: true, buffer: live } : { ok: false };
  } catch { return { ok: false }; }
}

function trackedManifest(repo, manifestFile) {
  return committedBytesMatch(repo, manifestFile);
}

/** Schema 1 resolves npm script names through package.json: that file must be the committed bytes too. */
function schemaOneBindingError(repo) {
  for (const name of ["package.json", ".npmrc"]) {
    const file = path.join(repo, name);
    if (!fs.existsSync(file)) continue;
    const match = committedBytesMatch(repo, file);
    if (match.ok) continue;
    return match.reason === "path-uses-git-filter" ? "path-uses-git-filter" : `${name}-not-identical-to-committed-HEAD`;
  }
  return null;
}
function componentCommand(repo, manifest, options) {
  if (options.allowCommand) return { status: "REJECTED", reason: "dynamic-command-override-forbidden" };
  const id = options.component;
  if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return { status: "REJECTED", reason: "component-required" };
  const component = manifest.components?.[id];
  if (!component) return { status: "REJECTED", reason: "unknown-component" };
  const command = component.allow?.[options.category || "test"];
  if (!command) return { status: "NOT_CONFIGURED", reason: "no-authorized-command" };
  if (typeof command !== "object" || Array.isArray(command)) return { status: "REJECTED", reason: "invalid-command" };
  const executable = command.executable;
  const args = command.args;
  if (typeof executable !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(executable) ||
      UNSAFE_EXECUTABLES.has(executable.toLowerCase()) || !Array.isArray(args) ||
      args.length > 128 || args.some(arg => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096)) {
    return { status: "REJECTED", reason: "invalid-argv" };
  }
  const relativeCwd = component.cwd ?? ".";
  if (typeof relativeCwd !== "string" || !relativeCwd.length || path.isAbsolute(relativeCwd)) {
    return { status: "REJECTED", reason: "invalid-cwd" };
  }
  const cwd = path.resolve(repo, relativeCwd);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return { status: "REJECTED", reason: "missing-cwd" };
  const realRoot = canonicalPath(repo), realCwd = canonicalPath(cwd);
  if (realRoot !== realCwd && !within(realRoot, realCwd)) return { status: "REJECTED", reason: "cwd-escape" };
  return { status: "AUTHORIZED", executable, args, cwd, component: id };
}
async function runComponent(repo, manifest, options) {
  const formatRun = (result, rawStdout = "", rawStderr = "") =>
    options.compact ? compactQualityGateRun(result, rawStdout, rawStderr) : result;
  const category = options.category || "test";
  const mode = options.mode || "write-authorized";
  if (!CATEGORIES.includes(category) || !["readonly", "write-authorized"].includes(mode)) {
    return formatRun({ schema: 2, command: "run", status: "REJECTED", reason: "invalid-mode-or-category" });
  }
  const manifestBytes = trackedManifest(repo, path.resolve(options.manifest));
  if (!manifestBytes.ok) {
    const reason = manifestBytes.reason === "path-uses-git-filter" ? "path-uses-git-filter" : "manifest-not-identical-to-committed-HEAD";
    return formatRun({ schema: 2, command: "run", status: "REJECTED", reason });
  }
  try { Object.assign(manifest, JSON.parse(manifestBytes.buffer.toString("utf8"))); } catch {
    return formatRun({ schema: 2, command: "run", status: "REJECTED", reason: "manifest-json-invalid" });
  }
  if (mode === "readonly" && (manifest.readonlySkipCategories || ["format"]).includes(category)) {
    return formatRun({ schema: 2, command: "run", category, status: "SKIPPED", reason: "readonly-skip" });
  }
  const spec = componentCommand(repo, manifest, { ...options, category });
  if (spec.status !== "AUTHORIZED") return formatRun({ schema: 2, command: "run", category, component: options.component, ...spec });
  const timeoutMs = Number(options.timeoutMs ?? 30_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) {
    return formatRun({ schema: 2, command: "run", status: "REJECTED", reason: "invalid-timeout" });
  }
  const target = resolveSpawnTarget(spec.executable, spec.args);
  const executed = await spawnWithTimeout(target, {
    cwd: spec.cwd,
    timeoutMs,
    env: cleanGitEnv(),
  });
  const { status, stdout: rawStdout, stderr: rawStderr } = executed;
  return formatRun({
    schema: 2, command: "run", category, component: spec.component,
    status, executable: spec.executable, args: spec.args, cwd: spec.cwd,
    exitCode: executed.exitCode, elapsedMs: executed.elapsedMs,
    stdoutTail: rawStdout.slice(-400),
    stderrTail: rawStderr.slice(-400),
  }, rawStdout, rawStderr);
}

async function runCategory(repoInput, options) {
  const emit = (result, rawStdout = "", rawStderr = "") => {
    const out = options.compact ? compactQualityGateRun(result, rawStdout, rawStderr) : result;
    console.log(JSON.stringify(out));
    if (["FAIL", "TIMEOUT", "REJECTED"].includes(out.status)) process.exitCode = 1;
    return out;
  };
  const repo = path.resolve(repoInput);
  const manifest = readJson(path.resolve(options.manifest));
  if (manifest.schema === 2) {
    const result = await runComponent(repo, manifest, options);
    console.log(JSON.stringify(result));
    if (["FAIL", "TIMEOUT", "REJECTED"].includes(result.status)) process.exitCode = 1;
    return result;
  }
  const mode = options.mode || "write-authorized";
  const category = options.category || "test";
  const timeoutMs = Number(options.timeoutMs ?? 30_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) {
    return emit({ schema: 1, action: "run", repo, mode, category, status: "REJECTED", command: null, reason: "invalid-timeout" });
  }
  if (!["readonly", "write-authorized"].includes(mode)) throw new Error(`invalid mode: ${mode}`);
  const manifestBytes = trackedManifest(repo, path.resolve(options.manifest));
  if (!manifestBytes.ok) {
    const reason = manifestBytes.reason === "path-uses-git-filter" ? "path-uses-git-filter" : "manifest-not-identical-to-committed-HEAD";
    return emit({ schema: 1, action: "run", repo, mode, category, status: "REJECTED", command: null, reason });
  }
  try {
    Object.assign(manifest, JSON.parse(manifestBytes.buffer.toString("utf8")));
  } catch {
    return emit({ schema: 1, action: "run", repo, mode, category, status: "REJECTED", command: null, reason: "manifest-json-invalid" });
  }
  const bindingError = schemaOneBindingError(repo);
  if (bindingError) {
    return emit({ schema: 1, action: "run", repo, mode, category, status: "REJECTED", command: null, reason: bindingError });
  }
  if (mode === "readonly" && (manifest.readonlySkipCategories || []).includes(category)) {
    return emit({ schema: 1, action: "run", repo, mode, category, status: "SKIPPED", reason: "readonly-skip", command: null });
  }
  let command = options.allowCommand || manifest.allow?.[category];
  if (!command) {
    const discovered = commandFor(repo, category);
    command = discovered.command;
    if (!command) {
      return emit({ schema: 1, action: "run", repo, mode, category, status: "NOT_CONFIGURED", command: null });
    }
  }
  const trust = trustCommand(repo, command, manifest, category);
  if (!trust.ok) {
    return emit({ schema: 1, action: "run", repo, mode, category, status: "REJECTED", command, reason: trust.reason });
  }
  const executed = await execute(repo, command, timeoutMs);
  return emit({
    schema: 1,
    action: "run",
    repo,
    mode,
    category,
    status: executed.status,
    command,
    exitCode: executed.exitCode,
    elapsedMs: executed.elapsedMs,
    stdoutTail: executed.stdout.slice(-400),
    stderrTail: executed.stderr.slice(-400),
  }, executed.stdout, executed.stderr);
}

function parsePlanArgs(argv) {
  let repo = null;
  let manifest = null;
  let compact = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--manifest") {
      manifest = argv[++index];
      if (!manifest) throw new Error("plan --manifest requires a file");
    } else if (token === "--compact") compact = true;
    else if (token.startsWith("-") || repo) throw new Error(`unknown plan option: ${token}`);
    else repo = token;
  }
  if (!repo) throw new Error("plan requires <repo>");
  return { repo, manifest, options: { compact } };
}

function parseRunArgs(argv) {
  const repo = argv[0];
  const options = { timeoutMs: 30_000, compact: false };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--manifest") options.manifest = argv[++index];
    else if (token === "--mode") options.mode = argv[++index];
    else if (token === "--category") options.category = argv[++index];
    else if (token === "--component") options.component = argv[++index];
    else if (token === "--allow-command") options.allowCommand = argv[++index];
    else if (token === "--timeout-ms") options.timeoutMs = argv[++index];
    else if (token === "--compact") options.compact = true;
    else throw new Error(`unknown run option: ${token}`);
  }
  if (!repo || !options.manifest) throw new Error("run requires <repo> --manifest <file>");
  return { repo, options };
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "plan" && rest.length) {
    const { repo, manifest, options } = parsePlanArgs(rest);
    plan(repo, manifest, options);
  }
  else if (command === "validate" && rest[0]) validateReport(rest[0]);
  else if (command === "run") {
    const { repo, options } = parseRunArgs(rest);
    await runCategory(repo, options);
  }
  else usage();
} catch (error) {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 1;
}