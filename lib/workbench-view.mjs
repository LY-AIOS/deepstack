/**
 * Workbench V2 shared normalized view (v0.3.15 R3).
 *
 * Pure functions: raw host/snapshot/controller inputs -> one normalized local/remote view model.
 * - Web workbench and terminal renderer consume the same normalized object, so the same
 *   fixture yields identical semantic values in both surfaces.
 * - Never upgrades evidence, never turns stale/disconnected cached data into live state,
 *   never fabricates metrics: missing measurements stay null (rendered as "—"/UNKNOWN).
 */

export const WORKBENCH_TABS = ['overview', 'tasks', 'collaboration', 'quality', 'insights'];
export const WORKBENCH_VIEW_SCHEMA = 2;
export const WORKBENCH_STATUSES = ['PASS', 'FAIL', 'UNKNOWN', 'NOT_RUN', 'BLOCKED', 'NOT_QUALIFIED', 'STALE', 'REJECTED', 'UNSUPPORTED'];
export const COMMAND_KINDS_VIEW = ['propose', 'message', 'pause', 'resume', 'stop', 'retry', 'takeover'];

function isObj(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function strOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function intOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function statusOr(value, fallback = 'UNKNOWN') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function normalizeConnectionStatus(value) {
  if (value === 'CONNECTED' || value === 'STALE') return value;
  if (value === 'DISCONNECTED') return 'DISCONNECTED';
  return 'UNKNOWN';
}

function normalizeCapabilities(raw) {
  const out = {};
  for (const kind of COMMAND_KINDS_VIEW) {
    const entry = isObj(raw) ? raw[kind] : null;
    if (entry === true || (isObj(entry) && entry.supported === true)) {
      out[kind] = { supported: true, reason: null };
    } else {
      out[kind] = {
        supported: false,
        reason: isObj(entry) && typeof entry.reason === 'string' && entry.reason
          ? entry.reason
          : 'capability-unavailable',
      };
    }
  }
  return out;
}

function normalizeReceipt(receipt) {
  if (!isObj(receipt)) return null;
  const state = RECEIPT_STATE_SET.has(receipt.state) ? receipt.state : 'unknown';
  const history = Array.isArray(receipt.history)
    ? receipt.history.filter(isObj).map((entry) => ({
      state: RECEIPT_STATE_SET.has(entry.state) ? entry.state : 'unknown',
      at: strOrNull(entry.at),
      reason: strOrNull(entry.reason),
    }))
    : [];
  const stages = isObj(receipt.stages) ? receipt.stages : {};
  const target = isObj(receipt.target) ? receipt.target : {};
  return {
    commandId: strOrNull(receipt.commandId),
    kind: typeof receipt.kind === 'string' ? receipt.kind : null,
    state,
    reason: strOrNull(receipt.reason),
    target: {
      taskId: strOrNull(target.taskId),
      attempt: intOrNull(target.attempt),
      projectId: strOrNull(target.projectId),
    },
    stages: {
      submitted: typeof stages.submittedAt === 'string' || state !== 'rejected' || history.length > 0,
      submittedAt: strOrNull(stages.submittedAt),
      acceptedAt: strOrNull(stages.acceptedAt),
      deliveredAt: strOrNull(stages.deliveredAt),
      effectedAt: strOrNull(stages.effectedAt),
      accepted: typeof stages.acceptedAt === 'string',
      delivered: typeof stages.deliveredAt === 'string',
      effected: typeof stages.effectedAt === 'string',
    },
    unknown: state === 'unknown',
    history,
    reconcileAttempts: intOrNull(receipt.reconcileAttempts) ?? 0,
    updatedAt: strOrNull(receipt.updatedAt),
  };
}

const RECEIPT_STATE_SET = new Set(['proposed', 'accepted', 'delivered', 'effected', 'rejected', 'unknown', 'unsupported']);
const CHECK_STATUSES = new Set(['PASS', 'FAIL', 'UNKNOWN', 'NOT_RUN', 'BLOCKED', 'STALE', 'NOT_QUALIFIED']);

function normalizeCheckStatus(value, fallback = 'NOT_RUN') {
  return typeof value === 'string' && CHECK_STATUSES.has(value) ? value : fallback;
}

function normalizeCheckList(qualityInput, verification) {
  const q = isObj(qualityInput) ? qualityInput : {};
  const unit = normalizeCheckStatus(q.unitTest?.status ?? q.unit, 'NOT_RUN');
  const integration = normalizeCheckStatus(q.integrationTest?.status ?? q.integration, 'NOT_RUN');
  const v = isObj(verification) ? verification : {};
  const ciRecord = isObj(v.ciRecord) ? v.ciRecord : {};
  const reviewRecord = isObj(v.reviewRecord) ? v.reviewRecord : null;
  const ciRaw = q.ci?.rawStatus ?? ciRecord.rawStatus ?? v.ciRawStatus ?? null;
  const ciEffective = q.ci?.effectiveStatus ?? v.ci ?? ciRecord.status ?? 'UNKNOWN';
  const ciBinding = q.ci?.binding ?? v.ciBinding ?? ciRecord.binding ?? 'unknown';
  const reviewRaw = q.review?.rawStatus ?? reviewRecord?.rawStatus ?? reviewRecord?.status ?? v.reviewRawStatus ?? null;
  const reviewEffective = q.review?.effectiveStatus ?? v.review ?? reviewRecord?.status ?? 'UNKNOWN';
  const reviewBinding = q.review?.binding ?? v.reviewBinding ?? reviewRecord?.binding ?? 'unknown';
  const acceptance = normalizeCheckStatus(q.acceptance ?? v.formalAcceptance, 'NOT_QUALIFIED');
  const checks = [
    { id: 'unit-tests', status: unit, rawStatus: unit, binding: 'local', detail: null },
    { id: 'integration-tests', status: integration, rawStatus: integration, binding: 'local', detail: null },
    {
      id: 'ci',
      status: normalizeCheckStatus(ciEffective, 'UNKNOWN'),
      rawStatus: typeof ciRaw === 'string' ? ciRaw : null,
      binding: typeof ciBinding === 'string' ? ciBinding : 'unknown',
      detail: {
        commitSha: strOrNull(ciRecord.commitSha ?? q.ci?.commitSha),
        runId: ciRecord.runId ?? q.ci?.runId ?? null,
        candidateTree: strOrNull(ciRecord.candidateTree ?? ciRecord.candidateTreeSha ?? q.ci?.candidateTree),
        url: strOrNull(ciRecord.url ?? q.ci?.url),
      },
    },
    {
      id: 'review',
      status: normalizeCheckStatus(reviewEffective, 'UNKNOWN'),
      rawStatus: typeof reviewRaw === 'string' ? reviewRaw : null,
      binding: typeof reviewBinding === 'string' ? reviewBinding : 'unknown',
      detail: {
        reviewer: strOrNull(reviewRecord?.reviewerClientId ?? q.review?.reviewer),
        host: strOrNull(reviewRecord?.reviewerHostId ?? q.review?.host),
        candidateTree: strOrNull(reviewRecord?.candidateTree ?? q.review?.candidateTree),
        grade: strOrNull(reviewRecord?.evidenceGrade ?? q.review?.grade),
        identityTrust: strOrNull(reviewRecord?.identityTrust ?? q.review?.identityTrust),
      },
    },
    { id: 'formal-acceptance', status: acceptance, rawStatus: acceptance, binding: 'authority', detail: null },
  ];
  return { checks, ciRaw, ciEffective, reviewRaw, reviewEffective };
}

function buildEvidenceStatus({ envelope, verification, quality, evidence }) {
  const env = isObj(envelope) ? envelope : {};
  const verdict = isObj(verification?.normalizedVerdict) ? verification.normalizedVerdict : {};
  const candidateHead = strOrNull(env.candidateHead) ?? strOrNull(verification?.candidateHead);
  const candidateTree = strOrNull(env.candidateTree) ?? strOrNull(verification?.candidateTree);
  const attempt = intOrNull(env.attempt);
  const { checks, ciRaw, ciEffective } = normalizeCheckList(quality, verification);
  const ciCheck = checks.find((c) => c.id === 'ci');
  const reviewCheck = checks.find((c) => c.id === 'review');
  const evidenceTreeCandidates = [];
  if (ciCheck?.detail?.candidateTree) evidenceTreeCandidates.push(ciCheck.detail.candidateTree);
  if (reviewCheck?.detail?.candidateTree) evidenceTreeCandidates.push(reviewCheck.detail.candidateTree);
  if (isObj(evidence) && typeof evidence.tree === 'string') evidenceTreeCandidates.push(evidence.tree);
  let evidenceTree = null;
  let treeMismatch = false;
  for (const tree of evidenceTreeCandidates) {
    if (candidateTree && tree !== candidateTree) {
      treeMismatch = true;
      evidenceTree = tree;
      break;
    }
  }
  // Any evidence check that is not bound to the current task/attempt/candidate (or whose
  // recorded tree conflicts) must never surface as a current PASS, even if an upstream
  // projection already marked its effective status PASS.
  const evidenceTreeBad = Boolean(candidateTree && isObj(evidence) && typeof evidence.tree === 'string' && evidence.tree !== candidateTree);
  let unboundEvidencePass = false;
  for (const check of checks) {
    if (check.id !== 'ci' && check.id !== 'review') continue;
    const checkTree = check.detail?.candidateTree;
    const checkTreeBad = Boolean(evidenceTreeBad || (candidateTree && checkTree && checkTree !== candidateTree));
    const unbound = check.binding !== 'bound';
    if (unbound && (check.status === 'PASS' || check.rawStatus === 'PASS')) unboundEvidencePass = true;
    if (checkTreeBad || (unbound && (check.status === 'PASS' || check.rawStatus === 'PASS'))) {
      if (check.status === 'PASS') check.status = 'UNKNOWN';
    }
  }
  const rawPass = ciRaw === 'PASS' || ciCheck?.rawStatus === 'PASS';
  const effectiveNotPass = ciCheck?.status !== 'PASS';
  const rawPassEffectiveUnknown = rawPass && effectiveNotPass;
  const bindingStale = ['stale-task', 'stale-candidate', 'stale-attempt', 'stale-tree', 'unverified', 'unverified-task', 'unverified-candidate', 'unverified-attempt', 'unverified-tree', 'unbound-external'].includes(ciCheck?.binding)
    || ['stale-task', 'stale-candidate', 'stale-attempt', 'stale-tree', 'unverified', 'unverified-task', 'unverified-candidate', 'unverified-attempt', 'unverified-tree'].includes(reviewCheck?.binding);
  const detected = Boolean(treeMismatch || rawPassEffectiveUnknown || unboundEvidencePass || (verdict.ciStatus && verdict.ciStatus !== 'PASS' && rawPass) || bindingStale);
  const mismatch = {
    detected,
    currentTree: candidateTree,
    evidenceTree,
    rawStatus: rawPass ? 'PASS' : (ciCheck?.rawStatus || null),
    effectiveStatus: ciCheck?.status || 'UNKNOWN',
    binding: ciCheck?.binding || 'unknown',
    reasons: [
      ...(treeMismatch ? ['candidate-tree-mismatch'] : []),
      ...(rawPassEffectiveUnknown && !treeMismatch ? ['raw-pass-not-bound'] : []),
      ...(unboundEvidencePass && !treeMismatch && !rawPassEffectiveUnknown ? ['evidence-binding-not-current'] : []),
      ...(bindingStale && !unboundEvidencePass && !treeMismatch && !rawPassEffectiveUnknown ? ['evidence-binding-not-current'] : []),
    ],
  };
  const warnings = [];
  if (detected) warnings.push('evidence-mismatch');
  if ((rawPassEffectiveUnknown || unboundEvidencePass) && !treeMismatch) warnings.push('historical-ci-pass-not-current');
  if (ciCheck && ciCheck.status === 'UNKNOWN') warnings.push('ci-not-run');
  if (reviewCheck && ['NOT_RUN', 'UNKNOWN'].includes(reviewCheck.status)) warnings.push('review-not-complete');
  if (reviewCheck?.detail?.identityTrust === 'caller-declared') warnings.push('review-identity-caller-declared');
  return {
    candidate: {
      head: candidateHead,
      tree: candidateTree,
      attempt,
      taskId: strOrNull(env.taskId) ?? strOrNull(verification?.taskId),
      formed: Boolean(candidateHead || candidateTree),
      shaValid: typeof candidateHead === 'string' && /^[0-9a-f]{40}$/.test(candidateHead),
      treeValid: typeof candidateTree === 'string' && /^[0-9a-f]{40}$/.test(candidateTree),
    },
    checks,
    warnings,
    mismatch,
    formalAcceptance: checks.find((c) => c.id === 'formal-acceptance')?.status || 'NOT_QUALIFIED',
  };
}

function stageStates(envelope, evidenceStatus) {
  const env = isObj(envelope) ? envelope : {};
  const status = String(env.status || '').toLowerCase();
  const dispatched = Boolean(env.taskId || status);
  const active = ['dispatched', 'claimed', 'resumed', 'active'].includes(status);
  const terminal = status === 'terminal';
  const verified = terminal && evidenceStatus && evidenceStatus.mismatch.detected === false
    && evidenceStatus.checks.some((c) => c.id === 'ci' && c.status === 'PASS');
  const reviewed = terminal && evidenceStatus && evidenceStatus.mismatch.detected === false
    && evidenceStatus.checks.some((c) => c.id === 'review' && c.status === 'PASS');
  const accepted = evidenceStatus?.formalAcceptance === 'PASS';
  return {
    goal: dispatched ? 'done' : 'pending',
    execution: active ? 'active' : (terminal || dispatched ? 'done' : 'pending'),
    verification: verified ? 'done' : (terminal ? (evidenceStatus?.mismatch?.detected ? 'blocked' : 'pending') : 'pending'),
    review: reviewed ? 'done' : 'pending',
    acceptance: accepted ? 'done' : 'pending',
  };
}

function buildAttention(envelope, evidenceStatus, advisor, recovery) {
  const attention = [];
  if (evidenceStatus?.mismatch?.detected) {
    attention.push({ code: 'evidence-mismatch', tone: 'warn' });
  }
  const ci = evidenceStatus?.checks?.find((c) => c.id === 'ci');
  if (ci && ci.status !== 'PASS') attention.push({ code: 'ci-not-passed', tone: ci.status === 'FAIL' ? 'err' : 'warn' });
  const review = evidenceStatus?.checks?.find((c) => c.id === 'review');
  if (review && review.status !== 'PASS') attention.push({ code: 'review-not-passed', tone: review.status === 'FAIL' ? 'err' : 'warn' });
  if (advisor?.pending?.active) attention.push({ code: 'advisor-waiting', tone: 'info' });
  if (isObj(recovery) && Array.isArray(recovery.problemCodes) && recovery.problemCodes.length) {
    attention.push({ code: 'recovery-problems', tone: 'warn', detail: recovery.problemCodes.slice(0, 20) });
  }
  if (!isObj(envelope) || !envelope.taskId) attention.push({ code: 'no-bound-task', tone: 'info' });
  return attention.slice(0, 4);
}

function normalizeMetrics(input) {
  const ins = isObj(input.insights) ? input.insights : {};
  const perf = isObj(input.performance) ? input.performance : null;
  const advisor = isObj(input.advisor) ? input.advisor : {};
  const tokens = isObj(ins.tokens) ? ins.tokens : ins;
  const pick = (...values) => values.find((v) => typeof v === 'number' && Number.isFinite(v));
  return {
    mainInput: numOrNull(pick(tokens.mainInput, tokens.inputTokens)),
    mainOutput: numOrNull(pick(tokens.mainOutput, tokens.outputTokens)),
    advisorTokens: numOrNull(pick(tokens.advisorTokens, advisor.usage?.totalTokens)),
    totalCost: numOrNull(pick(tokens.totalCost, tokens.cost)),
    cacheHitRate: numOrNull(pick(tokens.cacheHitRate, tokens.cacheHit)),
    runtimeSeconds: numOrNull(pick(ins.runtimeSeconds, tokens.runtimeSeconds)),
    toolCalls: numOrNull(pick(perf?.toolCalls, ins.toolCalls)),
    checkpoint: strOrNull(ins.checkpoint ?? input.recovery?.checkpoint),
    usageSource: strOrNull(ins.usageSource),
    costCurrency: strOrNull(tokens.currency),
  };
}

function normalizeAdvisor(input) {
  const adv = isObj(input.advisor) ? input.advisor : {};
  const pendingRaw = isObj(adv.pending) ? adv.pending : null;
  const waiting = Boolean(pendingRaw && pendingRaw.active === true);
  const history = Array.isArray(adv.history)
    ? adv.history.filter(isObj).slice(-12).map((entry) => ({
      id: strOrNull(entry.id),
      status: statusOr(entry.status, 'PENDING_ADVISOR'),
      question: strOrNull(entry.question),
      recommendation: strOrNull(entry.recommendation),
      createdAt: strOrNull(entry.createdAt),
      taskId: strOrNull(entry.taskId),
      attempt: intOrNull(entry.attempt),
    }))
    : [];
  return {
    mode: statusOr(adv.mode, 'off'),
    owner: strOrNull(adv.v2?.owner ?? adv.owner) ?? 'none',
    model: strOrNull(adv.model),
    engine: strOrNull(adv.v2?.owner ?? adv.owner) === 'native' ? 'native' : (strOrNull(adv.v2?.owner ?? adv.owner) || 'none'),
    trigger: strOrNull(pendingRaw?.trigger ?? adv.trigger),
    intervalSteps: intOrNull(adv.intervalSteps ?? adv.v2?.intervalSteps),
    finalReview: adv.finalReview === true,
    steps: intOrNull(adv.steps ?? adv.v2?.totalSteps),
    callsUsed: intOrNull(adv.callsUsed),
    callsKnown: adv.callsKnown !== false,
    maxCalls: intOrNull(adv.maxCallsPerTask ?? adv.maxCalls),
    contextShare: strOrNull(adv.contextShare),
    pending: {
      active: waiting,
      trigger: strOrNull(pendingRaw?.trigger),
      mode: strOrNull(pendingRaw?.mode) ?? null,
      waitedSeconds: waiting ? numOrNull(pendingRaw?.waitedSeconds) : null,
      since: waiting ? strOrNull(pendingRaw?.since) : null,
      requestId: waiting ? strOrNull(pendingRaw?.requestId) : null,
    },
    lastOutcome: isObj(adv.lastOutcome) ? {
      status: statusOr(adv.lastOutcome.status, 'UNKNOWN'),
      recommendation: strOrNull(adv.lastOutcome.recommendation),
      concerns: Array.isArray(adv.lastOutcome.concerns) ? adv.lastOutcome.concerns.slice(0, 5) : [],
    } : null,
    history,
  };
}

function normalizeSettings(input) {
  const s = isObj(input.settings) ? input.settings : {};
  const connectorsRaw = isObj(s.connectors) ? s.connectors : {};
  const normalizeConnector = (value) => {
    const enabled = value === true || (isObj(value) && value.enabled === true);
    return { enabled, visible: enabled };
  };
  const github = normalizeConnector(connectorsRaw.github);
  const ops = normalizeConnector(connectorsRaw.ops);
  return {
    scope: 'current-user/project/host',
    locale: input.locale === 'en' ? 'en' : 'zh',
    theme: 'host',
    host: {
      id: strOrNull(input.host) ?? 'pi',
      version: strOrNull(input.version),
      role: strOrNull(input.hostRole),
      profile: strOrNull(s.profile),
    },
    model: {
      reference: strOrNull(s.model?.reference ?? input.modelReference),
      advisorModel: strOrNull(s.model?.advisorModel),
      known: Boolean(s.model?.known === true || input.modelReference),
    },
    advisor: {
      mode: statusOr(input.advisor?.mode, 'off'),
      owner: strOrNull(input.advisor?.v2?.owner ?? input.advisor?.owner) || 'none',
      policy: strOrNull(s.advisor?.policy),
    },
    connectors: { github, ops },
    privacy: {
      externalSharing: 'denied-by-default',
      credentialsInClient: false,
      policyRelaxable: false,
      notes: ['external sharing requires scoped authorization; UI cannot widen policy'],
    },
    diagnostics: {
      configSources: Array.isArray(s.configSources) ? s.configSources.slice(0, 10).map((src) => ({
        layer: strOrNull(src?.layer),
        path: strOrNull(src?.path),
        present: src?.present === true,
      })) : [],
      configState: strOrNull(s.configState),
      managedStatus: 'NOT_QUALIFIED',
      build: isObj(s.build) ? { version: strOrNull(s.build.version), manifestSha256: strOrNull(s.build.manifestSha256) } : null,
    },
  };
}

function localTasks(input, settings) {
  const tasksInput = isObj(input.tasks) ? input.tasks : {};
  const bound = Array.isArray(tasksInput.session) ? tasksInput.session : [];
  const local = Array.isArray(tasksInput.local) ? tasksInput.local : [];
  const issues = Array.isArray(tasksInput.issues) ? tasksInput.issues : [];
  const ops = Array.isArray(tasksInput.ops) ? tasksInput.ops : [];
  const mapItem = (item, source) => ({
    id: strOrNull(item?.taskId ?? item?.id),
    title: strOrNull(item?.title),
    status: statusOr(item?.status, 'UNKNOWN'),
    attempt: intOrNull(item?.attempt),
    source,
    bound: item?.bound === true || source === 'session',
    meta: strOrNull(item?.meta),
  });
  const sources = [
    { id: 'session', visible: true, count: bound.length },
    { id: 'local', visible: true, count: local.length },
    { id: 'issues', visible: settings.connectors.github.visible, count: settings.connectors.github.visible ? issues.length : 0 },
    { id: 'ops', visible: settings.connectors.ops.visible, count: settings.connectors.ops.visible ? ops.length : 0 },
  ];
  return {
    sources,
    items: {
      session: bound.map((item) => mapItem(item, 'session')),
      local: local.map((item) => mapItem(item, 'local')),
      issues: settings.connectors.github.visible ? issues.map((item) => mapItem(item, 'issues')) : [],
      ops: settings.connectors.ops.visible ? ops.map((item) => mapItem(item, 'ops')) : [],
    },
  };
}

function remoteView(input, settings, receipts) {
  const controller = isObj(input.controller) ? input.controller : {};
  const provider = isObj(controller.provider) ? controller.provider : {};
  const connectionStatusRaw = normalizeConnectionStatus(provider.status);
  const configured = controller.configured === true || Boolean(controller.identity && (controller.identity.role === 'Controller'));
  const status = configured ? connectionStatusRaw : 'DISCONNECTED';
  const fresh = status === 'CONNECTED';
  const identity = configured && isObj(controller.identity) && controller.identity.role === 'Controller'
    ? {
      role: 'Controller',
      clientId: strOrNull(controller.identity.clientId),
      hostId: strOrNull(controller.identity.hostId),
    }
    : { role: null, clientId: null, hostId: null };
  const capabilities = normalizeCapabilities(controller.capabilities);
  const remoteData = isObj(input.remoteData) ? input.remoteData : {};
  const lastSyncAt = strOrNull(provider.lastSyncAt ?? controller.capturedAt ?? remoteData.lastSyncAt);
  const connection = {
    status,
    configured,
    fresh,
    stale: !fresh,
    lastSyncAt,
    providerId: strOrNull(provider.id) ?? 'none',
    providerKind: strOrNull(provider.kind) ?? 'none',
    source: strOrNull(provider.source),
    environment: strOrNull(provider.environment ?? input.remote?.environment),
    reason: strOrNull(provider.reason),
    connectionRef: strOrNull(provider.connectionRef ?? controller.connectionRef),
  };

  // Stale/disconnected: never project cached states as live. Keep only explicit UNKNOWN plus
  // historical markings for evidence, and expose no writes.
  if (!fresh) {
    const staleSnapshot = isObj(remoteData) ? remoteData : {};
    const cachedProjects = Array.isArray(staleSnapshot.projects) ? staleSnapshot.projects : [];
    return {
      connection,
      identity,
      capabilities: normalizeCapabilities({}),
      declaredCapabilities: capabilities,
      overview: {
        counts: { running: null, intervention: null, queued: null, review: null },
        projects: cachedProjects.map((p) => ({
          id: strOrNull(p?.id), name: strOrNull(p?.name), host: strOrNull(p?.host),
          status: 'UNKNOWN', stale: true, attempt: intOrNull(p?.attempt),
        })),
        attention: [{ code: 'connection-not-connected', tone: 'warn' }],
        updatedAt: null,
      },
      tasks: { items: [], filters: ['all', 'running', 'blocked', 'queued'], stale: true },
      collaboration: {
        writer: 'UNKNOWN', worker: null,
        interventions: [], instructions: [],
        receipts: receipts.map((r) => ({ ...r, stale: true })),
        approvals: [],
      },
      quality: {
        candidate: { head: null, tree: null, attempt: null },
        checks: [
          { id: 'ci', status: 'UNKNOWN', rawStatus: null, binding: 'stale', historical: true },
          { id: 'review', status: 'UNKNOWN', rawStatus: null, binding: 'stale', historical: true },
          { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority' },
        ],
        evidenceWarnings: ['stale-connection'],
        mismatch: { detected: false, currentTree: null, evidenceTree: null, rawStatus: null, effectiveStatus: 'UNKNOWN', binding: 'stale', reasons: [] },
        formalAcceptance: 'NOT_QUALIFIED',
      },
      insights: {
        nodes: [],
        costThisRound: null,
        eventLagMs: null,
        stateSource: 'control-plane',
        note: 'lost-heartbeat-not-stopped',
      },
      currentTask: { taskId: null, status: 'UNKNOWN', attempt: null },
    };
  }

  const projects = Array.isArray(remoteData.projects) ? remoteData.projects : [];
  const tasks = Array.isArray(remoteData.tasks) ? remoteData.tasks : [];
  const countsIn = isObj(remoteData.counts) ? remoteData.counts : {};
  const counts = {
    running: numOrNull(countsIn.running),
    intervention: numOrNull(countsIn.intervention),
    queued: numOrNull(countsIn.queued),
    review: numOrNull(countsIn.review),
  };
  const nodes = Array.isArray(remoteData.nodes) ? remoteData.nodes.map((node) => ({
    id: strOrNull(node?.id), label: strOrNull(node?.label), host: strOrNull(node?.host),
    status: ['ONLINE', 'OFFLINE', 'UNKNOWN'].includes(node?.status) ? node.status : 'UNKNOWN',
    heartbeatSeconds: numOrNull(node?.heartbeatSeconds),
    activity: strOrNull(node?.activity),
  })) : [];
  const tasksMapped = tasks.map((task) => ({
    id: strOrNull(task?.taskId ?? task?.id),
    title: strOrNull(task?.title),
    project: strOrNull(task?.project),
    host: strOrNull(task?.host),
    attempt: intOrNull(task?.attempt),
    status: statusOr(task?.status, 'UNKNOWN'),
    blockReason: strOrNull(task?.blockReason),
    authorization: strOrNull(task?.authorization),
    candidateHead: strOrNull(task?.candidateHead),
    candidateTree: strOrNull(task?.candidateTree),
  }));
  const selectedId = strOrNull(input.selectedTaskId ?? remoteData.selectedTaskId);
  const selected = tasksMapped.find((t) => t.id === selectedId) || tasksMapped.find((t) => t.status === 'BLOCKED') || tasksMapped[0] || null;
  const qualityIn = isObj(remoteData.quality) ? remoteData.quality : {};
  const qCandidateTree = strOrNull(qualityIn.candidateTree ?? selected?.candidateTree);
  const qChecksIn = Array.isArray(qualityIn.checks) ? qualityIn.checks : [];
  const qChecks = qChecksIn.map((chip) => ({
    id: strOrNull(chip?.id), status: normalizeCheckStatus(chip?.status, 'UNKNOWN'),
    rawStatus: strOrNull(chip?.rawStatus), binding: strOrNull(chip?.binding),
    link: strOrNull(chip?.link), detail: strOrNull(chip?.detail),
  }));
  let remoteUnboundPass = false;
  let remoteRawPassNotEffective = false;
  for (const check of qChecks) {
    if (check.id !== 'ci' && check.id !== 'review') continue;
    const unbound = check.binding !== 'bound';
    if (unbound && (check.status === 'PASS' || check.rawStatus === 'PASS')) remoteUnboundPass = true;
    if (check.rawStatus === 'PASS' && check.status !== 'PASS') remoteRawPassNotEffective = true;
    if (unbound && check.status === 'PASS') check.status = 'UNKNOWN';
  }
  const treeMismatchRemote = Boolean(qualityIn.evidenceTree && qCandidateTree && qualityIn.evidenceTree !== qCandidateTree);
  if (treeMismatchRemote) {
    for (const check of qChecks) {
      if ((check.id === 'ci' || check.id === 'review') && check.status === 'PASS') {
        check.status = 'UNKNOWN';
        remoteRawPassNotEffective = true;
      }
    }
  }
  const ciCheck = qChecks.find((c) => c.id === 'ci');
  const reviewCheck = qChecks.find((c) => c.id === 'review');
  const qMismatch = Boolean(remoteUnboundPass || remoteRawPassNotEffective || treeMismatchRemote);
  return {
    connection,
    identity,
    capabilities,
    declaredCapabilities: capabilities,
    overview: {
      counts,
      projects: projects.map((p) => ({
        id: strOrNull(p?.id), name: strOrNull(p?.name), host: strOrNull(p?.host),
        status: statusOr(p?.status, 'UNKNOWN'), stale: false, attempt: intOrNull(p?.attempt),
        note: strOrNull(p?.note),
      })),
      attention: Array.isArray(remoteData.attention) ? remoteData.attention.filter(isObj).map((a) => ({
        code: strOrNull(a.code), tone: strOrNull(a.tone) || 'warn', count: numOrNull(a.count), detail: strOrNull(a.detail),
      })) : [],
      updatedAt: strOrNull(remoteData.updatedAt ?? lastSyncAt),
    },
    tasks: { items: tasksMapped, filters: ['all', 'running', 'blocked', 'queued'], stale: false },
    collaboration: {
      selected,
      writer: strOrNull(selected?.status) === 'BLOCKED' ? strOrNull(remoteData.writer) : strOrNull(remoteData.writer),
      worker: strOrNull(remoteData.worker?.id) ? {
        id: strOrNull(remoteData.worker.id),
        host: strOrNull(remoteData.worker.host),
      } : null,
      interventions: tasksMapped.filter((t) => t.status === 'BLOCKED').map((t) => ({
        taskId: t.id, attempt: t.attempt, project: t.project, reason: t.blockReason,
        authorization: t.authorization, host: t.host,
      })),
      instructions: Array.isArray(remoteData.instructions) ? remoteData.instructions.filter(isObj).slice(-10) : [],
      receipts: receipts,
      approvals: Array.isArray(controller.approvals) ? controller.approvals.filter(isObj).slice(0, 10) : [],
    },
    quality: {
      candidate: { head: strOrNull(qualityIn.candidateHead ?? selected?.candidateHead), tree: qCandidateTree, attempt: intOrNull(qualityIn.attempt ?? selected?.attempt), taskId: strOrNull(qualityIn.taskId ?? selected?.id) },
      checks: qChecks,
      evidenceWarnings: qMismatch ? ['evidence-mismatch'] : [],
      mismatch: {
        detected: qMismatch,
        currentTree: qCandidateTree,
        evidenceTree: strOrNull(qualityIn.evidenceTree),
        rawStatus: ciCheck?.rawStatus || null,
        effectiveStatus: ciCheck?.status || 'UNKNOWN',
        binding: ciCheck?.binding || 'unknown',
        reasons: [
          ...(treeMismatchRemote ? ['candidate-tree-mismatch'] : []),
          ...(remoteUnboundPass ? ['evidence-binding-not-current'] : []),
          ...(remoteRawPassNotEffective ? ['raw-pass-not-bound'] : []),
        ],
      },
      formalAcceptance: (qChecks.find((c) => c.id === 'formal-acceptance')?.status) || 'NOT_QUALIFIED',
      authoritativeLink: strOrNull(qualityIn.link ?? selected?.evidenceLink),
    },
    insights: {
      nodes,
      costThisRound: numOrNull(remoteData.costThisRound),
      eventLagMs: numOrNull(remoteData.eventLagMs),
      stateSource: strOrNull(remoteData.stateSource) || 'control-plane',
      note: 'lost-heartbeat-not-stopped',
    },
    selectedTaskId: selected?.id || null,
  };
}

export function normalizeWorkbenchView(input = {}) {
  const raw = isObj(input) ? input : {};
  const locale = raw.locale === 'en' ? 'en' : 'zh';
  const viewMode = raw.viewMode === 'remote' ? 'remote' : 'local';
  const settings = normalizeSettings(raw);
  const advisor = normalizeAdvisor(raw);
  const evidenceStatus = buildEvidenceStatus({
    envelope: raw.envelope,
    verification: raw.verification,
    quality: raw.quality,
    evidence: raw.evidence,
  });
  const checks = evidenceStatus.checks;
  const ciCheck = checks.find((c) => c.id === 'ci');
  const reviewCheck = checks.find((c) => c.id === 'review');
  const lease = isObj(raw.lease) ? raw.lease : {};
  const envelope = isObj(raw.envelope) ? raw.envelope : {};
  const remote = isObj(raw.remote) ? raw.remote : {};
  const tasks = localTasks(raw, settings);
  const requestedReceipts = Array.isArray(raw.receipts)
    ? raw.receipts
    : (Array.isArray(raw.controller?.receipts) ? raw.controller.receipts : []);
  const receipts = requestedReceipts.map(normalizeReceipt).filter(Boolean).slice(0, 20);
  const remoteSection = remoteView({ ...raw, receipts }, settings, receipts);
  const metrics = normalizeMetrics(raw);
  const attention = buildAttention(envelope, evidenceStatus, advisor, raw.recovery);
  const hostRaw = strOrNull(raw.host) ?? 'pi';
  const hostRole = strOrNull(raw.hostRole) || (hostRaw === 'pi-web' ? 'Pi-Web' : (hostRaw === 'mcode' || hostRaw === 'minimax-code' ? 'MCode CLI' : (hostRaw === 'pi' ? 'Pi-Web' : hostRaw)));
  const currentTask = {
    taskId: strOrNull(envelope.taskId),
    title: strOrNull(raw.taskTitle ?? envelope.title),
    status: statusOr(envelope.status, 'UNKNOWN'),
    attempt: intOrNull(envelope.attempt),
    bound: envelope.taskSessionBound === true,
    source: strOrNull(raw.taskSource) ?? 'session',
  };
  const hostModel = {
    host: hostRole,
    hostId: hostRaw,
    model: strOrNull(raw.modelReference ?? raw.settings?.model?.reference) ?? 'host:model',
    modelKnown: Boolean(raw.modelReference || raw.settings?.model?.known === true),
  };
  const advisorPending = advisor.pending.active;
  const unknownReceipt = receipts.find((r) => r.state === 'unknown') || null;
  const connectionSubtitle = viewMode === 'remote'
    ? (remoteSection.connection.status === 'CONNECTED' ? 'ops-connected' : (remoteSection.connection.configured ? 'ops-disconnected' : 'ops-disconnected'))
    : 'local';
  const mismatch = evidenceStatus.mismatch;
  const remoteMismatch = remoteSection.quality.mismatch;
  return {
    schema: WORKBENCH_VIEW_SCHEMA,
    generatedAt: strOrNull(raw.now ?? raw.capturedAt) ?? new Date().toISOString(),
    version: strOrNull(raw.version),
    locale,
    viewMode,
    tabs: [...WORKBENCH_TABS],
    identity: {
      role: viewMode === 'remote' ? remoteSection.identity.role : 'Local developer',
      localRole: 'Local developer',
      controllerRole: remoteSection.identity.role,
      host: hostRaw,
      hostLabel: hostRole,
      subtitle: connectionSubtitle,
      clientId: strOrNull(raw.sessionId),
      sessionId: strOrNull(raw.sessionId),
      repoRoot: strOrNull(raw.repoRoot),
      mode: statusOr(raw.mode, 'observe'),
      viewMode,
    },
    host: hostModel,
    states: {
      advisorWaiting: advisorPending,
      commandUnknown: Boolean(unknownReceipt),
      stale: viewMode === 'remote' && remoteSection.connection.stale,
      disconnected: viewMode === 'remote' && remoteSection.connection.status !== 'CONNECTED',
      evidenceMismatch: mismatch.detected || remoteMismatch.detected,
      localEvidenceMismatch: mismatch.detected,
      remoteEvidenceMismatch: remoteMismatch.detected,
    },
    local: {
      overview: {
        task: currentTask,
        lease: { status: statusOr(lease.status, 'UNKNOWN'), held: lease.held === true, owner: strOrNull(lease.owner), id: strOrNull(lease.id) },
        hostModel,
        candidate: evidenceStatus.candidate,
        stage: stageStates(envelope, evidenceStatus),
        attention,
        nextAction: attention[0]?.code || null,
      },
      tasks,
      collaboration: { advisor },
      quality: {
        candidate: evidenceStatus.candidate,
        checks,
        warnings: evidenceStatus.warnings,
        mismatch,
        formalAcceptance: evidenceStatus.formalAcceptance,
      },
      insights: {
        metrics,
        toolCalls: metrics.toolCalls,
        checkpoint: metrics.checkpoint,
        usageSource: metrics.usageSource,
        noteKey: 'measured-only',
      },
      settings,
    },
    remote: {
      ...remoteSection,
      settings: {
        ...settings,
        control: {
          providerId: remoteSection.connection.providerId,
          providerKind: remoteSection.connection.providerKind,
          connectionRef: remoteSection.connection.connectionRef,
          role: remoteSection.identity.role,
          capabilities: remoteSection.capabilities,
          writesAllowed: remoteSection.connection.fresh && Boolean(remoteSection.identity.role),
          credentialsStoredInClient: false,
          securityBoundary: 'role-switch-never-elevates; no direct worker shell or credentials',
        },
      },
    },
    receipts,
    unknownReceipt,
    settings,
    semantic: {
      taskId: currentTask.taskId,
      attempt: currentTask.attempt,
      candidateHead: evidenceStatus.candidate.head,
      candidateTree: evidenceStatus.candidate.tree,
      ciRaw: ciCheck?.rawStatus ?? null,
      ciEffective: ciCheck?.status ?? 'UNKNOWN',
      ciBinding: ciCheck?.binding ?? 'unknown',
      reviewRaw: reviewCheck?.rawStatus ?? null,
      reviewEffective: reviewCheck?.status ?? 'UNKNOWN',
      reviewBinding: reviewCheck?.binding ?? 'unknown',
      formalAcceptance: evidenceStatus.formalAcceptance,
      evidenceMismatch: mismatch.detected,
      localRole: 'Local developer',
      controllerRole: remoteSection.identity.role,
      viewMode,
      connectionStatus: remoteSection.connection.status,
      stale: remoteSection.connection.stale,
      advisorWaiting: advisorPending,
      unknownReceiptId: unknownReceipt?.commandId ?? null,
      tools: receipts.map((r) => `${r.kind}:${r.state}`),
      tabs: [...WORKBENCH_TABS],
    },
  };
}

function dash(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function terminalLocaleStrings(locale) {
  if (locale === 'en') {
    return {
      title: 'DeepStack Workbench', local: 'local', remote: 'remote', stale: 'STALE',
      unknown: 'UNKNOWN', notQualified: 'NOT_QUALIFIED', selected: 'Selected', host: 'Host', writer: 'Writer',
      ci: 'CI', review: 'Review', actions: 'Actions', receipts: 'Receipts', proposalNote: 'proposal is not a dispatch',
      reconcile: 'reconcile first', noWorkerShell: 'No direct worker shell or credentials.',
      none: 'none', provider: 'PROVIDER', connection: 'CONNECTION', role: 'ROLE',
      task: 'TASK', attempt: 'ATTEMPT', status: 'STATUS',
    };
  }
  return {
    title: 'DeepStack Workbench', local: '本地', remote: '远程', stale: 'STALE',
    unknown: '未知', notQualified: 'NOT_QUALIFIED', selected: '当前选择', host: '宿主', writer: 'Writer',
    ci: 'CI', review: '评审', actions: '可用操作', receipts: '指令回执', proposalNote: '提案不代表已派发',
    reconcile: '先按相同请求 ID 对账', noWorkerShell: '不得直接调用下位机 Shell 或凭据。',
    none: '无', provider: 'PROVIDER', connection: 'CONNECTION', role: 'ROLE',
    task: 'TASK', attempt: 'ATTEMPT', status: 'STATUS',
  };
}

/**
 * Deterministic terminal semantic renderer (Pi CLI / MCode CLI equivalent, no GUI required).
 * Uses only normalized view fields, so terminal and web agree on every semantic value.
 */
export function renderWorkbenchTerminal(view, { locale } = {}) {
  if (!isObj(view)) return '';
  const L = terminalLocaleStrings(locale || view.locale);
  const lines = [];
  const isRemote = view.viewMode === 'remote';
  const section = isRemote ? view.remote : view.local;
  lines.push(`${L.title} ${view.version || '0.3.15'} [${isRemote ? L.remote : L.local}]`);
  if (isRemote) {
    lines.push(`ROLE: ${view.remote.identity.role || 'UNKNOWN'}   PROVIDER: ${view.remote.connection.providerId}`);
    lines.push(`CONNECTION: ${view.remote.connection.status}${view.remote.connection.stale ? ' (STALE)' : ''}   LAST_SYNC: ${dash(view.remote.connection.lastSyncAt)}`);
    const tasks = Array.isArray(view.remote.tasks.items) ? view.remote.tasks.items : [];
    lines.push(`${L.task.padEnd(12)} ${L.attempt.padEnd(7)} ${L.status}`);
    for (const task of tasks.slice(0, 10)) {
      lines.push(`${String(task.id || '—').padEnd(12)} ${String(dash(task.attempt)).padEnd(7)} ${task.status}`);
    }
    const selected = view.remote.collaboration?.selected;
    if (selected) lines.push(`${L.selected}: ${selected.id} / attempt ${dash(selected.attempt)}`);
    lines.push(`${L.host}: ${selected?.host || view.host.host}  |  ${L.writer}: ${view.remote.collaboration?.writer || L.unknown}`);
    const ci = view.remote.quality.checks.find((c) => c.id === 'ci');
    const review = view.remote.quality.checks.find((c) => c.id === 'review');
    lines.push(`${L.ci}: ${ci?.status || L.unknown}   |  ${L.review}: ${review?.status || L.unknown}   |  ${L.host} acceptance: ${view.remote.quality.formalAcceptance}`);
    if (view.remote.quality.mismatch.detected) {
      lines.push(`EVIDENCE_MISMATCH: current_tree=${dash(view.remote.quality.mismatch.currentTree)} evidence_tree=${dash(view.remote.quality.mismatch.evidenceTree)} raw=${dash(view.remote.quality.mismatch.rawStatus)} effective=UNKNOWN`);
    }
    const caps = Object.entries(view.remote.capabilities).map(([k, v]) => `${k}:${v.supported ? 'yes' : 'no'}`).join(' ');
    lines.push(`CAPABILITIES: ${caps || 'none'}`);
    lines.push(`${L.actions}: ${Object.entries(view.remote.capabilities).filter(([, v]) => v.supported).map(([k]) => k).join(' / ') || L.none}`);
  } else {
    const ov = view.local.overview;
    lines.push(`${L.task}: ${ov.task.taskId || L.none} / attempt ${dash(ov.task.attempt)} / ${ov.task.status}`);
    lines.push(`${L.host}: ${ov.hostModel.host} (${ov.hostModel.model})   Lease: ${ov.lease.status}   Candidate: ${ov.candidate.head || 'not-formed'}`);
    const ci = view.local.quality.checks.find((c) => c.id === 'ci');
    const review = view.local.quality.checks.find((c) => c.id === 'review');
    lines.push(`${L.ci}: ${ci?.status || L.unknown} (raw=${dash(ci?.rawStatus)} binding=${ci?.binding})   |  ${L.review}: ${review?.status || L.unknown} (raw=${dash(review?.rawStatus)} binding=${review?.binding})`);
    lines.push(`Acceptance: ${view.local.quality.formalAcceptance}   Evidence mismatch: ${view.local.quality.mismatch.detected ? 'YES' : 'no'}`);
    const metrics = view.local.insights.metrics;
    lines.push(`Insights: input=${dash(metrics.mainInput)} output=${dash(metrics.mainOutput)} advisorTokens=${dash(metrics.advisorTokens)} cost=${dash(metrics.totalCost)} cache=${dash(metrics.cacheHitRate)} runtime=${dash(metrics.runtimeSeconds)} tools=${dash(metrics.toolCalls)}`);
    const adv = view.local.collaboration.advisor;
    lines.push(`Advisor: mode=${adv.mode} owner=${adv.owner} calls=${dash(adv.callsUsed)}/${dash(adv.maxCalls)} waiting=${adv.pending.active ? 'YES' : 'no'}`);
  }
  const receipts = isRemote ? view.remote.collaboration.receipts : view.receipts;
  if (Array.isArray(receipts) && receipts.length) {
    lines.push(`${L.receipts}:`);
    for (const receipt of receipts.slice(0, 5)) {
      const stages = receipt.stages || {};
      lines.push(`  ${receipt.commandId} ${receipt.kind} state=${receipt.state} submitted=${stages.submitted ? 'yes' : 'no'} accepted=${stages.accepted ? 'yes' : 'no'} delivered=${stages.delivered ? 'yes' : 'no'} effected=${stages.effected ? 'yes' : 'no'} reason=${dash(receipt.reason)}`);
    }
  }
  if (view.states.commandUnknown) lines.push(`! ${L.reconcile}`);
  if (view.states.stale || view.states.disconnected) lines.push(`! ${L.stale}: ${L.reconcile}`);
  lines.push(L.noWorkerShell);
  return lines.join('\n');
}
