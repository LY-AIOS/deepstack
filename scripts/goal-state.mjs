#!/usr/bin/env node
/** Fallback goal checkpoint: atomic saves, revision-checked updates, explicit reopening. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactGoalState } from "../lib/compact-output.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GOAL_SCHEMA = 2;
// `complete` is the executor's claim (EXECUTED). VERIFIED and REVIEWED are recorded by
// review-evidence for a specific commit; ACCEPTED is a human decision in the project authority
// and is never stored here.
const STATUSES = new Set(["active", "blocked", "complete"]);
const COMPLETE_MEANING = "EXECUTED only: the executor claims the work is done. Not VERIFIED (see review-evidence), not REVIEWED, not ACCEPTED (a human decision recorded in the project authority).";
const REQUIRED = ["schema", "revision", "status", "goal", "scope", "non_goals", "constraints", "acceptance", "current_phase", "evidence", "blockers", "amendments", "next_step", "updated_at"];
const TEXT_KEYS = ["goal", "scope", "current_phase", "next_step", "updated_at"];
const LIST_KEYS = ["non_goals", "constraints", "acceptance", "evidence", "blockers", "amendments"];
const SCALAR_FLAGS = { status: "status", phase: "current_phase", "next-step": "next_step", goal: "goal", scope: "scope" };
const LIST_FLAGS = { evidence: "evidence", blocker: "blockers", acceptance: "acceptance", constraint: "constraints", "non-goal": "non_goals" };
const AMENDING_FLAGS = ["goal", "scope", "acceptance", "constraint", "non-goal"];
const UPDATE_FLAGS = new Set([...Object.keys(SCALAR_FLAGS), ...Object.keys(LIST_FLAGS), "resolve-blocker", "expect-revision", "reopen", "amend"]);

const rawArgs = process.argv.slice(2);
const compact = rawArgs.includes("--compact");
const [command, target, ...args] = rawArgs.filter((arg) => arg !== "--compact");

function emit(payload) {
  console.log(compact ? JSON.stringify(compactGoalState(payload)) : JSON.stringify(payload, null, 2));
}

function usage() {
  console.error("Usage: node scripts/goal-state.mjs <adapter|init|validate|update|summary> ... [--compact]");
  process.exitCode = 2;
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
}

// Flags take exactly one value unless listed as switches; unknown, repeated, or valueless flags are
// errors rather than silent no-ops.
function parseFlags(list, allowed, switches = new Set()) {
  const values = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const name = list[index].replace(/^--/, "");
    if (!list[index].startsWith("--") || !allowed.has(name)) throw new Error(`unknown flag: ${list[index]}`);
    if (switches.has(name)) {
      if (values.has(name)) throw new Error(`${list[index]} given more than once`);
      values.set(name, [true]);
      continue;
    }
    const value = list[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${list[index]} requires a value`);
    if (values.has(name) && !(name in LIST_FLAGS) && name !== "resolve-blocker") throw new Error(`${list[index]} given more than once`);
    values.set(name, [...(values.get(name) || []), value]);
    index += 1;
  }
  return {
    has: (name) => values.has(name),
    multi: (name) => values.get(name) || [],
    single: (name, fallback = undefined) => (values.has(name) ? values.get(name)[0] : fallback),
  };
}

function checkpointPath(input) {
  const resolved = path.resolve(input);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return path.join(resolved, ".deepstack", "goal.md");
  return resolved;
}

function readCheckpointText(file) {
  try { return fs.readFileSync(file, "utf8"); }
  catch (error) { throw new Error(error.code === "ENOENT" ? `checkpoint missing: ${file}; run init first` : `checkpoint unreadable: ${file}`); }
}

function decode(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") throw new Error("missing frontmatter");
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new Error("unterminated frontmatter");
  const data = {};
  for (const line of lines.slice(1, end)) {
    const match = line.match(/^([a-z][a-z0-9_]*):\s*(.*)$/);
    if (!match) throw new Error(`invalid frontmatter line: ${line}`);
    if (!REQUIRED.includes(match[1])) throw new Error(`unknown frontmatter field: ${match[1]}`);
    if (match[1] in data) throw new Error(`duplicate frontmatter field: ${match[1]}`);
    try { data[match[1]] = JSON.parse(match[2]); }
    catch { throw new Error(`frontmatter value must be JSON: ${match[1]}`); }
  }
  return data;
}

const CLAIM_RE = /^\.goal-(\d+)\.commit$/;

function claimPathFor(file, revision) {
  return path.join(path.dirname(file), `.goal-${revision}.commit`);
}

function parseClaim(file, name) {
  const match = CLAIM_RE.exec(name);
  if (!match) return { claim: null, corrupt: null };
  const claimFile = path.join(path.dirname(file), name);
  try {
    const text = fs.readFileSync(claimFile, "utf8");
    const data = decode(text);
    if (data.revision !== Number(match[1]) || validateData(data).length) return { claim: null, corrupt: name };
    return { claim: { revision: data.revision, text, data, path: claimFile }, corrupt: null };
  } catch {
    return { claim: null, corrupt: name };
  }
}

function readClaims(file) {
  let names = [];
  try { names = fs.readdirSync(path.dirname(file)); } catch { return { claims: [], corrupt: [] }; }
  const claims = [];
  const corrupt = [];
  for (const name of names) {
    const parsed = parseClaim(file, name);
    if (parsed.corrupt) corrupt.push(parsed.corrupt);
    else if (parsed.claim) claims.push(parsed.claim);
  }
  claims.sort((a, b) => a.revision - b.revision);
  return { claims, corrupt };
}

function assertNoCorruptClaims(corrupt) {
  if (corrupt.length) {
    throw new Error(`corrupt-checkpoint-claim: ${corrupt.join(", ")}; stop writers and inspect claims before recovery`);
  }
}

function decodeIfPossible(file) {
  try {
    const data = decode(readCheckpointText(file));
    return validateData(data).length === 0 ? data : null;
  } catch {
    return null;
  }
}

function writeGoalFile(file, text) {
  const temporary = path.join(path.dirname(file), `.goal.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean */ }
    throw error;
  }
}

