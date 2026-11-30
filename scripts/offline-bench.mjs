#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DISCLAIMER = "Deterministic offline metrics only; does not measure live LLM routing or task pass rates.";

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
}

function measureFileBudget(relativePath, limit) {
  const abs = path.join(root, relativePath);
  const bytes = fs.existsSync(abs) ? fs.statSync(abs).size : 0;
  return {
    file: relativePath,
    bytes,
    limit,
    ok: fs.existsSync(abs) && bytes <= limit,
  };
}

function runCli(scriptRel, args) {
  return spawnSync(process.execPath, [path.join(root, scriptRel), ...args], {
    timeout: 120_000,
    shell: false,
    cwd: root,
    encoding: "utf8",
    shell: false,
  });
}

function measureCompact(scriptRel, args = [], validStatuses = [0], requireJson = false) {
  const normal = runCli(scriptRel, args);
  const compact = runCli(scriptRel, [...args, "--compact"]);
  const defaultText = (normal.stdout || "").trimEnd();
  const compactText = (compact.stdout || "").trimEnd();
  const defaultBytes = Buffer.byteLength(defaultText, "utf8");
  const compactBytes = Buffer.byteLength(compactText, "utf8");
  const savedBytes = defaultBytes - compactBytes;
  const savedPercent = defaultBytes > 0 ? Number(((savedBytes / defaultBytes) * 100).toFixed(1)) : 0;
  let jsonOk = true;
  if (requireJson) {
    try {
      JSON.parse(defaultText);
      JSON.parse(compactText);
    } catch {
      jsonOk = false;
    }
  }
  return {
    defaultBytes,
    compactBytes,
    savedBytes,
    savedPercent,
    defaultOk: jsonOk && validStatuses.includes(normal.status) && defaultBytes > 0,
    compactOk: jsonOk && compact.status === normal.status && validStatuses.includes(compact.status) && compactBytes > 0,
  };
}

function collectBench() {
  const contextBudget = {
    deepstackRouter: measureFileBudget("skills/deepstack/SKILL.md", 5632),
    goalSkill: measureFileBudget("skills/goal/SKILL.md", 2200),
  };

  const compactReduction = {
    projectDoctor: measureCompact("scripts/project-doctor.mjs", ["."], [0, 1, 3], true),
    checkPlugin: measureCompact("scripts/check-plugin.mjs", [], [0], false),
  };

  const routerCasesData = readJson("evals/router-cases.json");
  const modelPolicyData = readJson("evals/model-policy.json");
  const hostsData = readJson("evals/hosts.json");
  const verificationSuiteData = readJson("evals/verification-suite.json");

  const executableCases = Array.isArray(modelPolicyData.executableCases) ? modelPolicyData.executableCases : [];
  const evalCoverage = {
    routerCases: Array.isArray(routerCasesData.cases) ? routerCasesData.cases.length : 0,
    modelPolicyStaticCases: Array.isArray(modelPolicyData.cases) ? modelPolicyData.cases.length : 0,
    modelPolicyExecutableCases: executableCases.length,
    budgetSandwichCases: executableCases.filter((item) => item.group === "budget-sandwich").length,
    hosts: Array.isArray(hostsData.hosts) ? hostsData.hosts.length : 0,
    qualityGateSuiteCases: Array.isArray(verificationSuiteData?.suites?.qualityGate)
      ? verificationSuiteData.suites.qualityGate.length
      : 0,
    hostAcceptanceSuiteCases: Array.isArray(verificationSuiteData?.suites?.hostAcceptance)
      ? verificationSuiteData.suites.hostAcceptance.length
      : 0,
  };

  const ok =
    contextBudget.deepstackRouter.ok &&
    contextBudget.goalSkill.ok &&
    compactReduction.projectDoctor.defaultOk &&
    compactReduction.projectDoctor.compactOk &&
    compactReduction.checkPlugin.defaultOk &&
    compactReduction.checkPlugin.compactOk;

  return {
    schema: 1,
    command: "offline-bench",
    offlineOnly: true,
    ok,
    disclaimer: DISCLAIMER,
    contextBudget,
    compactReduction,
    evalCoverage,
  };
}

function toCompact(report) {
  return {
    schema: report.schema,
    command: report.command,
    offlineOnly: report.offlineOnly,
    ok: report.ok,
    contextBudget: {
      deepstackBytes: report.contextBudget.deepstackRouter.bytes,
      goalBytes: report.contextBudget.goalSkill.bytes,
    },
    compactReduction: {
      projectDoctorSavedBytes: report.compactReduction.projectDoctor.savedBytes,
      projectDoctorSavedPercent: report.compactReduction.projectDoctor.savedPercent,
      checkPluginSavedBytes: report.compactReduction.checkPlugin.savedBytes,
    },
    evalCoverage: {
      routerCases: report.evalCoverage.routerCases,
      modelPolicyExecutableCases: report.evalCoverage.modelPolicyExecutableCases,
      budgetSandwichCases: report.evalCoverage.budgetSandwichCases,
      hosts: report.evalCoverage.hosts,
    },
    disclaimer: report.disclaimer,
  };
}

function toMarkdown(report) {
  const d = report.contextBudget.deepstackRouter;
  const g = report.contextBudget.goalSkill;
  const pd = report.compactReduction.projectDoctor;
  const cp = report.compactReduction.checkPlugin;
  const ec = report.evalCoverage;
  return [
    "# DeepStack Offline Deterministic Benchmark",
    "",
    `> ${report.disclaimer}`,
    "",
    "## Context Budget",
    "",
    "| File | Bytes | Limit | Status |",
    "| --- | ---: | ---: | --- |",
    `| \`${d.file}\` | ${d.bytes} | ${d.limit} | ${d.ok ? "PASS" : "FAIL"} |`,
    `| \`${g.file}\` | ${g.bytes} | ${g.limit} | ${g.ok ? "PASS" : "FAIL"} |`,
    "",
    "## Compact Output Reduction",
    "",
    "| Command | Default (B) | Compact (B) | Saved (B) | Reduction |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| \`project-doctor.mjs .\` | ${pd.defaultBytes} | ${pd.compactBytes} | ${pd.savedBytes} | ${pd.savedPercent}% |`,
    `| \`check-plugin.mjs\` | ${cp.defaultBytes} | ${cp.compactBytes} | ${cp.savedBytes} | ${cp.savedPercent}% |`,
    "",
    "## Offline Eval Coverage",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Router cases (\`evals/router-cases.json\`) | ${ec.routerCases} |`,
    `| Model-policy executable cases | ${ec.modelPolicyExecutableCases} |`,
    `| Budget-sandwich preset cases | ${ec.budgetSandwichCases} |`,
    `| Registered hosts (\`evals/hosts.json\`) | ${ec.hosts} |`,
    `| Quality-gate suite cases | ${ec.qualityGateSuiteCases} |`,
    `| Host-acceptance suite cases | ${ec.hostAcceptanceSuiteCases} |`,
  ].join("\n");
}

const args = new Set(process.argv.slice(2));
const report = collectBench();
if (!report.ok) process.exitCode = 1;

if (args.has("--markdown")) {
  console.log(toMarkdown(report));
} else if (args.has("--compact")) {
  console.log(JSON.stringify(toCompact(report)));
} else {
  console.log(JSON.stringify(report, null, 2));
}
