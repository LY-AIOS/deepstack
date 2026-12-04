import fs from "node:fs";
import { runModelPolicyCli } from "../lib/model-policy.mjs";

// P3: thin CLI wrapper. Parsing, evaluation and output selection live in
// lib/model-policy.mjs (runModelPolicyCli), which the plugin contract checker also runs
// IN-PROCESS; tests/model-policy.test.mjs asserts CLI == lib on representative cases.
const result = runModelPolicyCli(process.argv.slice(2), {
  readStdin: () => (process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8").trim()),
});
if (result.stderr) process.stderr.write(result.stderr);
if (result.stdout) process.stdout.write(result.stdout);
// Assignment (not process.exit) lets stdout flush fully — no pipe-truncation window.
process.exitCode = result.exitCode;
