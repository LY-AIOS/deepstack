import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactCheckPlugin } from "../lib/compact-output.mjs";
import { ALLOWED_ROUTES, CURRENT_EVIDENCE_STATUSES, DOWNGRADES, HOST_EVIDENCE_STATUSES, MODEL_POLICIES, ROUTER_STATUSES } from "../lib/route-contract.mjs";
import { CRITICAL_TRIGGER_NAMES, ENGINEERING_TRIGGER_NAMES, runModelPolicyCli } from "../lib/model-policy.mjs";
import { KNOWN_ADMISSION_VALUES, KNOWN_OBSERVATION_KINDS, collectLiveCurrentEvidence } from "../lib/host-gates.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compact = process.argv.slice(2).includes("--compact");
const errors = [];

function readJsonFile(relativePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
  } catch (error) {
    errors.push(`${relativePath}: invalid or unreadable JSON (${error.message})`);
    return null;
  }
}

const REQUIRED_MANIFESTS = ["plugin.json", ".claude-plugin/plugin.json", ".zcode-plugin/plugin.json"];
for (const file of REQUIRED_MANIFESTS) {
  if (!fs.existsSync(path.join(root, file))) errors.push(`${file}: required manifest is missing`);
}
const manifests = REQUIRED_MANIFESTS
  .filter((file) => fs.existsSync(path.join(root, file)))
  .map((file) => ({ file, value: readJsonFile(file) }))
  .filter(({ value }) => value);

if (!manifests.length) errors.push("no plugin manifest found");

const canonical = manifests[0]?.value;
// Releases are three-segment SemVer only: a "0.3.8.1" style version would silently break tag/manifest agreement.
if (canonical?.version && !/^\d+\.\d+\.\d+$/.test(canonical.version)) {
  errors.push(`plugin.json: version "${canonical.version}" must be three-segment SemVer (MAJOR.MINOR.PATCH)`);
}
for (const { file, value } of manifests) {
  for (const key of ["name", "version", "description"]) {
    if (!value[key]) errors.push(`${file}: missing ${key}`);
    if (canonical?.[key] && value[key] !== canonical[key]) {
      errors.push(`${file}: ${key} differs from canonical manifest`);
    }
  }
}

const marketplace = readJsonFile(".claude-plugin/marketplace.json");
// Compare EVERY entry carrying the canonical plugin name: a marketplace could otherwise park a
// stale duplicate behind the first match and ship a different version to marketplaces.
const marketplacePlugins = (marketplace?.plugins ?? []).filter((plugin) => plugin?.name === canonical?.name);
if (!marketplacePlugins.length) {
  errors.push(".claude-plugin/marketplace.json: missing plugin entry for canonical plugin");
} else {
  for (const [entryIndex, marketplacePlugin] of marketplacePlugins.entries()) {
    const label = marketplacePlugins.length > 1 ? `plugin entry #${entryIndex + 1}` : "plugin entry";
    for (const key of ["name", "version", "description"]) {
      if (!marketplacePlugin[key]) errors.push(`.claude-plugin/marketplace.json: ${label} missing ${key}`);
      if (canonical?.[key] && marketplacePlugin[key] !== canonical[key]) {
        errors.push(`.claude-plugin/marketplace.json: ${label} ${key} differs from canonical manifest`);
      }
    }
  }
}

if (fs.existsSync(path.join(root, "package.json"))) {
  const pkg = readJsonFile("package.json");
  if (pkg) {
    if (pkg.type !== "module") errors.push("package.json: type must be 'module'");
    // The npm registry name may carry a scope (e.g. "@ly-aios/deepstack") while the plugin
    // identity stays unscoped, so compare the published name without its scope.
    const npmName = String(pkg.name ?? "").replace(/^@[^/]+\//, "");
    for (const key of ["name", "version", "description"]) {
      const actual = key === "name" ? npmName : pkg[key];
      if (canonical?.[key] && actual !== canonical[key]) {
        errors.push(`package.json: ${key} differs from canonical manifest`);
      }
    }
    for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"]) {
      if (pkg[depField] && Object.keys(pkg[depField]).length > 0) {
        errors.push(`package.json: ${depField} must remain empty (zero external dependencies)`);
      }
    }
  }
}

const piExtPkgPath = "extensions/deepstack-pi/package.json";
if (fs.existsSync(path.join(root, piExtPkgPath))) {
  const extPkg = readJsonFile(piExtPkgPath);
  if (extPkg) {
    if (extPkg.type !== "module") errors.push(`${piExtPkgPath}: type must be 'module'`);
    if (canonical?.version && extPkg.version !== canonical.version) {
      errors.push(`${piExtPkgPath}: version "${extPkg.version}" differs from canonical manifest (${canonical.version})`);
    }
    if (!Array.isArray(extPkg.pi?.extensions) || !extPkg.pi.extensions.includes("./index.js")) {
      errors.push(`${piExtPkgPath}: pi.extensions must include './index.js'`);
    }
    for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"]) {
      if (extPkg[depField] && Object.keys(extPkg[depField]).length > 0) {
        errors.push(`${piExtPkgPath}: ${depField} must remain empty (zero external dependencies)`);
      }
    }
  }
  for (const requiredFile of ["extensions/deepstack-pi/index.js", "extensions/deepstack-pi/install.mjs"]) {
    if (!fs.existsSync(path.join(root, requiredFile))) errors.push(`${requiredFile}: required extension file is missing`);
  }
  const installerAbs = path.join(root, "extensions/deepstack-pi/install.mjs");
  if (fs.existsSync(installerAbs)) {
    const installerSrc = fs.readFileSync(installerAbs, "utf8");
    if (/\bconst\s+PACKAGE_VERSION\s*=/.test(installerSrc)) {
      errors.push("extensions/deepstack-pi/install.mjs: must read version from package.json rather than hardcoding PACKAGE_VERSION");
    }
  }
}