/**
 * Lock-free monotonic projection: write the highest committed claim to goal.md, then re-verify
 * after renameSync so a delayed lower-revision rename never leaves goal.md regressed and a SIGKILL
 * at any boundary never leaves a stuck lock directory.
 */
function syncGoalProjection(file) {
  let wrote = false;
  for (let pass = 0; pass < 5; pass += 1) {
    const { claims, corrupt } = readClaims(file);
    assertNoCorruptClaims(corrupt);
    const highest = claims.length ? claims[claims.length - 1] : null;
    if (!highest) return { highest: null, wrote };
    const current = decodeIfPossible(file);
    if (current && current.revision >= highest.revision) {
      return { highest, wrote };
    }
    writeGoalFile(file, highest.text);
    wrote = true;
    const after = readClaims(file);
    assertNoCorruptClaims(after.corrupt);
    const latest = after.claims.length ? after.claims[after.claims.length - 1] : null;
    const goalNow = decodeIfPossible(file);
    if (latest && goalNow && goalNow.revision >= latest.revision) {
      return { highest: latest, wrote };
    }
  }
  const { claims, corrupt } = readClaims(file);
  assertNoCorruptClaims(corrupt);
  return { highest: claims.length ? claims[claims.length - 1] : null, wrote };
}

/**
 * The checkpoint head is the highest of goal.md and the immutable per-revision claim files.
 * A claim that outlives goal.md (crash between claim and rename, or a deleted goal.md) is repaired
 * monotonically under .goal.lock, so concurrent readers or delayed writers never regress goal.md.
 */
function readCheckpoint(file) {
  const { claims, corrupt } = readClaims(file);
  assertNoCorruptClaims(corrupt);
  const highest = claims.length ? claims[claims.length - 1] : null;
  let data = null;
  let problem = null;
  if (fs.existsSync(file)) {
    try {
      data = decode(readCheckpointText(file));
      const errors = validateData(data);
      if (errors.length) { problem = errors.join("; "); data = null; }
    } catch (error) {
      problem = error.message;
      data = null;
    }
  }
  if (!data) {
    if (!highest) {
      if (!fs.existsSync(file)) throw new Error(`checkpoint missing: ${file}; run init first`);
      throw new Error(`${file}: ${problem || "unreadable checkpoint"}`);
    }
    const synced = syncGoalProjection(file);
    data = synced.highest ? synced.highest.data : highest.data;
    return { data, revision: data.revision, repaired: true };
  } else if (highest && highest.revision > data.revision) {
    const synced = syncGoalProjection(file);
    data = synced.highest ? synced.highest.data : highest.data;
    return { data, revision: data.revision, repaired: true };
  }
  return { data, revision: data.revision, repaired: false };
}

