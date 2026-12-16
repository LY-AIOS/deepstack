/**
 * Unified effective configuration (v0.3.15 R1).
 *
 * Layers: defaults < user < host < project < session/CLI overrides.
 * Every effective leaf carries provenance. Enforced security policy can never be widened
 * by any layer; invalid configuration (syntax, type, enum, unknown keys) fails closed.
 * Pure resolver + async filesystem loader; no network, no dynamic execution.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const CONFIG_SCHEMA_VERSION = 1;

export const ENFORCED_PROTECTED_PATHS = Object.freeze([
  'deepstack.config.json',
  'deepstack-quality-gate.json',
  '.github/workflows/',
  '.git/',
  '.gitattributes',
]);

export const ENFORCED_SECURITY = Object.freeze({
  externalConnectors: 'off',
  paidAdvisor: 'off',
  externalDataSharing: false,
  bridgeEnvironment: 'isolated-experimental-lab',
  bridgeLoopbackOnly: true,
});

export const CONFIG_DEFAULTS = Object.freeze({
  git: Object.freeze({ workflow: 'branch-pr', baseBranch: 'main', remote: 'origin', writerPolicy: null }),
  verification: Object.freeze({ requiredWorkflows: Object.freeze([]), requiredLocalChecks: Object.freeze([]) }),
  hooks: Object.freeze({ protectedPaths: Object.freeze([]), userBashPolicy: 'observe' }),
  issueIndex: null,
  security: ENFORCED_SECURITY,
  advisor: Object.freeze({ mode: 'off', proactive: false, externalSharing: false }),
});

const TOP_KEYS = new Set(['git', 'verification', 'hooks', 'issueIndex', 'security', 'advisor']);
const GIT_KEYS = new Set(['workflow', 'baseBranch', 'remote', 'writerPolicy']);
const VERIFICATION_KEYS = new Set(['requiredWorkflows', 'requiredLocalChecks']);
const HOOKS_KEYS = new Set(['protectedPaths', 'userBashPolicy']);
const SECURITY_KEYS = new Set(Object.keys(ENFORCED_SECURITY));
const ADVISOR_KEYS = new Set(['mode', 'proactive', 'externalSharing']);
const USER_BASH_POLICIES = new Set(['observe', 'block', 'readonly-block']);
const ADVISOR_MODES = new Set(['off', 'manual', 'bounded-auto']);
const WORKFLOWS = new Set(['main-only', 'branch-pr']);
const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const LAYER_ORDER = ['user', 'host', 'project', 'session'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  }
  return value;
}

function normalizeRequiredWorkflow(entry) {
  if (typeof entry === 'string') {
    const v = entry.trim();
    return v ? { key: v, label: v, requiredJobs: [] } : null;
  }
  if (!isPlainObject(entry)) return null;
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null;
  const wfPath = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  const workflowId = Number.isSafeInteger(entry.workflowId) ? entry.workflowId : null;
  if (!name && !wfPath && workflowId === null) return null;
  if (entry.requiredJobs !== undefined
    && (!Array.isArray(entry.requiredJobs) || entry.requiredJobs.some((j) => typeof j !== 'string' || !j.trim()))) {
    return null;
  }
  const label = name || wfPath || String(workflowId);
  const key = workflowId !== null ? `id:${workflowId}` : wfPath ? `path:${wfPath}` : `name:${name}`;
  return { key, label, requiredJobs: entry.requiredJobs ? [...new Set(entry.requiredJobs.map((j) => j.trim()))] : [] };
}

function validMatchablePathRule(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const clean = rule.trim().replaceAll('\\', '/');
  if (clean === '.' || clean === '..') return false;
  if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return false;
  if (/[*?[\]{}]/.test(clean)) return false;
  return !clean.split('/').includes('..');
}

function validateSection(layer, data, errors, addPath) {
  if (!isPlainObject(data)) {
    errors.push({ layer, path: addPath, code: 'invalid-config-root', message: 'configuration layer must be a JSON object' });
    return;
  }
  for (const key of Object.keys(data)) {
    if (!TOP_KEYS.has(key)) {
      errors.push({ layer, path: addPath, code: 'unknown-config-key', message: `unknown top-level config key: ${key}` });
    }
  }
  if (data.git !== undefined) {
    if (!isPlainObject(data.git)) errors.push({ layer, path: 'git', code: 'invalid-type', message: 'git must be an object' });
    else {
      for (const k of Object.keys(data.git)) if (!GIT_KEYS.has(k)) errors.push({ layer, path: `git.${k}`, code: 'unknown-config-key', message: `unknown git config key: ${k}` });
      if (data.git.workflow !== undefined && !WORKFLOWS.has(data.git.workflow)) errors.push({ layer, path: 'git.workflow', code: 'invalid-enum', message: 'git.workflow must be main-only or branch-pr' });
      for (const key of ['baseBranch', 'remote']) {
        if (data.git[key] !== undefined && (typeof data.git[key] !== 'string' || !IDENT_RE.test(data.git[key]) || data.git[key].includes('..') || data.git[key].includes('//'))) {
          errors.push({ layer, path: `git.${key}`, code: 'invalid-identifier', message: `invalid git.${key}` });
        }
      }
      if (data.git.writerPolicy !== undefined && data.git.writerPolicy !== null && !['local', 'none'].includes(data.git.writerPolicy)) {
        errors.push({ layer, path: 'git.writerPolicy', code: 'invalid-enum', message: 'git.writerPolicy must be local or none' });
      }
      const workflow = data.git.workflow;
      const baseBranch = data.git.baseBranch;
      if (workflow === 'main-only' && baseBranch !== undefined && baseBranch !== 'main') {
        errors.push({ layer, path: 'git.baseBranch', code: 'invalid-policy', message: 'main-only must target main' });
      }
    }
  }
  if (data.verification !== undefined) {
    if (!isPlainObject(data.verification)) errors.push({ layer, path: 'verification', code: 'invalid-type', message: 'verification must be an object' });
    else {
      for (const k of Object.keys(data.verification)) if (!VERIFICATION_KEYS.has(k)) errors.push({ layer, path: `verification.${k}`, code: 'unknown-config-key', message: `unknown verification config key: ${k}` });
      const wf = data.verification.requiredWorkflows;
      if (wf !== undefined && (!Array.isArray(wf) || wf.length === 0 || wf.some((entry) => !normalizeRequiredWorkflow(entry)))) {
        errors.push({ layer, path: 'verification.requiredWorkflows', code: 'invalid-shape', message: 'verification.requiredWorkflows must be a non-empty list of workflow names/objects' });
      }
      const lc = data.verification.requiredLocalChecks;
      if (lc !== undefined && (!Array.isArray(lc) || lc.some((v) => !isPlainObject(v) || typeof v.component !== 'string' || !v.component.trim() || typeof v.category !== 'string' || !v.category.trim()))) {
        errors.push({ layer, path: 'verification.requiredLocalChecks', code: 'invalid-shape', message: 'verification.requiredLocalChecks entries need non-empty component and category' });
      }
    }
  }
  if (data.hooks !== undefined) {
    if (!isPlainObject(data.hooks)) errors.push({ layer, path: 'hooks', code: 'invalid-type', message: 'hooks must be an object' });
    else {
      for (const k of Object.keys(data.hooks)) if (!HOOKS_KEYS.has(k)) errors.push({ layer, path: `hooks.${k}`, code: 'unknown-config-key', message: `unknown hooks config key: ${k}` });
      const rules = data.hooks.protectedPaths;
      if (rules !== undefined && (!Array.isArray(rules) || rules.some((rule) => !validMatchablePathRule(rule)))) {
        errors.push({ layer, path: 'hooks.protectedPaths', code: 'invalid-shape', message: 'hooks.protectedPaths must be an array of matchable relative paths' });
      }
      if (data.hooks.userBashPolicy !== undefined && !USER_BASH_POLICIES.has(data.hooks.userBashPolicy)) {
        errors.push({ layer, path: 'hooks.userBashPolicy', code: 'invalid-enum', message: 'hooks.userBashPolicy must be observe|block|readonly-block' });
      }
    }
  }
  if (data.issueIndex !== undefined && data.issueIndex !== null) {
    if (!isPlainObject(data.issueIndex)) errors.push({ layer, path: 'issueIndex', code: 'invalid-type', message: 'issueIndex must be an object or null' });
  }
  if (data.security !== undefined) {
    if (!isPlainObject(data.security)) errors.push({ layer, path: 'security', code: 'invalid-type', message: 'security must be an object' });
    else {
      for (const k of Object.keys(data.security)) if (!SECURITY_KEYS.has(k)) errors.push({ layer, path: `security.${k}`, code: 'unknown-config-key', message: `unknown security config key: ${k}` });
      if (data.security.externalConnectors !== undefined && typeof data.security.externalConnectors !== 'string') errors.push({ layer, path: 'security.externalConnectors', code: 'invalid-type', message: 'externalConnectors must be a string' });
      if (data.security.paidAdvisor !== undefined && typeof data.security.paidAdvisor !== 'string') errors.push({ layer, path: 'security.paidAdvisor', code: 'invalid-type', message: 'paidAdvisor must be a string' });
      if (data.security.externalDataSharing !== undefined && typeof data.security.externalDataSharing !== 'boolean') errors.push({ layer, path: 'security.externalDataSharing', code: 'invalid-type', message: 'externalDataSharing must be a boolean' });
      if (data.security.bridgeEnvironment !== undefined && typeof data.security.bridgeEnvironment !== 'string') errors.push({ layer, path: 'security.bridgeEnvironment', code: 'invalid-type', message: 'bridgeEnvironment must be a string' });
      if (data.security.bridgeLoopbackOnly !== undefined && typeof data.security.bridgeLoopbackOnly !== 'boolean') errors.push({ layer, path: 'security.bridgeLoopbackOnly', code: 'invalid-type', message: 'bridgeLoopbackOnly must be a boolean' });
    }
  }
  if (data.advisor !== undefined) {
    if (!isPlainObject(data.advisor)) errors.push({ layer, path: 'advisor', code: 'invalid-type', message: 'advisor must be an object' });
    else {
      for (const k of Object.keys(data.advisor)) if (!ADVISOR_KEYS.has(k)) errors.push({ layer, path: `advisor.${k}`, code: 'unknown-config-key', message: `unknown advisor config key: ${k}` });
      if (data.advisor.mode !== undefined && !ADVISOR_MODES.has(data.advisor.mode)) errors.push({ layer, path: 'advisor.mode', code: 'invalid-enum', message: 'advisor.mode must be off|manual|bounded-auto' });
      if (data.advisor.proactive !== undefined && typeof data.advisor.proactive !== 'boolean') errors.push({ layer, path: 'advisor.proactive', code: 'invalid-type', message: 'advisor.proactive must be a boolean' });
      if (data.advisor.externalSharing !== undefined && typeof data.advisor.externalSharing !== 'boolean') errors.push({ layer, path: 'advisor.externalSharing', code: 'invalid-type', message: 'advisor.externalSharing must be a boolean' });
    }
  }
}

/**
 * Pure layered resolution. Each layer is { name, path?, data }. Returns a fail-closed verdict.
 */