const skillsRoot = path.join(root, "skills");
const skillDirs = fs.existsSync(skillsRoot)
  ? fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  : [];
const names = new Set();

function markdownFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...markdownFiles(file));
    else if (entry.isFile() && file.endsWith(".md")) result.push(file);
  }
  return result;
}

function parseFrontmatter(text, relativePath) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") {
    errors.push(`${relativePath}: missing frontmatter`);
    return {};
  }
  const end = lines.indexOf("---", 1);
  if (end < 0) {
    errors.push(`${relativePath}: unterminated frontmatter`);
    return {};
  }
  const fields = {};
  for (const line of lines.slice(1, end)) {
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (match) fields[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
  return fields;
}

for (const dir of skillDirs) {
  const relativePath = path.join("skills", dir.name, "SKILL.md");
  const file = path.join(root, relativePath);
  if (!fs.existsSync(file)) {
    errors.push(`${relativePath}: missing SKILL.md`);
    continue;
  }
  const fields = parseFrontmatter(fs.readFileSync(file, "utf8"), relativePath);
  if (!fields.name) errors.push(`${relativePath}: missing frontmatter name`);
  if (!fields.description) errors.push(`${relativePath}: missing frontmatter description`);
  if (dir.name === "deepstack" && fields["disable-model-invocation"] !== "true") {
    errors.push(`${relativePath}: router must disable model invocation`);
  }
  if (dir.name !== "deepstack" && fields["user-invocable"] !== "false") {
    errors.push(`${relativePath}: internal skill must set user-invocable: false`);
  }
  if (fields.name && fields.name !== dir.name) {
    errors.push(`${relativePath}: name '${fields.name}' does not match directory '${dir.name}'`);
  }
  if (fields.name && names.has(fields.name)) errors.push(`${relativePath}: duplicate skill name '${fields.name}'`);
  if (fields.name) names.add(fields.name);
}

const skillBudgets = [
  { relativePath: "skills/deepstack/SKILL.md", maxBytes: 5632 },
  { relativePath: "skills/goal/SKILL.md", maxBytes: 2200 },
];
for (const { relativePath, maxBytes } of skillBudgets) {
  const abs = path.join(root, relativePath);
  if (fs.existsSync(abs)) {
    const size = fs.statSync(abs).size;
    if (size > maxBytes) {
      errors.push(`${relativePath}: size ${size} bytes exceeds budget ${maxBytes} bytes`);
    }
  }
}

// AGENTS.md invariant 3: the router's 5-field block is a verbatim contract. Labels, order, and
// enum vocabularies must match the route contract, otherwise host output silently stops parsing.
const routerSkill = path.join(root, "skills/deepstack/SKILL.md");
if (fs.existsSync(routerSkill)) {
  const text = fs.readFileSync(routerSkill, "utf8");
  const expected = [
    ["路由器状态", ROUTER_STATUSES],
    ["模型策略", MODEL_POLICIES],
    ["降级", DOWNGRADES],
  ];
  const order = ["路由器状态", "路由", "模型策略", "降级", "可用模型"];
  let cursor = -1;
  for (const label of order) {
    const matches = [...text.matchAll(new RegExp(`^${label}[：:]\\s*(.+)\\s*$`, "mg"))];
    if (matches.length !== 1) {
      errors.push(`skills/deepstack/SKILL.md: route output must contain exactly one ${label} field line`);
      continue;
    }
    const index = text.indexOf(`${label}：`);
    if (index < cursor) errors.push(`skills/deepstack/SKILL.md: route output field ${label} is out of order`);
    cursor = index;
  }
  // The two non-enumerable fields are pinned verbatim: a concrete value (e.g. <investigation>) would
  // silently turn a template into a fixed route.
  for (const [label, expectedText] of [["路由", "<主流程>"], ["可用模型", "<当前注册表中的名称 / 未确认>"]]) {
    const line = [...text.matchAll(new RegExp(`^${label}[：:]\\s*(.+)\\s*$`, "mg"))][0]?.[1]?.trim();
    if (line !== expectedText) {
      errors.push(`skills/deepstack/SKILL.md: ${label} must stay verbatim \`${expectedText}\`, got \`${line ?? ""}\``);
    }
  }
  // Every label keeps its template form; a bare word would silently stop being a placeholder.
  for (const label of order) {
    const line = [...text.matchAll(new RegExp(`^${label}[：:]\\s*(.+)\\s*$`, "mg"))][0]?.[1];
    if (line && !/^<[^<>]+>$/.test(line.trim())) {
      errors.push(`skills/deepstack/SKILL.md: ${label} must stay a <...> template, got ${line.trim()}`);
    }
  }
  for (const [label, allowed] of expected) {
    const match = [...text.matchAll(new RegExp(`^${label}[：:]\\s*(.+)\\s*$`, "mg"))][0];
    const inner = match?.[1]?.match(/^<([^>]+)>$/)?.[1];
    if (!inner) {
      errors.push(`skills/deepstack/SKILL.md: ${label} must keep the <option / option> template`);
      continue;
    }
    const got = new Set(inner.split("/").map((value) => value.trim()).filter(Boolean));
    if (got.size !== allowed.size || [...got].some((value) => !allowed.has(value))) {
      errors.push(`skills/deepstack/SKILL.md: ${label} options ${[...got].join("|")} must equal ${[...allowed].join("|")}`);
    }
  }
}

if (!fs.existsSync(skillsRoot)) errors.push("skills/: missing directory");
if (!fs.existsSync(path.join(root, "scripts", "model-policy.mjs"))) {
  errors.push("scripts/model-policy.mjs: missing deterministic model policy preflight");
}
if (!fs.existsSync(path.join(root, "scripts", "readonly-guard.mjs"))) {
  errors.push("scripts/readonly-guard.mjs: missing readonly baseline guard");
}
for (const script of ["goal-state.mjs", "quality-gate.mjs"]) {
  if (!fs.existsSync(path.join(root, "scripts", script))) errors.push(`scripts/${script}: missing deterministic workflow helper`);
}

// The prose routing table in SKILL.md teaches hosts which routes exist; ALLOWED_ROUTES decides
// which ones parse. The two must name the SAME set bidirectionally, or a host that learned a
// route from the prose produces output the parser rejects (and nothing would notice).
const skillRouter = fs.readFileSync("skills/deepstack/SKILL.md", "utf8");
const proseRoutes = new Set([...skillRouter.matchAll(/→ `([a-z-]+)`/g)].map((match) => match[1]));
for (const route of ALLOWED_ROUTES) {
  if (!proseRoutes.has(route)) errors.push(`SKILL.md: route ${route} is allowed by the contract but absent from the prose table`);
}
for (const route of proseRoutes) {
  if (!ALLOWED_ROUTES.has(route)) errors.push(`SKILL.md: prose route ${route} is not in ALLOWED_ROUTES`);
}
const routeCases = readJsonFile("evals/router-cases.json");
const allowedRoutes = ALLOWED_ROUTES;
if (!routeCases || routeCases.version !== 1 || !Array.isArray(routeCases.cases)) {
  errors.push("evals/router-cases.json: expected version 1 and a cases array");
} else {
  const caseIds = new Set();
  const routes = new Set();
  const EXPECT_KEYS = new Set(["routerStatusAnyOf", "modelPolicyMax", "modelPolicyMin", "modelPolicyMaxPreflight", "modelPolicyExact", "fallbackAnyOf", "fallbackExact", "availableModelsMustBe", "runModelPolicy"]);
  const isDowngrade = (value) => DOWNGRADES.has(value);
  if (routeCases.cases.length < 7) errors.push("evals/router-cases.json: need at least one case per route");
  for (const item of routeCases.cases) {
    if (!item.id || caseIds.has(item.id)) errors.push("evals/router-cases.json: duplicate or missing case id");
    if (!item.prompt) errors.push(`evals/router-cases.json: ${item.id || "<unknown>"} missing prompt`);
    if (!allowedRoutes.has(item.expectedRoute)) {
      errors.push(`evals/router-cases.json: ${item.id || "<unknown>"} has invalid expectedRoute`);
    }
    // A misspelled expectation key silently disables the guard, so the schema is closed.
    const label = item.id || "<unknown>";
    for (const [key, value] of Object.entries(item.expect || {})) {
      if (!EXPECT_KEYS.has(key)) errors.push(`evals/router-cases.json: ${label} has unknown expect key ${key}`);
      const isTier = (tier) => MODEL_POLICIES.has(tier);
      if ((key === "modelPolicyMax" || key === "modelPolicyMin" || key === "modelPolicyMaxPreflight" || key === "modelPolicyExact") && !isTier(value)) {
        errors.push(`evals/router-cases.json: ${label} expect.${key} must be a model policy tier`);
      }
      if (key === "fallbackExact" && !isDowngrade(value)) errors.push(`evals/router-cases.json: ${label} expect.fallbackExact must be a downgrade value`);
      if ((key === "fallbackAnyOf" || key === "routerStatusAnyOf") && (!Array.isArray(value) || value.length === 0)) {
        errors.push(`evals/router-cases.json: ${label} expect.${key} must be a non-empty array`);
      }
      if (key === "fallbackAnyOf" && Array.isArray(value) && value.some((v) => !isDowngrade(v))) {
        errors.push(`evals/router-cases.json: ${label} expect.fallbackAnyOf has an invalid downgrade value`);
      }
      if (key === "routerStatusAnyOf" && Array.isArray(value) && value.some((v) => !ROUTER_STATUSES.has(v))) {
        errors.push(`evals/router-cases.json: ${label} expect.routerStatusAnyOf has an invalid status`);
      }
      if (key === "availableModelsMustBe" && value !== "未确认") errors.push(`evals/router-cases.json: ${label} expect.availableModelsMustBe must be 未确认`);
      if (key === "runModelPolicy" && typeof value !== "boolean") errors.push(`evals/router-cases.json: ${label} expect.runModelPolicy must be a boolean`);
    }
    caseIds.add(item.id);
    routes.add(item.expectedRoute);
  }
  for (const route of allowedRoutes) {
    if (!routes.has(route)) errors.push(`evals/router-cases.json: no case covers ${route}`);
  }
}

if (fs.existsSync(path.join(root, "evals/host-capabilities.json")) || fs.existsSync(path.join(root, "evals/host-routing-benchmark.json"))) {
  errors.push("deprecated host evidence files present; use evals/hosts.json as the single source");
}

const KNOWN_ADMISSIONS = new Set(KNOWN_ADMISSION_VALUES);
const hostRegistry = readJsonFile("evals/hosts.json");
if (!hostRegistry || hostRegistry.version !== 2 || !Array.isArray(hostRegistry.capabilities) || !Array.isArray(hostRegistry.hosts)) {
  errors.push("evals/hosts.json: expected version 2, capabilities, and hosts");
} else {
  const capabilitySet = new Set(hostRegistry.capabilities);
  // Capabilities the runtime parallel gates (skillGates) require; mirror kept in sync with
  // lib/host-gates.mjs per-capability currency below. The DS-PAR-4 scenario set
  // (parallelCapabilities) is judged independently of the per-skill gates, so it joins the mirror.
  const gatedCaps = new Set([
    ...Object.values(hostRegistry.skillGates || {}).flatMap((v) => (Array.isArray(v) ? v : [])),
    ...(Array.isArray(hostRegistry.parallelCapabilities) ? hostRegistry.parallelCapabilities : []),
  ]);
  const hostIds = new Set();
  for (const host of hostRegistry.hosts) {
    if (!host.id || hostIds.has(host.id)) errors.push("evals/hosts.json: duplicate or missing host id");
    const confirmed = new Set(host.confirmed || []);
    const unknown = new Set(host.unknown || []);
    for (const capability of [...confirmed, ...unknown]) {
      if (!capabilitySet.has(capability)) errors.push(`evals/hosts.json: unknown capability ${capability}`);
    }
    for (const capability of confirmed) {
      if (unknown.has(capability)) errors.push(`evals/hosts.json: ${host.id} marks ${capability} confirmed and unknown`);
    }
    if (confirmed.size + unknown.size !== capabilitySet.size) {
      errors.push(`evals/hosts.json: ${host.id} does not account for every capability`);
    }
    // A capability covered by a CURRENT PASS observation is known, not unknown: leaving it in
    // `unknown` makes the registry a false negative about itself (the runtime gates then DECLINE
    // a capability the registry's own evidence vouches for at this version).
    const currentVersion = host.evidenceBoundary?.currentPluginVersion;
    const currentPassCovered = new Set((host.observations ?? [])
      .filter((obs) => obs.scope === "current" && obs.outcome === "PASS" && obs.pluginVersion === currentVersion)
      .flatMap((obs) => (Array.isArray(obs.capabilities) ? obs.capabilities : [obs.capabilities].filter(Boolean))));
    for (const capability of unknown) {
      if (currentPassCovered.has(capability)) {
        errors.push(`evals/hosts.json: ${host.id} lists ${capability} as unknown while a current PASS observation covers it`);
      }
    }
    if (confirmed.has("parallel-agents") && !confirmed.has("isolated-workspace")) {
      errors.push(`evals/hosts.json: ${host.id} cannot confirm parallel-agents without isolated-workspace`);
    }
    // The admission value decides whether parallel skills may run at all, so its domain is
    // validated: a typo or stray whitespace must never read as a trusted admission.
    const admission = String(host.acceptance?.admission ?? "").trim();
    if (!KNOWN_ADMISSIONS.has(admission)) {
      errors.push(`evals/hosts.json: ${host.id} has an unknown admission value "${host.acceptance?.admission}"`);
    }
    const observedCapabilities = new Set();
    for (const observation of host.manualObservations || []) {
      if (!observation.id || !observation.recordedAt || !observation.summary) {
        errors.push(`evals/hosts.json: ${host.id} manual observation needs id, recordedAt, summary`);
      }
      // P1-3 mirror: the gate orders contradictions by recordedAt, so the registry may only carry
      // well-formed ISO dates — a lexicographic attack like "999" must fail CI, not the gate.
      if (observation.recordedAt !== undefined
        && !(typeof observation.recordedAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(observation.recordedAt)
          && !Number.isNaN(Date.parse(observation.recordedAt)))) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} recordedAt ${JSON.stringify(observation.recordedAt)} must be an ISO date (YYYY-MM-DD)`);
      }
      if (!["historical", "current"].includes(observation.scope)) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} needs scope historical|current`);
      }
      // Historical observations may cite any older plugin version — that is what "historical"
      // means — but a scope=current observation must target the released canonical version.
      if (typeof observation.pluginVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(observation.pluginVersion)) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} pluginVersion must be three-segment SemVer`);
      } else if (observation.scope === "current" && canonical?.version && observation.pluginVersion !== canonical.version) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} scope=current observation must target the canonical version ${canonical.version}`);
      }
      if (observation.ciAsserts) errors.push(`evals/hosts.json: ${host.id}/${observation.id} manual observation must not set ciAsserts`);
      // The runtime per-capability gate (lib/host-gates.mjs) trusts only outcome=PASS as live
      // evidence, so the vocabulary is closed here: an unvalidated string can never read as PASS.
      if (!["PASS", "PARTIAL", "BLOCKED"].includes(observation.outcome)) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} outcome must be PASS|PARTIAL|BLOCKED`);
      }
      // A confirmed capability must name the observation that actually exercised it.
      if (!Array.isArray(observation.capabilities) || observation.capabilities.some((c) => !capabilitySet.has(c))) {
        errors.push(`evals/hosts.json: ${host.id}/${observation.id} needs a capabilities array of known capabilities`);
      } else {
        for (const capability of observation.capabilities) observedCapabilities.add(capability);
      }
    }
    for (const capability of confirmed) {
      if (!observedCapabilities.has(capability)) {
        errors.push(`evals/hosts.json: ${host.id} confirms ${capability} without an observation that covers it`);
      }
    }
    const boundary = host.evidenceBoundary;
    if (!boundary || !HOST_EVIDENCE_STATUSES.has(boundary.status) || typeof boundary.verifiedAtCurrentVersion !== "boolean") {
      errors.push(`evals/hosts.json: ${host.id} needs valid evidenceBoundary`);
    } else if (canonical?.version && boundary.currentPluginVersion !== canonical.version) {
      // The boundary's currentPluginVersion declares which plugin version this host's evidence
      // speaks for; a stale value must fail the gate instead of blessing claims for the release.
      errors.push(`evals/hosts.json: ${host.id} evidenceBoundary.currentPluginVersion ${JSON.stringify(boundary.currentPluginVersion)} must equal the canonical version ${canonical.version}`);
    } else if (CURRENT_EVIDENCE_STATUSES.has(boundary.status) !== boundary.verifiedAtCurrentVersion) {
      // status is the summary of verifiedAtCurrentVersion, not an independent opinion: a
      // VERIFIED_CURRENT boundary with verifiedAtCurrentVersion=false (or the reverse) is a
      // contradictory claim, and contradictions must fail CI instead of picking a side.
      errors.push(`evals/hosts.json: ${host.id} evidenceBoundary.status ${boundary.status} contradicts verifiedAtCurrentVersion=${boundary.verifiedAtCurrentVersion}`);
    } else if (boundary.verifiedAtCurrentVersion) {
      const hasCurrentObs = (host.manualObservations || []).some(
        (obs) => obs.scope === "current" && obs.pluginVersion === canonical?.version,
      );
      if (!hasCurrentObs) {
        errors.push(`evals/hosts.json: ${host.id} verifiedAtCurrentVersion=true lacks current-version observation`);
      }
    }
    // CI mirror of the runtime currency gate (lib/host-gates.mjs): confirming the parallel pair
    // is only allowed while the boundary states current-version verification, so stale confirmations
    // can never re-enter the registry through a data edit alone.
    const confirmsParallel = (host.confirmed || []).some((capability) => gatedCaps.has(capability));
    if (confirmsParallel && boundary && boundary.verifiedAtCurrentVersion !== true) {
      errors.push(`evals/hosts.json: ${host.id} confirms parallel capabilities while verifiedAtCurrentVersion=${boundary.verifiedAtCurrentVersion}`);
    }
    // H06 + DS-0310-B + R03 mirror: current observations need a non-empty hostVersion and a kind
    // from the CLOSED vocabulary; the live-evidence adjudication itself (trusted kinds, latest-
    // recordedAt contradiction rule, build anchor) is shared with the runtime gate via
    // collectLiveCurrentEvidence, so validator and gate can no longer drift apart.
    for (const observation of host.manualObservations || []) {
      if (observation.scope !== "current") continue;
      if (typeof observation.hostVersion !== "string" || !observation.hostVersion.trim()) {
        errors.push(`evals/hosts.json: ${host.id} observation ${observation.id} (scope=current) must declare a non-empty hostVersion`);
      }
      if (typeof observation.kind !== "string" || !KNOWN_OBSERVATION_KINDS.includes(observation.kind.trim())) {
        errors.push(`evals/hosts.json: ${host.id} observation ${observation.id} (scope=current) kind ${JSON.stringify(observation.kind)} must be one of ${KNOWN_OBSERVATION_KINDS.join("|")}`);
      }
    }
    if (boundary && boundary.currentPluginBuild !== undefined
      && !(typeof boundary.currentPluginBuild === "string" && boundary.currentPluginBuild.trim())) {
      errors.push(`evals/hosts.json: ${host.id} evidenceBoundary.currentPluginBuild must be a non-empty string when declared`);
    }
    for (const observation of host.manualObservations || []) {
      if (observation.pluginBuild !== undefined && !(typeof observation.pluginBuild === "string" && observation.pluginBuild.trim())) {
        errors.push(`evals/hosts.json: ${host.id} observation ${observation.id} pluginBuild must be a non-empty string when declared`);
      }
    }
    const confirmedGated = [...gatedCaps].filter((cap) => confirmed.has(cap));
    const { byHostVersion: currentPassByVersion } = collectLiveCurrentEvidence(host);
    for (const capability of confirmedGated) {
      const live = [...currentPassByVersion.values()].some((hvCaps) => hvCaps.has(capability));
      if (!live) {
        errors.push(`evals/hosts.json: ${host.id} confirms ${capability} (a parallel-gated capability) without a current-version PASS observation covering it`);
      }
    }
    if (confirmedGated.length > 0 && ![...currentPassByVersion.values()].some((hvCaps) => confirmedGated.every((c) => hvCaps.has(c)))) {
      errors.push(`evals/hosts.json: ${host.id} confirms multiple parallel-gated capabilities across split hostVersions without one coherent hostVersion covering all of them`);
    }
    if (host.id === "pi-web" && confirmed.size > 0 && !(host.manualObservations || []).length) {
      errors.push("evals/hosts.json: pi-web cannot confirm capabilities without its own observation");
    }
    hostIds.add(host.id);
  }

  // skillGates must be declared and well-formed: an empty or malformed gate would otherwise read
  // as "nothing is required" and could open the parallel door (Windows CI only runs check-plugin).
  const skillGates = hostRegistry.skillGates;
  if (!skillGates || typeof skillGates !== "object" || Array.isArray(skillGates)) {
    errors.push("evals/hosts.json: skillGates must declare the parallel skill gates");
  } else {
    for (const skill of ["arena", "swarm"]) {
      const required = skillGates[skill];
      if (!Array.isArray(required) || required.length === 0) {
        errors.push(`evals/hosts.json: skillGates.${skill} must be a non-empty capability list`);
        continue;
      }
      for (const capability of required) {
        if (!capabilitySet.has(capability)) errors.push(`evals/hosts.json: skillGates.${skill} references unknown capability ${capability}`);
      }
      if (!required.includes("parallel-agents") || !required.includes("isolated-workspace")) {
        errors.push(`evals/hosts.json: skillGates.${skill} must require the full isolation pair`);
      }
    }
  }

  // DS-PAR-4: the parallel scenario capability set is part of the registry contract. Without it
  // the runtime gate cannot answer "may this host run in parallel?" and fails closed, so the
  // registry must declare it explicitly.
  const parallelCapabilities = hostRegistry.parallelCapabilities;
  if (!Array.isArray(parallelCapabilities) || parallelCapabilities.length === 0) {
    errors.push("evals/hosts.json: parallelCapabilities must declare the parallel scenario capability set");
  } else {
    for (const capability of parallelCapabilities) {
      if (!capabilitySet.has(capability)) errors.push(`evals/hosts.json: parallelCapabilities references unknown capability ${capability}`);
    }
    if (!parallelCapabilities.includes("parallel-agents") || !parallelCapabilities.includes("isolated-workspace")) {
      errors.push("evals/hosts.json: parallelCapabilities must require the full isolation pair");
    }
  }

  if (hostRegistry.hosts.length < 5) errors.push("evals/hosts.json: need at least five host records");
  if (hostRegistry.routingBenchmark?.offlineOnly !== true) {
    errors.push("evals/hosts.json: routingBenchmark must be offlineOnly");
  }
}

const modelPolicy = readJsonFile("evals/model-policy.json");
if (!modelPolicy || modelPolicy.version !== 1 || !Array.isArray(modelPolicy.tiers)) {
  errors.push("evals/model-policy.json: expected version 1 and tiers");
} else {
  for (const tier of MODEL_POLICIES) {
    if (!modelPolicy.tiers.includes(tier)) errors.push(`evals/model-policy.json: missing tier ${tier}`);
  }
  if (!DOWNGRADES.has(modelPolicy.singleModelFallback)) {
    errors.push("evals/model-policy.json: invalid singleModelFallback");
  }
  if (modelPolicy.latestProbe?.ciAsserts) errors.push("evals/model-policy.json: latestProbe cannot claim ciAsserts");
  // Trigger lists are documentation of the real rules: they must not drift from the implementation.
  if (JSON.stringify(modelPolicy.criticalTriggers) !== JSON.stringify(CRITICAL_TRIGGER_NAMES)) {
    errors.push("evals/model-policy.json: criticalTriggers must mirror lib/model-policy.mjs");
  }
  if (JSON.stringify(modelPolicy.engineeringTriggers) !== JSON.stringify(ENGINEERING_TRIGGER_NAMES)) {
    errors.push("evals/model-policy.json: engineeringTriggers must mirror lib/model-policy.mjs");
  }
  const knownTriggers = new Set([...CRITICAL_TRIGGER_NAMES, ...ENGINEERING_TRIGGER_NAMES]);
  const executableCases = modelPolicy.executableCases;
  const requiredGroups = ["negated-write", "readonly", "design-token", "code-cleanup", "data-destruction", "session-resume", "production-restore", "negation-plus-risk", "adversative", "unrated-high-risk", "high-risk", "engineering", "budget-sandwich", "escalation"];
  if (!Array.isArray(executableCases) || !executableCases.length) {
    errors.push("evals/model-policy.json: executableCases must run the preflight against real prompts");
  } else {
    const groups = new Set();
    const seen = new Set();
    for (const item of executableCases) {
      if (!item.id || seen.has(item.id)) errors.push("evals/model-policy.json: executable case id missing or duplicated");
      seen.add(item.id);
      if (!item.prompt || !item.group || !item.expectedTier) errors.push(`evals/model-policy.json: ${item.id || "<unknown>"} needs prompt, group, and expectedTier`);
      if (!modelPolicy.tiers.includes(item.expectedTier)) errors.push(`evals/model-policy.json: ${item.id} has invalid expectedTier`);
      // A misspelled trigger name would otherwise disable the guard silently.
      for (const trigger of [...(item.requiredTriggers || []), ...(item.forbiddenTriggers || [])]) {
        if (!knownTriggers.has(trigger)) errors.push(`evals/model-policy.json: ${item.id} names unknown trigger ${trigger}`);
      }
      groups.add(item.group);
      // P3: run the preflight IN-PROCESS through the exact parser the CLI uses (runModelPolicyCli);
      // the thin wrapper is guarded by a CLI-vs-lib differential test, and the scripts-file
      // existence check above still proves the CLI entry point ships. ~49 Node starts per run gone.
      const result = runModelPolicyCli([...(item.args || []), item.prompt]);
      if (result.exitCode !== 0) {
        errors.push(`model-policy ${item.id}: exit ${result.exitCode} ${(result.stderr || "").trim()}`);
        continue;
      }
      let output;
      try {
        output = JSON.parse(result.stdout);
      } catch (error) {
        errors.push(`model-policy ${item.id}: invalid JSON (${error.message})`);
        continue;
      }
      if (output.tier !== item.expectedTier) errors.push(`model-policy ${item.id}: tier ${output.tier} != ${item.expectedTier}`);
      if (output.riskTier !== output.tier) errors.push(`model-policy ${item.id}: riskTier ${output.riskTier} != tier ${output.tier}`);
      if (item.expectedBudgetTier && output.reasoningBudget?.suggestedTier !== item.expectedBudgetTier) {
        errors.push(`model-policy ${item.id}: budget tier ${output.reasoningBudget?.suggestedTier} != ${item.expectedBudgetTier}`);
      }
      if (item.expectedReviewLevel && output.reviewRequirement?.level !== item.expectedReviewLevel) {
        errors.push(`model-policy ${item.id}: review level ${output.reviewRequirement?.level} != ${item.expectedReviewLevel}`);
      }
      if (item.expectedFallback && output.fallback !== item.expectedFallback) errors.push(`model-policy ${item.id}: fallback ${output.fallback} != ${item.expectedFallback}`);
      if (item.expectedIndependentReview && output.independentReview !== item.expectedIndependentReview) {
        errors.push(`model-policy ${item.id}: independentReview ${output.independentReview} != ${item.expectedIndependentReview}`);
      }
      if (output.availableModels !== "未确认") errors.push(`model-policy ${item.id}: availableModels must stay 未确认`);
      for (const trigger of item.requiredTriggers || []) {
        if (!output.triggers?.includes(trigger)) errors.push(`model-policy ${item.id}: missing trigger ${trigger}`);
      }
      for (const trigger of item.forbiddenTriggers || []) {
        if (output.triggers?.includes(trigger)) errors.push(`model-policy ${item.id}: forbidden trigger ${trigger}`);
      }
    }
    for (const group of requiredGroups) {
      if (!groups.has(group)) errors.push(`evals/model-policy.json: no executable case covers ${group}`);
    }
  }
}

const goalAdapters = readJsonFile("evals/goal-adapters.json");
if (!goalAdapters || goalAdapters.version !== 2 || !Array.isArray(goalAdapters.adapters)) {
  errors.push("evals/goal-adapters.json: expected version 2 and adapters");
} else {
  const adapterHosts = new Set();
  const recoveryStates = new Set(["verified", "unverified", "unavailable"]);
  for (const adapter of goalAdapters.adapters) {
    if (!adapter.host || adapterHosts.has(adapter.host)) errors.push("evals/goal-adapters.json: duplicate or missing host");
    if (!adapter.mode || !adapter.entry || !adapter.persistence || !adapter.recovery || !adapter.fallback) {
      errors.push(`evals/goal-adapters.json: ${adapter.host || "<unknown>"} needs mode, entry, persistence, recovery, and fallback`);
    }
    if (adapter.recovery && !recoveryStates.has(adapter.recovery)) errors.push(`evals/goal-adapters.json: ${adapter.host || "<unknown>"} has invalid recovery state`);
    adapterHosts.add(adapter.host);
  }
  for (const host of ["claude-code", "codex-cli", "pi-agent", "pi-web", "zcode", "minimax-code"]) {
    if (!adapterHosts.has(host)) errors.push(`evals/goal-adapters.json: missing adapter for ${host}`);
  }
}

const goalState = readJsonFile("evals/goal-state.json");
if (!goalState || goalState.version !== 2 || goalState.schema !== 2 || goalState.file !== ".deepstack/goal.md" || !Array.isArray(goalState.required) || !Array.isArray(goalState.statuses) || goalState.policy !== "fallback-only-explicit") {
  errors.push("evals/goal-state.json: expected version 2 schema 2, fallback file, required fields, statuses, and explicit fallback policy");
} else {
  for (const key of ["schema", "revision", "status", "goal", "scope", "non_goals", "constraints", "acceptance", "current_phase", "evidence", "blockers", "amendments", "next_step", "updated_at"]) {
    if (!goalState.required.includes(key)) errors.push(`evals/goal-state.json: missing required field ${key}`);
  }
}

if (!fs.existsSync(path.join(root, "scripts", "verify.mjs"))) errors.push("scripts/verify.mjs: missing unified offline verify entry");
if (!fs.existsSync(path.join(root, "evals", "verification-suite.json"))) errors.push("evals/verification-suite.json: missing behavioral verification suite");
for (const file of ["scripts/host-acceptance.mjs", "scripts/route-adjudicate.mjs", "lib/route-contract.mjs", "evals/route-acceptance.json"]) {
  if (!fs.existsSync(path.join(root, file))) errors.push(`${file}: missing host acceptance contract`);
}
const routeAcceptance = readJsonFile("evals/route-acceptance.json");
if (!routeAcceptance || routeAcceptance.version !== 1 || routeAcceptance.evidenceSchema !== 2) {
  errors.push("evals/route-acceptance.json: expected version 1 and evidenceSchema 2");
}
const verificationSuite = readJsonFile("evals/verification-suite.json");
if (!verificationSuite?.suites?.hostAcceptance?.length) {
  errors.push("evals/verification-suite.json: missing hostAcceptance suite");
}

const qualityGate = readJsonFile("evals/quality-gate.json");
if (!qualityGate || qualityGate.version !== 1 || !Array.isArray(qualityGate.categories) || !Array.isArray(qualityGate.statuses) || qualityGate.execution !== "manifest-authorized-run" || qualityGate.policy !== "fixed-discovery-no-install-no-arbitrary-command") {
  errors.push("evals/quality-gate.json: expected manifest-authorized-run quality gate contract");
} else {
  for (const category of ["format", "lint", "type", "test", "security"]) {
    if (!qualityGate.categories.includes(category)) errors.push(`evals/quality-gate.json: missing category ${category}`);
  }
  for (const status of ["PASS", "FAIL", "NOT_CONFIGURED", "SKIPPED", "NOT_RUN", "TIMEOUT", "REJECTED"]) {
    if (!qualityGate.statuses.includes(status)) errors.push(`evals/quality-gate.json: missing status ${status}`);
  }
}

if (hostRegistry?.hosts && goalAdapters?.adapters) {
  const registryIds = new Set(hostRegistry.hosts.map((host) => host.id));
  const adapterIds = new Set(goalAdapters.adapters.map((adapter) => adapter.host));
  for (const host of hostRegistry.hosts) {
    if (!adapterIds.has(host.id)) errors.push(`evals/hosts.json: ${host.id} missing from evals/goal-adapters.json`);
    if (!routeAcceptance?.hosts?.[host.id]) errors.push(`evals/hosts.json: ${host.id} missing from evals/route-acceptance.json`);
  }
  for (const adapter of goalAdapters.adapters) {
    if (!registryIds.has(adapter.host)) errors.push(`evals/goal-adapters.json: ${adapter.host} missing from evals/hosts.json`);
    if (adapter.recovery === "verified") {
      const host = hostRegistry.hosts.find((item) => item.id === adapter.host);
      const confirmed = new Set(host?.confirmed || []);
      if (!confirmed.has("session-recovery")) {
        errors.push(`evals/goal-adapters.json: ${adapter.host} recovery verified without session-recovery confirmed in hosts.json`);
      }
    }
  }
}

for (const file of markdownFiles(skillsRoot)) {
  const text = fs.readFileSync(file, "utf8");
  const relativePath = path.relative(root, file);
  for (const match of text.matchAll(/`((?:\.\.?\/)[^`\s]+\.md)`/g)) {
    const reference = match[1];
    if (reference.includes("<") || reference.includes(">") || reference.includes("*")) continue;
    const target = path.resolve(path.dirname(file), reference);
    if (!fs.existsSync(target)) errors.push(`${relativePath}: broken local reference ${reference}`);
  }
}

if (compact) {
  console.log(
    JSON.stringify(
      compactCheckPlugin({
        ok: errors.length === 0,
        manifests: manifests.length,
        skills: names.size,
        routeCases: routeCases?.cases?.length || 0,
        errors,
      }),
    ),
  );
  if (errors.length) process.exitCode = 1;
} else if (errors.length) {
  console.error(errors.map((error) => `ERROR ${error}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log(`OK plugin manifests=${manifests.length} skills=${names.size} route_cases=${routeCases.cases.length}`);
}