function headRevision(file) {
  const { claims, corrupt } = readClaims(file);
  assertNoCorruptClaims(corrupt);
  const claimRevision = claims.length ? claims[claims.length - 1].revision : 0;
  const goal = decodeIfPossible(file);
  const goalRevision = goal && Number.isSafeInteger(goal.revision) ? goal.revision : 0;
  return Math.max(claimRevision, goalRevision);
}

function conflictMessage(expected, found) {
  return new Error(`revision-conflict: expected ${expected} but the checkpoint head is revision ${found}; run summary and decide whether the change still applies`);
}

function validateData(data) {
  const errors = [];
  if (data.schema === 1) errors.push("schema 1 checkpoints (v0.3.6) are not readable; re-init with --force and carry the state over");
  for (const key of REQUIRED) if (!(key in data)) errors.push(`missing ${key}`);
  if (data.schema !== GOAL_SCHEMA) errors.push(`schema must be ${GOAL_SCHEMA}`);
  if (!Number.isSafeInteger(data.revision) || data.revision < 1) errors.push("revision must be a positive integer");
  if (!STATUSES.has(data.status)) errors.push("status must be active, blocked, or complete");
  for (const key of TEXT_KEYS) {
    if (typeof data[key] !== "string" || !data[key].trim()) errors.push(`${key} must be a non-empty string`);
  }
  for (const key of LIST_KEYS) {
    if (!Array.isArray(data[key]) || data[key].some((item) => typeof item !== "string")) errors.push(`${key} must be an array of strings`);
  }
  if (Array.isArray(data.acceptance) && data.acceptance.length === 0) errors.push("acceptance must have at least one criterion");
  if (Array.isArray(data.blockers)) {
    if (data.status === "blocked" && data.blockers.length === 0) errors.push("blocked status requires at least one blocker");
    if (data.status !== "blocked" && data.blockers.length > 0) errors.push(`${data.status} status must have no open blockers`);
  }
  if (data.status === "complete" && Array.isArray(data.evidence) && data.evidence.length === 0) errors.push("complete requires at least one evidence item");
  return errors;
}

function render(data) {
  const fields = REQUIRED.map((key) => `${key}: ${JSON.stringify(data[key])}`).join("\n");
  return `---\n${fields}\n---\n# DeepStack Goal Checkpoint\n\nFallback checkpoint only. Native host Goal/session state stays authoritative when available, and the project authority (CURRENT, issues, merged PRs) wins over this file on any conflict. \`status: complete\` is the executor's claim (EXECUTED), not verification, review, or acceptance.\n`;
}

/**
 * Atomic commit: the revision is claimed by creating `<dir>/.goal-<N>.commit` via `link()` from the
 * fully written temporary file. Two processes can never claim the same revision (the loser gets
 * EEXIST), so a stale writer cannot overwrite a newer revision. goal.md is a derived view that is
 * repaired from the claim on the next read if a crash loses the rename.
 */
function commitCheckpoint(file, data, expectedRevision) {
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join("; "));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const found = headRevision(file);
  if (found !== expectedRevision) throw conflictMessage(expectedRevision, found);
  const revision = data.revision;
  const claim = claimPathFor(file, revision);
  const temporary = path.join(path.dirname(file), `.goal.${process.pid}.${crypto.randomUUID()}.tmp`);
  const text = render(data);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      // Publish only the fully written, synced inode. The editable goal.md projection gets
      // a separate inode below, so in-place edits cannot mutate the claim.
      fs.linkSync(temporary, claim);
    } catch (error) {
      if (error.code === "EEXIST") {
        // Never reclaim an invalid claim automatically: a legacy writer may still be publishing it.
        const existingClaim = parseClaim(file, path.basename(claim));
        if (!existingClaim.claim) throw new Error("checkpoint claim invalid; stop writers and inspect the claim before recovery");
        throw conflictMessage(expectedRevision, headRevision(file));
      } else {
        throw error;
      }
    }
    fs.unlinkSync(temporary);
    syncGoalProjection(file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* already unlinked */ }
    throw error;
  }
  // Retain revision fences: removing an older claim while a delayed writer is still trying
  // to publish that revision would permit a second successful claim. Compact only offline.
  // Best effort: drop temporary files left by a crash inside an interrupted commit (older than an hour).
  try {
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (!/^\.goal\.\d+\.[0-9a-f-]+\.tmp$/.test(name)) continue;
      const stale = path.join(path.dirname(file), name);
      // A live commit's temporary file is milliseconds old; five minutes can only be a crash leftover.
      try { if (Date.now() - fs.statSync(stale).mtimeMs > 300_000) fs.unlinkSync(stale); } catch { /* keep it */ }
    }
  } catch { /* directory unavailable */ }
}