export function resolveEffectiveConfig({ layers = [] } = {}) {
  const ordered = [];
  for (const name of LAYER_ORDER) {
    const matches = layers.filter((layer) => layer && layer.name === name);
    for (const layer of matches) ordered.push(layer);
  }
  const errors = [];
  for (const layer of layers) {
    if (!layer || !LAYER_ORDER.includes(layer.name)) {
      errors.push({ layer: layer?.name || 'unknown', path: layer?.path || '', code: 'invalid-layer', message: 'unsupported config layer' });
      continue;
    }
    validateSection(layer.name, layer.data, errors, layer.path || layer.name);
  }
  if (errors.length > 0) {
    return {
      schema: CONFIG_SCHEMA_VERSION,
      ok: false,
      status: 'INVALID',
      config: null,
      provenance: {},
      conflicts: [],
      errors,
      enforcedPolicy: clone(ENFORCED_SECURITY),
      sources: ordered.map((l) => ({ layer: l.name, path: l.path || null, present: true })),
    };
  }

  const provenance = {};
  const conflicts = [];
  const setProv = (key, value, sourceLayer, sourcePath) => {
    provenance[key] = { value: clone(value), sources: [{ layer: sourceLayer, path: sourcePath || null }] };
  };

  const effective = {
    git: {
      workflow: CONFIG_DEFAULTS.git.workflow,
      baseBranch: CONFIG_DEFAULTS.git.baseBranch,
      remote: CONFIG_DEFAULTS.git.remote,
      writerPolicy: null,
    },
    verification: {
      requiredWorkflows: [],
      requiredLocalChecks: [],
    },
    hooks: {
      protectedPaths: [...ENFORCED_PROTECTED_PATHS],
      userBashPolicy: CONFIG_DEFAULTS.hooks.userBashPolicy,
    },
    issueIndex: null,
    security: clone(ENFORCED_SECURITY),
    advisor: clone(CONFIG_DEFAULTS.advisor),
  };
  for (const key of ['workflow', 'baseBranch', 'remote', 'writerPolicy']) {
    setProv(`git.${key}`, CONFIG_DEFAULTS.git[key], 'default', null);
  }
  setProv('verification.requiredWorkflows', [], 'default', null);
  setProv('verification.requiredLocalChecks', [], 'default', null);
  setProv('hooks.protectedPaths', [...ENFORCED_PROTECTED_PATHS], 'enforced', null);
  setProv('hooks.userBashPolicy', 'observe', 'default', null);
  setProv('issueIndex', null, 'default', null);
  for (const key of Object.keys(ENFORCED_SECURITY)) setProv(`security.${key}`, ENFORCED_SECURITY[key], 'enforced', null);
  for (const key of Object.keys(CONFIG_DEFAULTS.advisor)) setProv(`advisor.${key}`, CONFIG_DEFAULTS.advisor[key], 'default', null);

  let explicitWriterPolicy = false;
  for (const layer of ordered) {
    const data = layer.data || {};
    const src = layer.name;
    const srcPath = layer.path || null;
    if (data.git) {
      for (const key of ['workflow', 'baseBranch', 'remote', 'writerPolicy']) {
        if (Object.hasOwn(data.git, key)) {
          // Explicit null writerPolicy means "derive from workflow", matching the default.
          if (key === 'writerPolicy' && data.git[key] === null) continue;
          effective.git[key] = data.git[key];
          if (key === 'writerPolicy') explicitWriterPolicy = true;
          setProv(`git.${key}`, data.git[key], src, srcPath);
        }
      }
    }
    if (data.verification) {
      if (Object.hasOwn(data.verification, 'requiredWorkflows')) {
        effective.verification.requiredWorkflows = clone(data.verification.requiredWorkflows);
        setProv('verification.requiredWorkflows', data.verification.requiredWorkflows, src, srcPath);
      }
      if (Object.hasOwn(data.verification, 'requiredLocalChecks')) {
        effective.verification.requiredLocalChecks = clone(data.verification.requiredLocalChecks);
        setProv('verification.requiredLocalChecks', data.verification.requiredLocalChecks, src, srcPath);
      }
    }
    if (data.hooks) {
      if (Object.hasOwn(data.hooks, 'protectedPaths')) {
        const before = new Set(effective.hooks.protectedPaths);
        for (const rule of data.hooks.protectedPaths) {
          if (!before.has(rule)) {
            before.add(rule);
            effective.hooks.protectedPaths.push(rule);
          }
        }
        const prov = provenance['hooks.protectedPaths'];
        prov.value = [...effective.hooks.protectedPaths];
        if (!prov.sources.some((s) => s.layer === src)) prov.sources.push({ layer: src, path: srcPath });
      }
      if (Object.hasOwn(data.hooks, 'userBashPolicy')) {
        effective.hooks.userBashPolicy = data.hooks.userBashPolicy;
        setProv('hooks.userBashPolicy', data.hooks.userBashPolicy, src, srcPath);
      }
    }
    if (Object.hasOwn(data, 'issueIndex')) {
      effective.issueIndex = clone(data.issueIndex);
      setProv('issueIndex', data.issueIndex, src, srcPath);
    }
    if (data.security) {
      for (const [key, attempted] of Object.entries(data.security)) {
        const enforced = ENFORCED_SECURITY[key];
        if (attempted !== enforced) {
          conflicts.push({
            key: `security.${key}`,
            layer: src,
            path: srcPath,
            attempted: clone(attempted),
            enforced: clone(enforced),
            reason: 'policy-cannot-widen',
          });
        }
        effective.security[key] = enforced;
      }
    }
    if (data.advisor) {
      for (const key of ['mode', 'proactive']) {
        if (Object.hasOwn(data.advisor, key)) {
          effective.advisor[key] = data.advisor[key];
          setProv(`advisor.${key}`, data.advisor[key], src, srcPath);
        }
      }
      if (Object.hasOwn(data.advisor, 'externalSharing')) {
        if (data.advisor.externalSharing !== false) {
          conflicts.push({
            key: 'advisor.externalSharing',
            layer: src,
            path: srcPath,
            attempted: data.advisor.externalSharing,
            enforced: false,
            reason: 'policy-cannot-widen',
          });
        }
        effective.advisor.externalSharing = false;
      }
    }
  }

  if (!explicitWriterPolicy) {
    effective.git.writerPolicy = effective.git.workflow === 'main-only' ? 'local' : 'none';
    setProv('git.writerPolicy', effective.git.writerPolicy, 'derived', null);
  }
  if (effective.git.workflow === 'main-only' && effective.git.baseBranch !== 'main') {
    return {
      schema: CONFIG_SCHEMA_VERSION,
      ok: false,
      status: 'INVALID',
      config: null,
      provenance: {},
      conflicts,
      errors: [{ layer: 'resolved', path: 'git.baseBranch', code: 'invalid-policy', message: 'main-only must target main' }],
      enforcedPolicy: clone(ENFORCED_SECURITY),
      sources: ordered.map((l) => ({ layer: l.name, path: l.path || null, present: true })),
    };
  }

  return {
    schema: CONFIG_SCHEMA_VERSION,
    ok: true,
    status: 'OK',
    config: effective,
    provenance,
    conflicts,
    errors: [],
    enforcedPolicy: clone(ENFORCED_SECURITY),
    sources: ordered.map((l) => ({ layer: l.name, path: l.path || null, present: true })),
  };
}

