import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const benchScript = path.join(root, "scripts", "offline-bench.mjs");

function runBench(args = []) {
  return spawnSync(process.execPath, [benchScript, ...args], {
    cwd: root,
    encoding: "utf8",
    shell: false,
    env: {
      ...process.env,
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

test("offline-bench default JSON reports offline metrics and positive project-doctor reduction", () => {
  const result = runBench();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "offline-bench");
  assert.equal(payload.offlineOnly, true);
  assert.equal(payload.ok, true);
  assert.equal(payload.contextBudget.deepstackRouter.ok, true);
  assert.equal(payload.contextBudget.goalSkill.ok, true);
  assert.ok(payload.compactReduction.projectDoctor.savedBytes > 0);
  assert.ok(payload.evalCoverage.routerCases >= 10);
  assert.ok(payload.evalCoverage.budgetSandwichCases >= 4);
});

test("offline-bench --compact outputs single-line JSON smaller than default output", () => {
  const normal = runBench();
  const compact = runBench(["--compact"]);
  assert.equal(normal.status, 0);
  assert.equal(compact.status, 0);
  const trimmed = compact.stdout.trimEnd();
  assert.equal(trimmed.includes("\n"), false);
  const parsed = JSON.parse(trimmed);
  assert.equal(parsed.offlineOnly, true);
  assert.equal(parsed.ok, true);
  assert.ok(Buffer.byteLength(compact.stdout, "utf8") < Buffer.byteLength(normal.stdout, "utf8"));
});

test("offline-bench --markdown prints Markdown tables and offline disclaimer", () => {
  const result = runBench(["--markdown"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /# DeepStack Offline Deterministic Benchmark/);
  assert.match(result.stdout, /Deterministic offline metrics only; does not measure live LLM routing or task pass rates\./);
  assert.match(result.stdout, /\| File \| Bytes \| Limit \| Status \|/);
  assert.match(result.stdout, /\| Command \| Default \(B\) \| Compact \(B\) \| Saved \(B\) \| Reduction \|/);
});