function now() {
  return new Date().toISOString();
}

function adapter(host) {
  const capabilities = readJson("evals/hosts.json");
  const adapters = readJson("evals/goal-adapters.json");
  const capability = capabilities.hosts.find((item) => item.id === host);
  const goalAdapter = adapters.adapters.find((item) => item.host === host);
  if (!capability || !goalAdapter) throw new Error(`unknown host: ${host}`);
  const confirmed = new Set(capability.confirmed || []);
  const nativeGoal = confirmed.has("native-goal");
  const recovery = goalAdapter.recovery === "verified" || confirmed.has("session-recovery");
  emit({
    schema: 1,
    host,
    nativeGoal,
    sessionRecovery: recovery,
    adapter: goalAdapter,
    confirmed: capability.confirmed,
    unknown: capability.unknown,
    recommendation: nativeGoal ? goalAdapter.entry : "fallback checkpoint only when explicitly requested",
    status: nativeGoal ? "READY" : "ROUTER_UNVERIFIED",
  });
}

function init(repo, initArgs) {
  const file = checkpointPath(repo);
  const flags = parseFlags(initArgs, new Set([...Object.keys(SCALAR_FLAGS), ...Object.keys(LIST_FLAGS), "force"]), new Set(["force"]));
  let previous = null;
  let previousHead = 0;
  const existingClaims = readClaims(file);
  assertNoCorruptClaims(existingClaims.corrupt);
  if (fs.existsSync(file) || existingClaims.claims.length) {
    try {
      previous = readCheckpoint(file).data;
      previousHead = previous.revision;
    } catch (error) {
      if (/^corrupt-checkpoint-claim:/.test(error.message)) throw error;
      previous = null;
      const { claims, corrupt } = readClaims(file);
      assertNoCorruptClaims(corrupt);
      previousHead = claims.length ? claims[claims.length - 1].revision : 0;
    }
    if (!flags.has("force")) throw new Error(`checkpoint exists: ${file}; use --force only for an explicit reset`);
    // --force resets a goal; it never overwrites an arbitrary file that merely sits at the checkpoint path.
    const recognizable = previous && Number.isInteger(previous.schema) && typeof previous.goal === "string";
    const canonical = path.basename(path.dirname(file)) === ".deepstack" && path.basename(file) === "goal.md";
    if (!recognizable && !canonical) throw new Error(`refusing to overwrite ${file}: not a goal checkpoint`);
  }
  const data = {
    schema: GOAL_SCHEMA,
    revision: previousHead + 1,
    status: flags.single("status", "active"),
    goal: flags.single("goal"),
    scope: flags.single("scope", "current repository"),
    non_goals: flags.multi("non-goal"),
    constraints: flags.multi("constraint"),
    acceptance: flags.multi("acceptance"),
    current_phase: flags.single("phase", "1"),
    evidence: flags.multi("evidence"),
    blockers: flags.multi("blocker"),
    amendments: [],
    next_step: flags.single("next-step", "define the next verifiable phase"),
    updated_at: now(),
  };
  if (!data.goal || !data.acceptance.length) throw new Error("init requires --goal and at least one --acceptance");
  if (data.status === "complete") throw new Error("init cannot start complete; completion is claimed through update");
  commitCheckpoint(file, data, previousHead);
  emit({ ok: true, command: "init", file, revision: data.revision, status: data.status, phase: data.current_phase, data });
}

function validate(fileInput) {
  const file = checkpointPath(fileInput);
  const { data } = readCheckpoint(file);
  const errors = validateData(data);
  if (errors.length) throw new Error(`${file}: ${errors.join("; ")}`);
  emit({ ok: true, command: "validate", file, revision: data.revision, status: data.status, phase: data.current_phase });
}