/**
 * Load layers from disk: optional explicit user/host/session configs + repo project config.
 * Missing project config is not an error; malformed or unreadable config fails closed.
 */
export async function loadEffectiveConfigAsync({
  repoRoot = null,
  userConfigPath = null,
  hostConfigPath = null,
  hostConfig = null,
  sessionConfig = null,
  cliOverrides = null,
} = {}) {
  const layers = [];
  const loadFileLayer = async (name, filePath) => {
    if (!filePath) return;
    const abs = path.resolve(filePath);
    try {
      const raw = await fs.readFile(abs, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        layers.push({ name, path: abs, data: null });
        return { layer: name, path: abs, code: 'invalid-json', message: error.message };
      }
      layers.push({ name, path: abs, data: parsed });
      return null;
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      return { layer: name, path: abs, code: 'config-unreadable', message: error.message };
    }
  };
  const loadErrors = [];
  const pushLoadError = (err) => { if (err) loadErrors.push(err); };
  if (userConfigPath) pushLoadError(await loadFileLayer('user', userConfigPath));
  if (hostConfigPath) pushLoadError(await loadFileLayer('host', hostConfigPath));
  else if (hostConfig !== null) layers.push({ name: 'host', path: null, data: hostConfig });
  if (repoRoot) {
    const projectPath = path.join(path.resolve(repoRoot), 'deepstack.config.json');
    pushLoadError(await loadFileLayer('project', projectPath));
  }
  if (sessionConfig !== null) layers.push({ name: 'session', path: null, data: sessionConfig });
  if (cliOverrides !== null) layers.push({ name: 'session', path: null, data: cliOverrides });

  if (loadErrors.some((e) => e.code === 'invalid-json')) {
    return {
      schema: CONFIG_SCHEMA_VERSION,
      ok: false,
      status: 'INVALID',
      config: null,
      provenance: {},
      conflicts: [],
      errors: loadErrors.filter((e) => e.code === 'invalid-json'),
      enforcedPolicy: clone(ENFORCED_SECURITY),
      sources: layers.map((l) => ({ layer: l.name, path: l.path || null, present: true })),
    };
  }
  const resolved = resolveEffectiveConfig({ layers });
  if (loadErrors.length > 0) {
    return {
      ...resolved,
      ok: false,
      status: 'INVALID',
      config: null,
      errors: [...loadErrors, ...resolved.errors],
    };
  }
  return resolved;
}
