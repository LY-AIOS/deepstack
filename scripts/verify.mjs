#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFrom } from '../lib/runtime.mjs';
import { spawnGit } from "../lib/git-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

// Source-development gate only: the npm artifact ships without tests/, fixtures/ or CI workflows.
// Fail with an explicit limitation instead of an ENOENT stack if run from an installed package.
if (!fs.existsSync(path.join(root, "tests"))
  || !fs.existsSync(path.join(root, "fixtures"))
  || !fs.existsSync(path.join(root, ".github", "workflows", "validate.yml"))) {
  console.log(JSON.stringify({
    schema: 1,
    command: "verify",
    ok: false,
    status: "SOURCE_REPOSITORY_ONLY",
    reason: "verify.mjs requires tests/, fixtures/ and .github/workflows/validate.yml, which are not distributed in the npm artifact; use scripts/release-artifact.mjs for the artifact gate.",
  }, null, 2));
  process.exit(2);
}

function runNode(script, args = [], options = {}) {
  return spawnSync(process.execPath, [path.join(root, script), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    shell: false,
    ...options,
  });
}

function record(name, ok, detail = "") {
  results.push({ name, ok, detail: detail.trim() });
  if (!ok) process.exitCode = 1;
}

const readJson = (rel) => readJsonFrom(root, rel);

function runCheckPlugin() {
  const child = runNode("scripts/check-plugin.mjs");
  record("check-plugin", child.status === 0, child.stderr || child.stdout);
}

function runQualityGateSuite() {
  const suite = readJson("evals/verification-suite.json");
  for (const item of suite.suites.qualityGate) {
    const fixture = path.join(root, item.fixture);
    const manifest = path.join(root, item.manifest);
    const args = ["run", fixture, "--manifest", manifest, "--mode", item.mode, "--category", item.category];
    if (item.allowCommand) args.push("--allow-command", item.allowCommand);
    if (item.timeoutMs) args.push("--timeout-ms", String(item.timeoutMs));
    const child = runNode("scripts/quality-gate.mjs", args);
    let payload;
    try {
      payload = JSON.parse(child.stdout);
    } catch (error) {
      record(`quality-gate:${item.id}`, false, `invalid json: ${error.message}`);
      continue;
    }
    // FAIL/TIMEOUT/REJECTED must also be non-zero exit codes; NOT_CONFIGURED/SKIPPED are explicitly
    // reported "nothing ran" states whose status is the evidence (documented as such).
    const mustExitNonZero = ["FAIL", "TIMEOUT", "REJECTED"].includes(item.expectStatus);
    const exitOk = item.expectStatus === "PASS" || mustExitNonZero ? (mustExitNonZero ? child.status !== 0 : child.status === 0) : true;
    record(`quality-gate:${item.id}`, payload.status === item.expectStatus && exitOk,
      `got ${payload.status}/exit ${child.status}, want ${item.expectStatus}${mustExitNonZero ? "/exit!=0" : ""}`);
    if (payload.status === "PASS" && item.id === "qg-pass") {
      const marker = path.join(fixture, ".qg-marker");
      if (fs.existsSync(marker)) record(`quality-gate:${item.id}:no-side-effect`, false, "pass case must not run write scripts");
    }
  }
}

function runReadonlyGuardSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deepstack-rg-"));
  const baselineDir = fs.mkdtempSync(path.join(os.tmpdir(), "deepstack-rg-out-"));
  const baseline = path.join(baselineDir, "baseline.json");
  try {
    fs.writeFileSync(path.join(dir, "README.md"), "seed\n");
    const gitProbe = (args) => spawnGit(args, { cwd: dir });
    gitProbe(["init"]);
    gitProbe(["add", "README.md"]);
    gitProbe(["-c", "user.email=verify@local", "-c", "user.name=verify", "commit", "-m", "init"]);
    const snap = runNode("scripts/readonly-guard.mjs", ["snapshot", dir, baseline]);
    record("readonly-guard:snapshot", snap.status === 0, snap.stderr || snap.stdout);
    const clean = runNode("scripts/readonly-guard.mjs", ["verify", dir, baseline]);
    record("readonly-guard:clean", clean.status === 0, clean.stderr || clean.stdout);
    fs.appendFileSync(path.join(dir, "README.md"), "mutated\n");
    const dirty = runNode("scripts/readonly-guard.mjs", ["verify", dir, baseline]);
    record("readonly-guard:dirty", dirty.status === 2, `exit ${dirty.status}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(baselineDir, { recursive: true, force: true });
  }
}

function runGoalStateSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deepstack-goal-"));
  try {
    const init = runNode("scripts/goal-state.mjs", [
      "init",
      dir,
      "--force",
      "--goal",
      "offline verification milestone",
      "--acceptance",
      "verify suite passes",
      "--phase",
      "1",
    ]);
    record("goal-state:init", init.status === 0, init.stderr || init.stdout);
    const validate = runNode("scripts/goal-state.mjs", ["validate", dir]);
    record("goal-state:validate", validate.status === 0, validate.stderr || validate.stdout);
    // Negative cases assert the specific reason: a non-zero exit alone would also pass on any unrelated error.
    const goal = (...args) => runNode("scripts/goal-state.mjs", args);
    const rejected = (name, args, reason) => {
      const result = goal(...args);
      record(`goal-state:${name}`, result.status !== 0 && reason.test(result.stderr), result.stderr);
    };
    rejected("invalid-status-attributed", ["update", dir, "--expect-revision", "1", "--status", "running"], /invalid --status value: running/);
    rejected("blocked-rejected", ["update", dir, "--expect-revision", "1", "--status", "blocked"], /blocked status requires at least one blocker/);
    rejected("complete-without-evidence-rejected", ["update", dir, "--expect-revision", "1", "--status", "complete"], /complete requires at least one evidence item/);
    rejected("revision-required", ["update", dir, "--phase", "2"], /requires --expect-revision/);
    const advanced = goal("update", dir, "--expect-revision", "1", "--phase", "2");
    record("goal-state:update", advanced.status === 0, advanced.stderr || advanced.stdout);
    rejected("stale-revision-rejected", ["update", dir, "--expect-revision", "1", "--phase", "3"], /revision-conflict: expected 1 .* revision 2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runHostsNegativeChecks() {
  const hosts = readJson("evals/hosts.json");
  let violations = 0;
  const fail = (name, detail) => { violations += 1; record(name, false, detail); };
  for (const host of hosts.hosts) {
    for (const observation of host.manualObservations || []) {
      if (observation.ciAsserts) fail(`hosts:${host.id}:manual-ci`, "manual observation cannot set ciAsserts");
    }
    const confirmed = new Set(host.confirmed || []);
    const unknown = new Set(host.unknown || []);
    if (confirmed.has("parallel-agents") && !confirmed.has("isolated-workspace")) {
      fail(`hosts:${host.id}:arena-gate`, "parallel-agents confirmed without isolated-workspace");
    }
    // A capability cannot be confirmed and unknown at the same time: the parallel gate reads both
    // sets, and an inconsistent registry would otherwise fail open.
    for (const capability of confirmed) {
      if (unknown.has(capability)) {
        fail(`hosts:${host.id}:capability-conflict`, `${capability} is both confirmed and unknown`);
      }
    }
  }
  // skillGates must be declared (docs reference them), well-formed, and gate the parallel pair.
  const gates = hosts.skillGates || null;
  const knownCapabilities = new Set(hosts.capabilities || []);
  if (!gates || !gates.arena || !gates.swarm) {
    fail("hosts:skillGates", "skillGates must define arena and swarm gates");
  } else {
    for (const [skill, required] of Object.entries(gates)) {
      if (!Array.isArray(required) || required.length === 0) {
        fail(`hosts:skillGates:${skill}`, "gate must list required capabilities");
        continue;
      }
      for (const capability of required) {
        if (!knownCapabilities.has(capability)) fail(`hosts:skillGates:${skill}`, `unknown capability ${capability}`);
      }
    }
    for (const skill of ["arena", "swarm"]) {
      const required = gates[skill] || [];
      if (!required.includes("parallel-agents") || !required.includes("isolated-workspace")) {
        fail(`hosts:skillGates:${skill}`, "parallel skills must require the full isolation pair");
      }
    }
  }
  // DS-PAR-4: the parallel scenario capability set is the registry's own declaration of what
  // "parallel execution" requires. It must exist, stay inside the known capability vocabulary and
  // keep the isolation pair — a scenario set that lost a capability would silently widen the door.
  const scenario = hosts.parallelCapabilities || null;
  if (!Array.isArray(scenario) || scenario.length === 0) {
    fail("hosts:parallelCapabilities", "parallelCapabilities must declare the parallel scenario capability set");
  } else {
    for (const capability of scenario) {
      if (!knownCapabilities.has(capability)) fail("hosts:parallelCapabilities", `unknown capability ${capability}`);
    }
    if (!scenario.includes("parallel-agents") || !scenario.includes("isolated-workspace")) {
      fail("hosts:parallelCapabilities", "parallel scenario must require the full isolation pair");
    }
  }
  // A real assertion instead of a constant true: the registry must cover the declared hosts.
  record("hosts:negative-checks", violations === 0 && Array.isArray(hosts.hosts) && hosts.hosts.length >= 5,
    `${hosts.hosts?.length || 0} hosts scanned, ${violations} violations`);
}

const pluginPlan = runNode("scripts/quality-gate.mjs", ["plan", root]);
record("quality-gate:plan-self", pluginPlan.status === 0, "deepstack repo plan");

function runHostAcceptanceSuite() {
  const suite = runNode("scripts/host-acceptance.mjs", ["suite"]);
  let payload;
  try {
    payload = JSON.parse(suite.stdout);
  } catch (error) {
    record("host-acceptance:fixture-suite", false, `invalid json: ${error.message}`);
    return;
  }
  record("host-acceptance:fixture-suite", payload.ok === true, `${payload.passed}/${payload.ran} fixture adjudication`);
  if (payload.ok !== true) return;
  for (const item of payload.results || []) {
    record(`host-acceptance:${item.id}`, item.ok, `${item.status}${item.expect ? ` want ${item.expect}` : ""}`);
  }

  const live = runNode("scripts/host-acceptance.mjs", ["probe-live"]);
  let livePayload;
  try {
    livePayload = JSON.parse(live.stdout);
  } catch (error) {
    record("host-acceptance:live-probe", false, `invalid json: ${error.message}`);
    return;
  }
  const liveOk = livePayload.status === "BLOCKED_NOT_CONFIGURED" || livePayload.ok === true;
  record(
    "host-acceptance:live-probe",
    liveOk,
    livePayload.status === "BLOCKED_NOT_CONFIGURED"
      ? "live host not configured (expected in CI)"
      : `live ${livePayload.status}`,
  );
}

function testFiles() {
  return fs.readdirSync(path.join(root, "tests"))
    .filter((name) => name.endsWith(".test.mjs")).sort()
    .map((name) => `tests/${name}`);
}

function runNodeTestSuite() {
  const files = testFiles();
  // Concurrency suites exercise real processes; a cold/slow hosted macOS runner needs more than
  // 180s without hiding a genuine hang (the job timeout still bounds the whole job).
  const child = spawnSync(process.execPath, ["--test", ...files], {
    cwd: root, encoding: "utf8", timeout: 300_000, shell: false,
  });
  if (child.status === 0) {
    record("node-test-suite", true, `native Node.js tests PASS (${files.length} files)`);
    return;
  }
  // The TAP tail alone names only the last few subtests — a failure at #200 would be invisible.
  // Keep the tail AND every failing subtest line, so a hosted-runner flake is nameable.
  const output = (child.stderr || child.stdout) || "";
  const failing = output.split("\n").filter((line) => line.startsWith("not ok "));
  record("node-test-suite", false,
    `${output.slice(-4000)}\n--- failing subtests ---\n${failing.join("\n") || "(none retained)"}`);
}

function runCiContractCheck() {
  // Node 20 cannot expand `tests/*.test.mjs` on the Windows runner, so CI lists the files explicitly.
  // The Windows job may split them across steps; every test file must be listed exactly once.
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/validate.yml"), "utf8");
  const matches = [...workflow.matchAll(/tests\/[^\s*]+\.test\.mjs/g)].map((match) => match[0]);
  const counts = new Map();
  for (const file of matches) counts.set(file, (counts.get(file) || 0) + 1);
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([file]) => file);
  const listed = new Set(matches);
  const expected = testFiles();
  const missing = expected.filter((file) => !listed.has(file));
  const extra = [...listed].filter((file) => !expected.includes(file));
  record("ci:windows-test-list", missing.length === 0 && extra.length === 0 && duplicates.length === 0,
    `${listed.size} listed, ${expected.length} present${missing.length ? `; missing ${missing.join(",")}` : ""}${extra.length ? `; extra ${extra.join(",")}` : ""}${duplicates.length ? `; duplicate ${duplicates.join(",")}` : ""}`);
}

runNodeTestSuite();
runCiContractCheck();
runCheckPlugin();
runHostsNegativeChecks();
runHostAcceptanceSuite();
runQualityGateSuite();
runReadonlyGuardSuite();
runGoalStateSuite();

const passed = results.filter((item) => item.ok).length;
const summary = {
  schema: 1,
  command: "verify",
  ok: process.exitCode !== 1,
  ran: results.length,
  passed,
  failed: results.length - passed,
  limitations: [
    "Does not execute LLM routing on real hosts (fixture-sim only unless DEEPSTACK_HOST_ACCEPTANCE is set)",
    "Imported host evidence cannot elevate to live verified",
    "Does not install dependencies or call paid APIs",
    "readonly-guard detects repo deltas; it is not a host sandbox",
    "quality-gate schema 1 uses approved npm scripts; schema 2 executes trusted tracked argv manifests; neither is a sandbox",
  ],
  results,
};
console.log(JSON.stringify(summary, null, 2));