function update(fileInput, updateArgs) {
  const file = checkpointPath(fileInput);
  const flags = parseFlags(updateArgs, UPDATE_FLAGS);
  // Attribute the error to the flag that caused it: an invalid --status value used to surface as
  // the generic checkpoint-level "status must be active, blocked, or complete" message, which read
  // like a --phase misuse (OPS-05-R1 finding DS-5).
  const statusValue = flags.single("status");
  if (statusValue !== undefined && !STATUSES.has(statusValue)) {
    throw new Error(`invalid --status value: ${statusValue} (expected active, blocked, or complete)`);
  }
  const expected = flags.single("expect-revision");
  if (expected === undefined || !/^\d+$/.test(expected)) throw new Error("update requires --expect-revision <revision shown by summary>");
  const { data: before } = readCheckpoint(file);
  if (before.revision !== Number(expected)) throw conflictMessage(Number(expected), before.revision);
  const data = structuredClone(before);
  for (const [name, key] of Object.entries(SCALAR_FLAGS)) {
    const value = flags.single(name);
    if (value !== undefined) data[key] = value;
  }
  for (const [name, key] of Object.entries(LIST_FLAGS)) {
    // Appending is idempotent: replaying an update whose result was lost does not duplicate entries.
    for (const item of flags.multi(name)) if (!data[key].includes(item)) data[key].push(item);
  }
  for (const blocker of flags.multi("resolve-blocker")) {
    const index = data.blockers.indexOf(blocker);
    if (index < 0) throw new Error(`--resolve-blocker: not an open blocker: ${blocker}`);
    data.blockers.splice(index, 1);
  }
  const changing = [...Object.keys(SCALAR_FLAGS), ...Object.keys(LIST_FLAGS), "resolve-blocker"].some((name) => flags.has(name));
  const reopen = flags.single("reopen");
  if (before.status === "complete" && changing) {
    if (data.status === "complete") throw new Error("a complete checkpoint only accepts reopening: pass --status active or blocked together with --reopen <reason>");
    if (!reopen) throw new Error("leaving-complete-requires-reopen-reason");
  }
  if (AMENDING_FLAGS.some((name) => flags.has(name))) {
    const reason = flags.single("amend");
    if (!reason) throw new Error("changing goal, scope, or acceptance requires --amend <reason>");
    data.amendments.push(`${now()} ${reason}`);
  }
  if (data.status === "blocked" && data.blockers.length === 0) {
    throw new Error(before.status === "blocked" && flags.has("resolve-blocker")
      ? "resolving the last blocker requires --status active or complete in the same update"
      : "blocked status requires at least one blocker");
  }
  if (data.status !== "blocked" && data.blockers.length > 0) {
    throw new Error(`${data.status} status must have no open blockers: add blockers together with --status blocked`);
  }
  if (data.status === "complete" && data.evidence.length === 0) throw new Error("complete requires at least one evidence item");
  data.updated_at = now();
  data.revision = before.revision + 1;
  commitCheckpoint(file, data, before.revision);
  emit({ ok: true, command: "update", file, revision: data.revision, status: data.status, phase: data.current_phase,
    ...(data.status === "complete" ? { meaning: COMPLETE_MEANING } : {}) });
}

function summary(fileInput) {
  const file = checkpointPath(fileInput);
  const { data } = readCheckpoint(file);
  const errors = validateData(data);
  emit({ ok: errors.length === 0, command: "summary", file, revision: data.revision, status: data.status, phase: data.current_phase,
    goal: data.goal, next_step: data.next_step, evidence_count: data.evidence?.length ?? 0, blockers: data.blockers ?? [],
    amendments: data.amendments ?? [], ...(data.status === "complete" && !errors.length ? { meaning: COMPLETE_MEANING } : {}), errors });
  if (errors.length) process.exitCode = 1;
}

try {
  if (!command) usage();
  else if (command === "adapter" && target) adapter(target);
  else if (command === "init" && target) init(target, args);
  else if (command === "validate" && target) { parseFlags(args, new Set()); validate(target); }
  else if (command === "update" && target) update(target, args);
  else if (command === "summary" && target) { parseFlags(args, new Set()); summary(target); }
  else usage();
} catch (error) {
  if (compact) emit({ ok: false, command, error: error.message });
  else console.error(`ERROR ${error.message}`);
  process.exitCode = 1;
}
