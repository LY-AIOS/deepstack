#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { canonicalPath } from "../lib/path-utils.mjs";
import { cleanGitEnv } from "../lib/git-env.mjs";

const [, , command, repoArg, baselineArg] = process.argv;

function fail(message, code = 64) {
  console.error(`readonly-guard: ${message}`);
  process.exit(code);
}

if (!["snapshot", "verify"].includes(command) || !repoArg || !baselineArg) {
  fail("usage: readonly-guard.mjs <snapshot|verify> <git-root> <baseline.json>");
}

let repo;
try {
  repo = canonicalPath(repoArg);
} catch (error) {
  fail(`cannot resolve Git root: ${error.message}`);
}
const resolvedBaseline = path.resolve(baselineArg);
let baselineParent;
try {
  baselineParent = canonicalPath(path.dirname(resolvedBaseline));
} catch {
  baselineParent = path.dirname(resolvedBaseline);
}
const baselinePath = path.join(baselineParent, path.basename(resolvedBaseline));
const baselineRelative = path.relative(repo, baselinePath);
if (baselineRelative === "" || (!baselineRelative.startsWith("..") && !path.isAbsolute(baselineRelative))) {
  fail("baseline must be stored outside the Git root");
}

function git(args) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", shell: false, timeout: 20_000, env: cleanGitEnv() });
  if (result.error) fail(`git unavailable: ${result.error.message}`);
  if (result.status !== 0) fail((result.stderr || "git command failed").trim());
  return result.stdout;
}

const root = canonicalPath(git(["rev-parse", "--show-toplevel"]).trim());
if (root !== repo) fail(`path is not the Git root; use ${root}`);

function trackedFiles() {
  return git(["ls-files", "-co", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean);
}

function hashFile(absolutePath) {
  let stat;
  try {
    stat = fs.lstatSync(absolutePath);
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(absolutePath);
    const sha256 = crypto.createHash("sha256").update(target).digest("hex");
    return { kind: "symlink", sha256, size: target.length, mode: stat.mode & 0o777 };
  }
  if (stat.isDirectory()) {
    return { kind: "dir", mode: stat.mode & 0o777 };
  }
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(absolutePath, "r");
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { kind: "file", sha256: hash.digest("hex"), size: stat.size, mode: stat.mode & 0o777 };
}

// `git status` ignores .git/config, hook bodies and the exclude file, so a guard limited to tracked
// files cannot see a hook swapped mid-probe. Ignored project paths stay explicitly out of scope.
function internalFiles() {
  const worktreeDir = canonicalPath(git(["rev-parse", "--absolute-git-dir"]).trim());
  const commonDir = canonicalPath(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
  const files = {};
  const add = (dir, prefix, relativePath) => {
    try {
      files[`${prefix}/${relativePath}`] = hashFile(path.join(dir, relativePath));
    } catch (error) {
      files[`${prefix}/${relativePath}`] = { kind: "unreadable", error: error.code || error.message };
    }
  };
  const collect = (dir, prefix) => {
    add(dir, prefix, "config");
    add(dir, prefix, "info/exclude");
    const hooksDir = path.join(dir, "hooks");
    if (fs.existsSync(hooksDir)) {
      // Keys are diagnostic identifiers, not filesystem paths: keep them POSIX-style on every OS.
      for (const name of fs.readdirSync(hooksDir).sort()) add(dir, prefix, `hooks/${name}`);
    }
  };
  collect(worktreeDir, ".git");
  // Linked worktrees keep hooks/config in the common dir: a guard limited to the worktree git dir
  // cannot see a hook swapped mid-probe.
  if (commonDir !== worktreeDir) collect(commonDir, ".git-common");
  return files;
}

function capture() {
  const files = {};
  for (const relativePath of trackedFiles()) files[relativePath] = hashFile(path.join(root, relativePath));
  return {
    version: 2,
    repo: root,
    head: git(["rev-parse", "HEAD"]).trim(),
    status: git(["status", "--porcelain=v1", "-z"]),
    files,
    internal: internalFiles(),
    scope: {
      tracked: "ls-files -co --exclude-standard plus porcelain status",
      internal: [".git/config", ".git/info/exclude", ".git/hooks/*"],
      excluded: "ignored (gitignore/info-exclude) project paths are not scanned; this is not a host sandbox",
    },
  };
}

function readBaseline() {
  try {
    return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  } catch (error) {
    fail(`cannot read baseline: ${error.message}`);
  }
}

if (command === "snapshot") {
  fs.writeFileSync(baselinePath, `${JSON.stringify(capture(), null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ ok: true, command, repo: root, baseline: baselinePath }));
  process.exit(0);
}

const baseline = readBaseline();
if (baseline.version !== 2 || baseline.repo !== root || !baseline.files || !baseline.internal) {
  fail("baseline does not match this Git root or is unsupported");
}

const current = capture();
const changed = new Set();
const paths = new Set([...Object.keys(baseline.files), ...Object.keys(current.files)]);
for (const relativePath of paths) {
  if (JSON.stringify(baseline.files[relativePath]) !== JSON.stringify(current.files[relativePath])) {
    changed.add(relativePath);
  }
}
for (const relativePath of new Set([...Object.keys(baseline.internal), ...Object.keys(current.internal)])) {
  if (JSON.stringify(baseline.internal[relativePath]) !== JSON.stringify(current.internal[relativePath])) {
    changed.add(relativePath);
  }
}
if (baseline.status !== current.status) changed.add("<git-status>");
if (baseline.head !== current.head) changed.add("<git-head>");

if (changed.size) {
  console.error(JSON.stringify({ ok: false, command, repo: root, changed: [...changed].sort() }, null, 2));
  process.exit(2);
}

console.log(JSON.stringify({ ok: true, command, repo: root, changed: [] }));
