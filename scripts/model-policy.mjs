import fs from "node:fs";
import { evaluateModelPolicy } from "../lib/model-policy.mjs";

const rawArgs = process.argv.slice(2);
let independentReview = "unknown";
let preset = "default";
let stage = null;
let gateFailed = false;
let missingEvidence = false;
let reworkCount = 0;
const textParts = [];

for (let index = 0; index < rawArgs.length; index += 1) {
  const arg = rawArgs[index];
  if (arg === "--single-model") {
    independentReview = "absent";
    continue;
  }
  if (arg === "--independent-review") {
    const value = rawArgs[index + 1];
    if (!["unknown", "absent", "present"].includes(value)) {
      console.error("model-policy: --independent-review 只能是 unknown、absent 或 present");
      process.exit(2);
    }
    independentReview = value;
    index += 1;
    continue;
  }
  if (arg === "--preset") {
    const value = rawArgs[index + 1];
    if (!["default", "budget-sandwich"].includes(value)) {
      console.error("model-policy: --preset 只能是 default 或 budget-sandwich");
      process.exit(2);
    }
    preset = value;
    index += 1;
    continue;
  }
  if (arg === "--stage") {
    const value = rawArgs[index + 1];
    if (!["plan", "implement", "verify"].includes(value)) {
      console.error("model-policy: --stage 只能是 plan、implement 或 verify");
      process.exit(2);
    }
    stage = value;
    index += 1;
    continue;
  }
  if (arg === "--gate-failed") {
    gateFailed = true;
    continue;
  }
  if (arg === "--missing-evidence") {
    missingEvidence = true;
    continue;
  }
  if (arg === "--rework-count") {
    const rawCount = rawArgs[index + 1];
    const parsed = Number(rawCount);
    if (!/^\d+$/.test(String(rawCount ?? "")) || !Number.isSafeInteger(parsed) || parsed < 0) {
      console.error("model-policy: --rework-count 必须是非负整数");
      process.exit(2);
    }
    reworkCount = parsed;
    index += 1;
    continue;
  }
  // An unknown option is a typo, never a silent no-op.
  if (arg.startsWith("--")) {
    console.error(`model-policy: unknown option ${arg}`);
    process.exit(2);
  }
  textParts.push(arg);
}

const input = textParts.join(" ").trim() || (process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8").trim());
if (!input) {
  console.error("model-policy: task text is required");
  process.exit(2);
}

const payload = evaluateModelPolicy(input, {
  independentReview,
  preset,
  stage,
  gateFailed,
  missingEvidence,
  reworkCount,
});

process.stdout.write(`${JSON.stringify(payload)}\n`);
