/**
 * DeepStack Workbench V2 (Pi-Web right-side panel).
 * Self-contained single-file ES module: zero imports, zero network calls, zero sync I/O.
 * Design baseline: docs/ui/v0315 (fixed version 74b385b6fd51e7bb5dce54941994bf515d2f2125).
 * Shell is persistent; dynamic panels preserve focused controls, drafts and scroll.
 */

const I18N = {
  zh: {
    title: 'DeepStack',
    settings: '设置',
    close: '关闭',
    cancel: '取消',
    refresh: '刷新状态',
    modeLocal: '本地研发',
    modeRemote: '远程指挥',
    tabs: {
      overview: '总览', tasks: '任务', collaboration: '协作', quality: '质量', insights: '洞察',
    },
    footLeft: 'v0.3.15 视觉基准',
    footRight: '不代表实测',
    unknown: '未知',
    none: '—',
    notFormed: '未形成',
    settingsTitle: '设置',
    settingsScope: '作用范围 · 当前用户 / 项目 / 宿主',
    currentTask: '当前研发任务',
    projection: '统一任务与证据状态投影',
    taskAttempt: '任务 / 尝试',
    hostModel: '宿主 / 模型',
    writerLease: 'Writer Lease',
    candidateSha: '候选 SHA',
    stage: '阶段',
    attention: '需要关注',
    viewCurrentTask: '查看当前任务',
    viewQualityEvidence: '查看质量证据',
    stages: { goal: '目标', execution: '执行', verification: '验证', review: '评审', acceptance: '接收' },
    taskCenter: '统一任务中心',
    taskCenterSub: '选择数据来源，不混合各来源状态',
    sources: { session: '当前会话', local: '本地任务', issues: 'Issues', ops: 'OPS' },
    taskSourceNote: '任务来源',
    taskSourceNoteBody: 'GitHub 和 OPS 为可选连接；未启用时隐藏。当前会话的任务不得由最近文件猜测。',
    taskEmpty: '暂无可显示任务',
    taskBound: '当前会话已绑定',
    taskUnbound: '非当前会话绑定',
    running: '执行中',
    pending: '待执行',
    history: '历史',
    advisorTitle: '技术顾问',
    advisorSub: '当前会话 · 单一顾问机制',
    advisorEnabled: '已启用',
    advisorOff: '默认关闭',
    advisorModel: '顾问模型（宿主注册表）',
    advisorParticipation: '参与方式',
    advisorInterval: '审阅间隔 / 最终审阅',
    advisorSteps: '当前步数 / 调用次数',
    advisorContext: '上下文 / 外发',
    advisorLastReview: '最近审阅 · 无实质问题',
    advisorNote: '建议仅供主模型判断；不产生正式评审证据。',
    advisorHistoryBtn: '查看历史及预算',
    advisorHistory: '咨询历史与预算',
    advisorAsk: '手动咨询技术顾问（只读）',
    advisorSend: '发送咨询',
    advisorPlaceholder: '输入要咨询技术顾问的问题…',
    advisorWaitingTitle: 'Advisor · 定期审阅',
    advisorWaiting: '主模型等待',
    advisorEngine: '顾问引擎',
    advisorEngineValue: '宿主原生 / 单一 owner',
    advisorTrigger: '触发',
    advisorBudget: '调用预算',
    advisorWaited: '已等待',
    advisorWaitingNote: '建议返回后主模型继续；若超时按策略处理。新用户消息会取消旧审阅。',
    cancelReview: '取消本次审阅',
    qualityTitle: '质量与证据',
    currentCandidate: '当前候选',
    candidateTree: '候选 Tree',
    attempt: 'Attempt',
    verificationItems: '验证项',
    checks: {
      'unit-tests': '单元测试', 'integration-tests': '集成测试', ci: 'CI 当前绑定',
      review: '独立评审', 'formal-acceptance': '正式接收',
    },
    evidenceWarnings: '证据警告',
    evidenceMismatch: '证据不匹配',
    currentTree: '当前候选 Tree',
    historyTree: '历史证据 Tree',
    rawCi: '原始 CI 结果',
    effectiveVerdict: '当前有效结论',
    mismatchWarn: '禁止把历史 PASS 投影成当前 PASS。需为当前候选重新执行验证。',
    viewEvidenceSource: '查看证据来源',
    formalUnavailable: '正式接收不可用',
    evidenceSource: '证据来源',
    insightTitle: '运行与效率',
    insightSub: '真实计量优先；缺失显示 —',
    metrics: {
      mainInput: '主模型输入', mainOutput: '主模型输出', advisorTokens: '顾问 Token',
      totalCost: '总费用', cacheHitRate: '缓存命中率', runtimeSeconds: '运行时间',
    },
    toolCalls: '工具调用',
    checkpoint: '恢复检查点',
    usageSource: '计量来源',
    insightNote: '费用、缓存及顾问用量由实际宿主提供。无可信来源时不显示估算为事实。',
    times: '次',
    remoteOverview: '远程研发总览',
    allProjects: '所有项目',
    updatedAt: '更新于',
    countRunning: '执行中',
    countIntervention: '待介入',
    countQueued: '待派发',
    countReview: '评审中',
    attentionRequired: '待处理',
    remoteTasks: '跨项目任务',
    remoteAuthority: '权威来源：OPS / GitHub',
    searchPlaceholder: '搜索任务 / 项目 / 编号',
    filters: { all: '全部', running: '执行中', blocked: '阻塞', queued: '待派发' },
    newProposal: '新建任务提案',
    interventionTitle: '待介入任务',
    taskBlocked: '任务阻塞',
    workerHost: 'Worker / 宿主',
    actualAuth: '实际授权',
    instructionLabel: '补充指令',
    instructionPlaceholder: '先复现缺陷，只修改已授权接口。附上反例与测试证据。',
    previewConfirm: '预览并确认指令',
    requestPause: '请求暂停派发',
    requestStop: '请求停止任务',
    receiptNote: '回执：已提交 ≠ 已送达 ≠ 已生效',
    remoteQuality: '远程任务证据',
    candidateShaTree: '候选 SHA / Tree',
    reviewer: '独立 Reviewer',
    productCi: '产品 CI',
    candidateBinding: '候选绑定',
    acceptanceLabel: '正式接收',
    remediation: '待整改',
    openEvidenceLink: '打开权威证据链接',
    remoteInsights: '节点与运行洞察',
    remoteInsightsSub: '节点状态由控制平面提供',
    heartbeat: '心跳',
    secondsAgo: '秒前',
    lastSeenBefore: '最后见于',
    online: '在线',
    offline: '离线',
    nodeUnknown: '未知',
    roundCost: '本轮费用',
    eventLag: '事件延迟',
    stateSource: '状态来源',
    remoteInsightNote: '失去心跳不等于进程已停止。未知写入状态时禁止接管。',
    remoteConn: '远程连接',
    remoteConnSub: '仅连接已授权控制服务',
    controlProvider: 'Control Provider',
    connectionRef: '连接引用',
    role: '角色',
    authCaps: '授权能力',
    writeCred: '写入凭据',
    credValue: '不在客户端保存',
    testConnection: '测试连接',
    saveSettings: '保存设置',
    securityBoundary: '安全边界',
    securityBoundaryNote: '角色开关不提升权限；不得直接调用下位机。认证由受控后端完成。',
    providerNone: '未配置（none）',
    providerLocal: '本机控制（local）',
    connected: '已连接',
    disconnected: '未连接',
    staleTitle: '连接已断开',
    lastSync: '最后成功同步',
    staleBadge: 'STALE · 数据已过期',
    staleLine1: '缓存状态不可作为实时结果。',
    staleLine2: '上位机断开不等于远端任务停止。',
    remoteTask: '当前任务',
    remoteWriter: '远端 Writer',
    ciReviewHistorical: 'CI / 评审',
    historicalOnly: '历史信息 · 非当前证据',
    reconnect: '重新连接',
    controlUnavailable: '控制操作不可用',
    proposalTitle: '新建任务提案',
    proposalSub: '先明确范围，再请求控制平面受理',
    project: '目标项目',
    goal: '任务目标',
    scopeAcceptance: '范围与验收',
    preSubmit: '提交前核验',
    proposalWarn: '提案不代表已派发或已获 Writer 权限。',
    submitProposal: '提交提案至控制平面',
    confirmStopTitle: '确认停止请求',
    confirmPauseTitle: '确认暂停请求',
    confirmMessageTitle: '确认补充指令',
    confirmTakeoverTitle: '确认接管请求',
    confirmRetryTitle: '确认重试请求',
    confirmSub: '高风险操作 · 只允许已授权范围',
    target: '目标',
    candidate: '候选',
    operation: '操作',
    stopWarnTitle: '停止请求不是已停止',
    stopWarnBody: 'OPS 必须确认实际进程及旧 Writer 状态。无法确认时阻塞重新授权和接管。',
    confirmSubmitStop: '确认提交停止请求',
    confirmSubmitPause: '确认提交暂停请求',
    confirmSubmitMessage: '确认提交补充指令',
    confirmSubmitGeneric: '确认提交请求',
    receiptNotSent: '请求回执：尚未发送',
    receiptUnknownTitle: '指令回执',
    requestId: 'Request ID',
    stageSubmitted: '提交',
    stageAccepted: '受理',
    stageDelivered: '送达 / 生效',
    submitted: '已提交',
    accepted: '已受理',
    deliveredEffected: '送达 / 生效',
    timeoutWarn: '响应超时',
    timeoutBody: '不能判断操作是否已生效。使用相同请求 ID 查询；禁止重复派发。',
    reconcile: '重新对账',
    resubmit: '再次提交（禁用）',
    receipt: '回执',
    receiptState: '状态',
    noTaskSelected: '未选择任务或当前无阻塞任务',
    noCapability: '当前 provider 不支持该操作：',
    allDenied: '控制操作不可用',
    settingsGeneral: '通用',
    settingsGeneralDesc: '语言 · 主题跟随宿主',
    settingsHostRole: '宿主与角色',
    settingsHostRoleDesc: '引用宿主模型与有效策略',
    settingsModelAdvisor: '模型与顾问',
    settingsModelAdvisorDesc: '引用宿主模型与有效策略',
    settingsConnectors: '连接器',
    settingsConnectorsDesc: 'GitHub / OPS 默认关闭',
    settingsPrivacy: '权限与隐私',
    settingsPrivacyDesc: '外发默认拒绝 · 策略不可放宽',
    settingsVersion: '版本与诊断',
    settingsVersionDesc: '实际制品 / Profile / 配置来源',
    settingsConfigNote: '配置说明',
    settingsConfigNoteBody: '显示实际生效值及来源。',
    language: '语言',
    theme: '主题',
    themeHost: '跟随宿主',
    langZh: '简体中文',
    langEn: 'English',
    edit: '编辑',
    view: '查看',
    closeBtn: '关闭',
    githubConnector: 'GitHub',
    opsConnector: 'OPS',
    enabled: '启用',
    disabled: '关闭',
    externalSharing: '外发',
    deniedByDefault: '默认拒绝 · 策略不可放宽',
    managedStatus: '正式 Managed 状态',
    notQualified: 'NOT_QUALIFIED',
    advisorModeLabel: '顾问模式',
    modeOptions: { off: '关闭 (off)', manual: '按需 (manual)', 'bounded-auto': '定期 (bounded-auto)' },
    roleValue: 'Controller',
    localRole: 'Local developer',
    capability: '能力',
    testConnResult: '连接状态',
    saveHint: '选项变更当场生效并持久化。',
    settingsEntryNote: '独立设置入口',
    ignition: '执行中',
    stateLabels: {
      proposed: '已提交', accepted: '已受理', delivered: '已送达', effected: '已生效',
      rejected: '已拒绝', unknown: '未知', unsupported: '不支持',
    },
    actions: {
      propose: '任务提案', message: '补充指令', pause: '暂停派发', resume: '恢复',
      stop: '停止当前任务', retry: '重试', takeover: '接管',
    },
  },
  en: {
    title: 'DeepStack',
    settings: 'Settings',
    close: 'Close',
    cancel: 'Cancel',
    refresh: 'Refresh',
    modeLocal: 'Local dev',
    modeRemote: 'Remote control',
    tabs: {
      overview: 'Overview', tasks: 'Tasks', collaboration: 'Collaboration', quality: 'Quality', insights: 'Insights',
    },
    footLeft: 'v0.3.15 visual baseline',
    footRight: 'Not measured evidence',
    unknown: 'UNKNOWN',
    none: '—',
    notFormed: 'not formed',
    settingsTitle: 'Settings',
    settingsScope: 'Scope · current user / project / host',
    currentTask: 'Current development task',
    projection: 'Unified task and evidence projection',
    taskAttempt: 'Task / attempt',
    hostModel: 'Host / model',
    writerLease: 'Writer Lease',
    candidateSha: 'Candidate SHA',
    stage: 'Stage',
    attention: 'Needs attention',
    viewCurrentTask: 'View current task',
    viewQualityEvidence: 'View quality evidence',
    stages: { goal: 'Goal', execution: 'Execution', verification: 'Verification', review: 'Review', acceptance: 'Acceptance' },
    taskCenter: 'Task center',
    taskCenterSub: 'Choose one source; never mix source states',
    sources: { session: 'Current session', local: 'Local tasks', issues: 'Issues', ops: 'OPS' },
    taskSourceNote: 'Task sources',
    taskSourceNoteBody: 'GitHub and OPS are optional connectors and are hidden when disabled. Current-session tasks are never guessed from recent files.',
    taskEmpty: 'No tasks to show',
    taskBound: 'bound to current session',
    taskUnbound: 'not bound to current session',
    running: 'Running',
    pending: 'Pending',
    history: 'History',
    advisorTitle: 'Advisor',
    advisorSub: 'Current session · single advisor mechanism',
    advisorEnabled: 'Enabled',
    advisorOff: 'Off by default',
    advisorModel: 'Advisor model (host registry)',
    advisorParticipation: 'Participation',
    advisorInterval: 'Review interval / final review',
    advisorSteps: 'Current steps / calls',
    advisorContext: 'Context / external sharing',
    advisorLastReview: 'Last review · no material concerns',
    advisorNote: 'Advice is advisory only; it creates no formal review evidence.',
    advisorHistoryBtn: 'View history and budget',
    advisorHistory: 'Consult history and budget',
    advisorAsk: 'Manual read-only consult',
    advisorSend: 'Consult',
    advisorPlaceholder: 'Ask the read-only advisor…',
    advisorWaitingTitle: 'Advisor · periodic review',
    advisorWaiting: 'Main model waiting',
    advisorEngine: 'Advisor engine',
    advisorEngineValue: 'Native host / single owner',
    advisorTrigger: 'Trigger',
    advisorBudget: 'Call budget',
    advisorWaited: 'Waited',
    advisorWaitingNote: 'Main model resumes when advice returns; timeouts follow policy. A new user message cancels the old review.',
    cancelReview: 'Cancel this review',
    qualityTitle: 'Quality and evidence',
    currentCandidate: 'Current candidate',
    candidateTree: 'Candidate tree',
    attempt: 'Attempt',
    verificationItems: 'Checks',
    checks: {
      'unit-tests': 'Unit tests', 'integration-tests': 'Integration tests', ci: 'CI current binding',
      review: 'Independent review', 'formal-acceptance': 'Formal acceptance',
    },
    evidenceWarnings: 'Evidence warnings',
    evidenceMismatch: 'Evidence mismatch',
    currentTree: 'Current candidate tree',
    historyTree: 'Historical evidence tree',
    rawCi: 'Raw CI result',
    effectiveVerdict: 'Effective current verdict',
    mismatchWarn: 'A historical PASS must not be projected as a current PASS. Re-run verification for the current candidate.',
    viewEvidenceSource: 'View evidence source',
    formalUnavailable: 'Formal acceptance unavailable',
    evidenceSource: 'Evidence source',
    insightTitle: 'Runtime and efficiency',
    insightSub: 'Measured values only; missing shows —',
    metrics: {
      mainInput: 'Main input', mainOutput: 'Main output', advisorTokens: 'Advisor tokens',
      totalCost: 'Total cost', cacheHitRate: 'Cache hit rate', runtimeSeconds: 'Runtime',
    },
    toolCalls: 'Tool calls',
    checkpoint: 'Recovery checkpoint',
    usageSource: 'Usage source',
    insightNote: 'Cost, cache and advisor usage come from the actual host. No estimate is shown as fact without a trusted source.',
    times: '',
    remoteOverview: 'Remote development overview',
    allProjects: 'All projects',
    updatedAt: 'updated',
    countRunning: 'Running',
    countIntervention: 'Intervention',
    countQueued: 'Queued',
    countReview: 'In review',
    attentionRequired: 'Attention',
    remoteTasks: 'Cross-project tasks',
    remoteAuthority: 'Authority: OPS / GitHub',
    searchPlaceholder: 'Search task / project / id',
    filters: { all: 'All', running: 'Running', blocked: 'Blocked', queued: 'Queued' },
    newProposal: 'New task proposal',
    interventionTitle: 'Task needing intervention',
    taskBlocked: 'Blocked',
    workerHost: 'Worker / host',
    actualAuth: 'Actual authorization',
    instructionLabel: 'Supplement instruction',
    instructionPlaceholder: 'Reproduce the defect first; only modify authorized interfaces. Attach counterexample and test evidence.',
    previewConfirm: 'Preview and confirm instruction',
    requestPause: 'Request pause dispatch',
    requestStop: 'Request stop task',
    receiptNote: 'Receipt: submitted ≠ delivered ≠ effected',
    remoteQuality: 'Remote task evidence',
    candidateShaTree: 'Candidate SHA / Tree',
    reviewer: 'Independent Reviewer',
    productCi: 'Product CI',
    candidateBinding: 'Candidate binding',
    acceptanceLabel: 'Formal acceptance',
    remediation: 'Needs rework',
    openEvidenceLink: 'Open authoritative evidence link',
    remoteInsights: 'Nodes and runtime insights',
    remoteInsightsSub: 'Node status supplied by the control plane',
    heartbeat: 'heartbeat',
    secondsAgo: 's ago',
    lastSeenBefore: 'last seen',
    online: 'Online',
    offline: 'Offline',
    nodeUnknown: 'Unknown',
    roundCost: 'Round cost',
    eventLag: 'Event lag',
    stateSource: 'State source',
    remoteInsightNote: 'Lost heartbeat does not mean the process stopped. Takeover is forbidden while write state is unknown.',
    remoteConn: 'Remote connection',
    remoteConnSub: 'Connect only to authorized control services',
    controlProvider: 'Control Provider',
    connectionRef: 'Connection reference',
    role: 'Role',
    authCaps: 'Authorized capabilities',
    writeCred: 'Write credentials',
    credValue: 'Not stored in client',
    testConnection: 'Test connection',
    saveSettings: 'Save settings',
    securityBoundary: 'Security boundary',
    securityBoundaryNote: 'Role switches never elevate permissions; never call workers directly. Backend owns authentication.',
    providerNone: 'Not configured (none)',
    providerLocal: 'Local control (local)',
    connected: 'Connected',
    disconnected: 'Disconnected',
    staleTitle: 'Connection lost',
    lastSync: 'Last successful sync',
    staleBadge: 'STALE · data is outdated',
    staleLine1: 'Cached state cannot be shown as live.',
    staleLine2: 'Controller disconnection does not mean remote tasks stopped.',
    remoteTask: 'Current task',
    remoteWriter: 'Remote writer',
    ciReviewHistorical: 'CI / review',
    historicalOnly: 'historical · not current evidence',
    reconnect: 'Reconnect',
    controlUnavailable: 'Control actions unavailable',
    proposalTitle: 'New task proposal',
    proposalSub: 'Clarify scope before asking the control plane',
    project: 'Target project',
    goal: 'Task goal',
    scopeAcceptance: 'Scope and acceptance',
    preSubmit: 'Pre-submit check',
    proposalWarn: 'A proposal is not a dispatch and grants no Writer permission.',
    submitProposal: 'Submit proposal to control plane',
    confirmStopTitle: 'Confirm stop request',
    confirmPauseTitle: 'Confirm pause request',
    confirmMessageTitle: 'Confirm supplement instruction',
    confirmTakeoverTitle: 'Confirm takeover request',
    confirmRetryTitle: 'Confirm retry request',
    confirmSub: 'High-risk operation · authorized scope only',
    target: 'Target',
    candidate: 'Candidate',
    operation: 'Operation',
    stopWarnTitle: 'A stop request is not stopped',
    stopWarnBody: 'OPS must confirm the actual process and old writer state. Re-authorization and takeover stay blocked until confirmed.',
    confirmSubmitStop: 'Confirm submit stop request',
    confirmSubmitPause: 'Confirm submit pause request',
    confirmSubmitMessage: 'Confirm submit instruction',
    confirmSubmitGeneric: 'Confirm submit request',
    receiptNotSent: 'Request receipt: not sent yet',
    receiptUnknownTitle: 'Command receipt',
    requestId: 'Request ID',
    stageSubmitted: 'Submitted',
    stageAccepted: 'Accepted',
    stageDelivered: 'Delivered / effected',
    submitted: 'Submitted',
    accepted: 'Accepted',
    deliveredEffected: 'Delivered / effected',
    timeoutWarn: 'Response timeout',
    timeoutBody: 'It is unknown whether the operation took effect. Query with the same request ID; do not resend.',
    reconcile: 'Reconcile',
    resubmit: 'Resubmit (disabled)',
    receipt: 'Receipt',
    receiptState: 'State',
    noTaskSelected: 'No task selected and none blocked',
    noCapability: 'Current provider does not support this action: ',
    allDenied: 'Control actions unavailable',
    settingsGeneral: 'General',
    settingsGeneralDesc: 'Language · theme follows host',
    settingsHostRole: 'Host and role',
    settingsHostRoleDesc: 'Host model reference and effective policy',
    settingsModelAdvisor: 'Model and advisor',
    settingsModelAdvisorDesc: 'Host model reference and effective policy',
    settingsConnectors: 'Connectors',
    settingsConnectorsDesc: 'GitHub / OPS off by default',
    settingsPrivacy: 'Permissions and privacy',
    settingsPrivacyDesc: 'External sharing denied by default · policy not relaxable',
    settingsVersion: 'Version and diagnostics',
    settingsVersionDesc: 'Actual artifact / profile / config sources',
    settingsConfigNote: 'Configuration',
    settingsConfigNoteBody: 'Shows effective values and provenance.',
    language: 'Language',
    theme: 'Theme',
    themeHost: 'Follow host',
    langZh: '简体中文',
    langEn: 'English',
    edit: 'Edit',
    view: 'View',
    closeBtn: 'Close',
    githubConnector: 'GitHub',
    opsConnector: 'OPS',
    enabled: 'Enabled',
    disabled: 'Off',
    externalSharing: 'External sharing',
    deniedByDefault: 'Denied by default · policy not relaxable',
    managedStatus: 'Formal Managed status',
    notQualified: 'NOT_QUALIFIED',
    advisorModeLabel: 'Advisor mode',
    modeOptions: { off: 'Off (off)', manual: 'On demand (manual)', 'bounded-auto': 'Periodic (bounded-auto)' },
    roleValue: 'Controller',
    localRole: 'Local developer',
    capability: 'Capability',
    testConnResult: 'Connection status',
    saveHint: 'Changes take effect immediately and are persisted.',
    settingsEntryNote: 'Dedicated settings entry',
    ignition: 'Running',
    stateLabels: {
      proposed: 'Submitted', accepted: 'Accepted', delivered: 'Delivered', effected: 'Effected',
      rejected: 'Rejected', unknown: 'UNKNOWN', unsupported: 'Unsupported',
    },
    actions: {
      propose: 'Task proposal', message: 'Supplement instruction', pause: 'Pause dispatch', resume: 'Resume',
      stop: 'Stop current task', retry: 'Retry', takeover: 'Takeover',
    },
  },
};

const TAB_IDS = ['overview', 'tasks', 'collaboration', 'quality', 'insights'];
const CAP_KINDS = ['propose', 'message', 'pause', 'resume', 'stop', 'retry', 'takeover'];

function escText(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'value') node.value = String(value);
      else if (key === 'disabled') { if (value) node.disabled = true; }
      else if (key === 'checked') { if (value) node.checked = true; }
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function badge(text, tone) {
  return el('span', { class: `ds-badge ds-badge-${tone || 'neutral'}`, text });
}

function statusTone(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'PASS' || s === 'EFFECTED' || s === 'ONLINE' || s === 'ACCEPTED' || s === 'DELIVERED' || s === 'CONNECTED' || s === 'DONE') return 'ok';
  if (s === 'FAIL' || s === 'REJECTED' || s === 'UNSUPPORTED' || s === 'BLOCKED') return 'err';
  if (s === 'STALE' || s === 'UNKNOWN' || s === 'NOT_RUN' || s === 'NOT_QUALIFIED' || s === 'WARN') return 'warn';
  return 'neutral';
}

function fmtTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}

function fmtDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const pct = value <= 1 ? value * 100 : value;
  return `${Math.round(pct)}%`;
}

function fmtTime(iso, locale) {
  if (!iso || typeof iso !== 'string') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso.slice(11, 19);
  }
}

function legacyView(props) {
  const p = props || {};
  const env = p.envelope || {};
  const adv = p.advisor || {};
  const metrics = {
    mainInput: null, mainOutput: null, advisorTokens: null, totalCost: null, cacheHitRate: null, runtimeSeconds: null,
  };
  const checks = [
    { id: 'unit-tests', status: 'NOT_RUN', rawStatus: 'NOT_RUN', binding: 'local', detail: null },
    { id: 'integration-tests', status: 'NOT_RUN', rawStatus: 'NOT_RUN', binding: 'local', detail: null },
    { id: 'ci', status: (p.verification || {}).ci || 'UNKNOWN', rawStatus: (p.verification || {}).ciRawStatus || null, binding: (p.verification || {}).ciBinding || 'unknown', detail: {} },
    { id: 'review', status: (p.verification || {}).review || 'UNKNOWN', rawStatus: (p.verification || {}).reviewRawStatus || null, binding: (p.verification || {}).reviewBinding || 'unknown', detail: {} },
    { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority', detail: null },
  ];
  const capabilities = {};
  for (const kind of CAP_KINDS) capabilities[kind] = { supported: false, reason: 'controller-sdk-unavailable' };
  return {
    schema: 2,
    version: p.version || '0.3.15',
    locale: p.locale === 'en' ? 'en' : 'zh',
    viewMode: 'local',
    generatedAt: new Date().toISOString(),
    identity: {
      role: 'Local developer', localRole: 'Local developer', controllerRole: null, host: p.host || 'pi', hostLabel: 'Pi-Web',
      subtitle: 'local', clientId: p.sessionId || null, sessionId: p.sessionId || null, repoRoot: p.repoRoot || null, mode: p.mode || 'observe',
    },
    host: { host: 'Pi-Web', hostId: p.host || 'pi', model: 'host:model', modelKnown: false },
    states: { advisorWaiting: false, commandUnknown: false, stale: false, disconnected: false, evidenceMismatch: false },
    local: {
      overview: {
        task: { taskId: env.taskId || null, title: null, status: env.status || 'UNKNOWN', attempt: env.attempt ?? null, bound: env.taskSessionBound === true, source: 'session' },
        lease: { status: (p.lease || {}).status || 'UNKNOWN', held: Boolean((p.lease || {}).held), owner: (p.lease || {}).owner || null },
        hostModel: { host: 'Pi-Web', model: 'host:model' },
        candidate: { head: env.candidateHead || null, tree: env.candidateTree || null, attempt: env.attempt ?? null, formed: Boolean(env.candidateHead || env.candidateTree) },
        stage: { goal: env.taskId ? 'done' : 'pending', execution: env.taskId ? 'active' : 'pending', verification: 'pending', review: 'pending', acceptance: 'pending' },
        attention: [{ code: 'ci-not-run', tone: 'warn' }],
        nextAction: null,
      },
      tasks: {
        sources: [
          { id: 'session', visible: true, count: env.taskId ? 1 : 0 },
          { id: 'local', visible: true, count: 0 },
          { id: 'issues', visible: false, count: 0 },
          { id: 'ops', visible: false, count: 0 },
        ],
        items: {
          session: env.taskId ? [{ id: env.taskId, title: null, status: env.status || 'UNKNOWN', attempt: env.attempt ?? null, source: 'session', bound: true, meta: null }] : [],
          local: [], issues: [], ops: [],
        },
      },
      collaboration: {
        advisor: {
          mode: adv.mode || 'off', owner: adv.v2?.owner || null, model: null, steps: null, callsUsed: adv.callsUsed ?? null,
          callsKnown: adv.callsKnown !== false, maxCalls: adv.maxCallsPerTask ?? 3, pending: { active: false }, history: [],
          lastOutcome: null, intervalSteps: null, finalReview: false, contextShare: null,
        },
      },
      quality: {
        candidate: { head: env.candidateHead || null, tree: env.candidateTree || null, attempt: env.attempt ?? null, formed: false },
        checks, warnings: [], formalAcceptance: 'NOT_QUALIFIED',
        mismatch: { detected: false, currentTree: env.candidateTree || null, evidenceTree: null, rawStatus: null, effectiveStatus: 'UNKNOWN', binding: 'unknown', reasons: [] },
      },
      insights: {
        metrics, toolCalls: (p.performance || {}).toolCalls ?? null, checkpoint: null, usageSource: null, noteKey: 'measured-only',
      },
      settings: {
        scope: 'current-user/project/host', locale: p.locale === 'en' ? 'en' : 'zh', theme: 'host',
        host: { id: 'pi', version: p.version || '0.3.15', role: 'Pi-Web', profile: p.repoRoot || null },
        model: { reference: null, advisorModel: null, known: false },
        advisor: { mode: adv.mode || 'off', owner: adv.v2?.owner || null, policy: null },
        connectors: { github: { enabled: false, visible: false }, ops: { enabled: false, visible: false } },
        privacy: { externalSharing: 'denied-by-default', credentialsInClient: false, policyRelaxable: false, notes: [] },
        diagnostics: { configSources: [], configState: null, managedStatus: 'NOT_QUALIFIED', build: null },
      },
    },
    remote: {
      connection: { status: 'DISCONNECTED', configured: false, fresh: false, stale: true, lastSyncAt: null, providerId: 'none', providerKind: 'none', source: null, environment: null, reason: 'controller-sdk-unavailable', connectionRef: null },
      identity: { role: null, clientId: null, hostId: null },
      capabilities,
      declaredCapabilities: capabilities,
      overview: { counts: { running: null, intervention: null, queued: null, review: null }, projects: [], attention: [{ code: 'connection-not-connected', tone: 'warn' }], updatedAt: null },
      tasks: { items: [], filters: ['all', 'running', 'blocked', 'queued'], stale: true },
      collaboration: { selected: null, writer: 'UNKNOWN', worker: null, interventions: [], instructions: [], receipts: [], approvals: [] },
      quality: {
        candidate: { head: null, tree: null, attempt: null },
        checks: [
          { id: 'ci', status: 'UNKNOWN', rawStatus: null, binding: 'stale', historical: true },
          { id: 'review', status: 'UNKNOWN', rawStatus: null, binding: 'stale', historical: true },
          { id: 'formal-acceptance', status: 'NOT_QUALIFIED', rawStatus: 'NOT_QUALIFIED', binding: 'authority' },
        ],
        evidenceWarnings: ['stale-connection'], formalAcceptance: 'NOT_QUALIFIED',
        mismatch: { detected: false, currentTree: null, evidenceTree: null, rawStatus: null, effectiveStatus: 'UNKNOWN', binding: 'stale', reasons: [] },
      },
      insights: { nodes: [], costThisRound: null, eventLagMs: null, stateSource: 'control-plane', note: 'lost-heartbeat-not-stopped' },
      settings: {
        control: {
          providerId: 'none', providerKind: 'none', connectionRef: null, role: null, capabilities,
          writesAllowed: false, credentialsStoredInClient: false, securityBoundary: 'role-switch-never-elevates',
        },
      },
    },
    receipts: [],
    unknownReceipt: null,
    settings: null,
  };
}

export default function workbenchCard(card) {
  let current = card;
  const initialLocale = String(card?.props?.locale || 'zh').toLowerCase();
  let lang = initialLocale === 'en' ? 'en' : 'zh';
  let lastViewLocale = initialLocale === 'en' ? 'en' : 'zh';
  const initialTab = TAB_IDS.includes(card?.props?.initialTab)
    ? card.props.initialTab
    : (card?.props?.initialTab === 'settings' ? 'settings' : 'overview');
  let activeTab = initialTab;
  let sourceTab = 'session';
  let remoteFilter = 'all';
  let searchQuery = '';
  let historyOpen = false;
  let evidenceDetailOpen = false;
  let expandedSettings = new Set();
  const drafts = new Map();
  const ui = {
    modal: null,
    proposal: null,
    preview: null,
    instruction: '',
    selectedTaskId: null,
    connectionMessage: null,
  };

  function dict() { return I18N[lang] || I18N.zh; }
  function send(msg) {
    if (typeof current?.send === 'function') {
      try { current.send(msg); } catch { /* ignore host send errors */ }
    }
  }
  function getView() {
    const p = current?.props || {};
    const v = p.view;
    if (v && typeof v === 'object' && v.schema >= 2) return v;
    return legacyView(p);
  }
  function captureDrafts() {
    const view = getView();
    void view;
    for (const input of root.querySelectorAll('[data-focus-key]')) {
      if ('value' in input && input.tagName !== 'BUTTON' && input.tagName !== 'SELECT') {
        drafts.set(input.getAttribute('data-focus-key'), input.value);
      } else if (input.tagName === 'SELECT') {
        drafts.set(input.getAttribute('data-focus-key'), input.value);
      }
    }
  }
  function captureFocus() {
    const active = document.activeElement;
    if (!active || !root.contains(active)) return null;
    const key = active.getAttribute?.('data-focus-key');
    if (!key) return null;
    return { key, start: active.selectionStart ?? null, end: active.selectionEnd ?? null };
  }
  function restoreFocus(saved) {
    if (!saved) return;
    const target = root.querySelector(`[data-focus-key="${saved.key.replace(/"/g, '\\"')}"]`);
    if (!target) return;
    if (drafts.has(saved.key) && 'value' in target && target.tagName !== 'BUTTON') {
      target.value = drafts.get(saved.key);
    }
    try {
      target.focus({ preventScroll: true });
      if (saved.start !== null && typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(saved.start, saved.end ?? saved.start);
      }
    } catch { /* ignore */ }
  }
  function input(attrs) {
    const key = attrs['data-focus-key'];
    const node = el('input', attrs);
    if (key && drafts.has(key)) node.value = drafts.get(key);
    return node;
  }
  function textarea(attrs) {
    const key = attrs['data-focus-key'];
    const node = el('textarea', attrs);
    if (key && drafts.has(key)) node.value = drafts.get(key);
    return node;
  }
  function select(attrs, options) {
    const key = attrs['data-focus-key'];
    const node = el('select', attrs, options.map((opt) => el('option', { value: opt.value, text: opt.label })));
    if (key && drafts.has(key)) node.value = drafts.get(key);
    else if (attrs.value !== undefined) node.value = attrs.value;
    return node;
  }

  function cap(view, kind) {
    const c = view?.remote?.capabilities?.[kind];
    return { supported: Boolean(c?.supported), reason: c?.reason || 'capability-unavailable' };
  }
  function writesAllowed(view) {
    return Boolean(view.remote?.connection?.fresh && view.remote?.identity?.role === 'Controller' && view.remote?.settings?.control?.writesAllowed);
  }
  function receiptsOf(view) {
    return Array.isArray(view.receipts) ? view.receipts : [];
  }
  function receiptFor(view, commandId) {
    return receiptsOf(view).find((r) => r.commandId === commandId) || null;
  }
  function selectedRemoteTask(view) {
    const items = Array.isArray(view.remote?.tasks?.items) ? view.remote.tasks.items : [];
    if (ui.selectedTaskId) {
      const hit = items.find((t) => t.id === ui.selectedTaskId);
      if (hit) return hit;
    }
    const sel = view.remote?.collaboration?.selected;
    if (sel && sel.id) return items.find((t) => t.id === sel.id) || sel;
    return items.find((t) => t.status === 'BLOCKED') || items[0] || null;
  }

  function newId(prefix) {
    const rand = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
    return `${prefix}-${Date.now().toString(36)}-${rand}`;
  }

  function refreshUi() {
    render();
  }

  // ------------------------------------------------------------------ header/modal/panel rendering
  const style = document.createElement('style');
  style.textContent = `
    .ds-wb {
      --ds-bg: var(--bg, #ffffff);
      --ds-panel: var(--bg-panel, #ffffff);
      --ds-fg: var(--text, #1f2937);
      --ds-muted: var(--text-muted, #64748b);
      --ds-border: var(--border, #e2e8f0);
      --ds-surface: var(--surface, #f8fafc);
      --ds-accent: var(--accent, #2563eb);
      --ds-ok: #16a34a;
      --ds-ok-bg: #ecfdf3;
      --ds-warn: #b45309;
      --ds-warn-bg: #fffbeb;
      --ds-err: #dc2626;
      --ds-err-bg: #fef2f2;
      --ds-info-bg: #eff6ff;
      --ds-info-fg: #1d4ed8;
      --ds-radius: 8px;
      box-sizing: border-box;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      color: var(--ds-fg);
      background: var(--ds-bg);
      font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.5;
      position: relative;
      display: flex;
      flex-direction: column;
      min-height: 100%;
      height: 100%;
      max-height: 100%;
    }
    @media (prefers-color-scheme: dark) {
      .ds-wb:not([data-theme="light"]) {
        --ds-bg: var(--bg, #1a2430);
        --ds-panel: var(--bg-panel, #1a2430);
        --ds-fg: var(--text, #e8edf4);
        --ds-muted: var(--text-muted, #aab9c9);
        --ds-border: var(--border, #354352);
        --ds-surface: var(--surface, #22303f);
        --ds-accent: var(--accent, #89b8f0);
        --ds-ok: #7dd3a0;
        --ds-ok-bg: #1c3a2b;
        --ds-warn: #f1c27c;
        --ds-warn-bg: #4a3723;
        --ds-err: #f19c9c;
        --ds-err-bg: #4a2626;
        --ds-info-bg: #233e5e;
        --ds-info-fg: #cfe3ff;
      }
    }
    html.fill .ds-wb { height: calc(100dvh - 16px); max-height: calc(100dvh - 16px); }
    .ds-wb * { box-sizing: border-box; }
    .ds-wb[data-theme="dark"] {
      --ds-bg: #1a2430; --ds-panel: #1a2430; --ds-fg: #e8edf4; --ds-muted: #aab9c9;
      --ds-border: #354352; --ds-surface: #22303f; --ds-accent: #89b8f0;
      --ds-ok: #7dd3a0; --ds-ok-bg: #1c3a2b; --ds-warn: #f1c27c; --ds-warn-bg: #4a3723;
      --ds-err: #f19c9c; --ds-err-bg: #4a2626; --ds-info-bg: #233e5e; --ds-info-fg: #cfe3ff;
    }
    .ds-wb-header { display: flex; align-items: center; gap: 8px; padding: 12px 14px 8px; min-width: 0; }
    .ds-logo { flex: 0 0 auto; width: 28px; height: 28px; border-radius: 7px; background: var(--ds-accent); color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 12px; letter-spacing: 0.5px; }
    .ds-brand { min-width: 0; flex: 1 1 auto; }
    .ds-brand-title { font-size: 15px; font-weight: 650; line-height: 1.2; }
    .ds-brand-sub { font-size: 12px; color: var(--ds-muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ds-settings-btn { flex: 0 0 auto; min-width: 35px; height: 28px; padding: 0 5px; border: 1px solid var(--ds-border); background: var(--ds-panel); color: var(--ds-fg); border-radius: 6px; font-size: 12px; cursor: pointer; margin-left: auto; }
    .ds-settings-btn:hover { border-color: var(--ds-accent); }
    .ds-mode-switch { display: flex; margin: 4px 14px 0; height: 34px; padding: 2px; border-radius: 8px; background: var(--ds-surface); border: 1px solid var(--ds-border); gap: 2px; }
    .ds-mode-btn { flex: 1 1 0; min-width: 0; height: 30px; border: 0; border-radius: 6px; background: transparent; color: var(--ds-muted); font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap; }
    .ds-mode-btn[aria-selected="true"] { background: var(--ds-panel); color: var(--ds-fg); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
    .ds-tabs { display: flex; margin: 8px 14px 0; border-bottom: 1px solid var(--ds-border); gap: 0; }
    .ds-tab { flex: 1 1 auto; min-width: 0; background: transparent; border: 0; border-bottom: 3px solid transparent; padding: 8px 2px 7px; font-size: 13px; color: var(--ds-muted); cursor: pointer; white-space: nowrap; }
    .ds-tab[aria-selected="true"] { color: var(--ds-fg); border-bottom-color: var(--ds-accent); font-weight: 600; }
    .ds-tab:focus-visible, .ds-mode-btn:focus-visible, .ds-btn:focus-visible, .ds-settings-btn:focus-visible, .ds-icon-btn:focus-visible, .ds-card-btn:focus-visible, .ds-input:focus-visible { outline: 2px solid var(--ds-accent); outline-offset: 1px; }
    .ds-panels { flex: 1 1 auto; overflow-y: auto; padding: 12px 14px 8px; min-height: 0; }
    .ds-section-title { font-size: 18px; font-weight: 650; margin: 0 0 2px; line-height: 1.25; }
    .ds-section-sub { font-size: 12px; color: var(--ds-muted); margin: 0 0 10px; }
    .ds-card { border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-panel); padding: 12px; margin-bottom: 8px; min-width: 0; }
    .ds-card-surface { background: var(--ds-surface); }
    .ds-card-title { font-size: 13px; font-weight: 600; margin: 0 0 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .ds-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .ds-row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
    .ds-wrap { flex-wrap: wrap; }
    .ds-grow { flex: 1 1 auto; min-width: 0; word-break: break-word; }
    .ds-muted { color: var(--ds-muted); font-size: 12px; }
    .ds-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
    .ds-kv { display: grid; grid-template-columns: minmax(112px, 38%) minmax(0, 1fr); gap: 7px 10px; align-items: baseline; }
    .ds-k { font-size: 12px; color: var(--ds-muted); }
    .ds-v { font-size: 13px; min-width: 0; word-break: break-word; }
    .ds-badge { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; border: 1px solid var(--ds-border); white-space: nowrap; line-height: 1.5; }
    .ds-badge-ok { color: var(--ds-ok); border-color: var(--ds-ok); background: var(--ds-ok-bg); }
    .ds-badge-warn { color: var(--ds-warn); border-color: var(--ds-warn); background: var(--ds-warn-bg); }
    .ds-badge-err { color: var(--ds-err); border-color: var(--ds-err); background: var(--ds-err-bg); }
    .ds-badge-neutral { color: var(--ds-muted); }
    .ds-badge-info { color: var(--ds-info-fg); border-color: transparent; background: var(--ds-info-bg); }
    .ds-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 8px; }
    .ds-stat { border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-surface); padding: 8px 10px; min-height: 62px; display: flex; flex-direction: column; justify-content: center; }
    .ds-stat-label { font-size: 12px; color: var(--ds-muted); }
    .ds-stat-value { font-size: 20px; font-weight: 650; line-height: 1.25; margin-top: 2px; }
    .ds-stages { display: flex; gap: 4px; flex-wrap: wrap; }
    .ds-stage { min-width: 0; max-width: 100%; box-sizing: border-box; padding: 3px 5px; height: 28px; border-radius: 5px; border: 1px solid var(--ds-border); font-size: 12px; display: inline-flex; align-items: center; justify-content: center; color: var(--ds-muted); flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ds-stage-active { border-color: var(--ds-accent); color: var(--ds-info-fg); background: var(--ds-info-bg); font-weight: 600; }
    .ds-stage-done { border-color: var(--ds-ok); color: var(--ds-ok); background: var(--ds-ok-bg); }
    .ds-stage-blocked { border-color: var(--ds-warn); color: var(--ds-warn); background: var(--ds-warn-bg); }
    .ds-btn { min-height: 30px; padding: 4px 10px; border: 1px solid var(--ds-border); border-radius: 6px; background: var(--ds-panel); color: var(--ds-fg); font-size: 12px; cursor: pointer; font-family: inherit; white-space: nowrap; }
    .ds-btn:hover:not(:disabled) { border-color: var(--ds-accent); }
    .ds-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .ds-btn-primary { background: var(--ds-accent); border-color: var(--ds-accent); color: #fff; font-weight: 600; }
    .ds-btn-danger { border-color: var(--ds-err); color: var(--ds-err); }
    .ds-btn-block { width: 100%; min-height: 34px; font-size: 13px; }
    .ds-btn-ghost { background: transparent; }
    .ds-icon-btn { border: 1px solid var(--ds-border); background: transparent; color: var(--ds-muted); border-radius: 5px; min-width: 26px; height: 24px; font-size: 11px; cursor: pointer; padding: 0 6px; }
    .ds-input, .ds-select, .ds-textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--ds-border); border-radius: 6px; background: var(--ds-panel); color: var(--ds-fg); font-family: inherit; font-size: 13px; padding: 7px 9px; }
    .ds-textarea { min-height: 70px; resize: vertical; }
    .ds-field { margin-bottom: 8px; min-width: 0; }
    .ds-field-label { font-size: 12px; color: var(--ds-muted); margin-bottom: 4px; display: block; }
    .ds-list { list-style: none; margin: 0; padding: 0; }
    .ds-list-item { border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-surface); padding: 9px 10px; min-height: 56px; margin-bottom: 8px; display: flex; flex-direction: column; justify-content: center; gap: 3px; min-width: 0; }
    .ds-list-item-btn { width: 100%; text-align: left; cursor: pointer; color: var(--ds-fg); font-family: inherit; }
    .ds-list-item-btn[aria-pressed="true"], .ds-list-item-btn:hover { border-color: var(--ds-accent); }
    .ds-list-title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ds-list-sub { font-size: 12px; color: var(--ds-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ds-warn-box { border: 1px solid var(--ds-warn); background: var(--ds-warn-bg); color: var(--ds-warn); border-radius: var(--ds-radius); padding: 8px 10px; font-size: 12px; margin-bottom: 8px; }
    .ds-warn-box strong { display: block; font-size: 13px; margin-bottom: 2px; }
    .ds-ok-box { border: 1px solid var(--ds-ok); background: var(--ds-ok-bg); color: var(--ds-ok); border-radius: var(--ds-radius); padding: 8px 10px; font-size: 12px; margin-bottom: 8px; }
    .ds-info-box { border: 1px solid var(--ds-border); background: var(--ds-surface); border-radius: var(--ds-radius); padding: 8px 10px; font-size: 12px; color: var(--ds-muted); margin-bottom: 8px; }
    .ds-settings-list .ds-settings-item { display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--ds-border); padding: 10px 0; }
    .ds-settings-list .ds-settings-item:last-child { border-bottom: 0; }
    .ds-settings-item-title { font-size: 13px; font-weight: 600; }
    .ds-settings-detail { padding: 6px 0 10px; border-bottom: 1px solid var(--ds-border); }
    .ds-search { position: relative; margin-bottom: 8px; }
    .ds-filter-row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
    .ds-chip { border: 1px solid var(--ds-border); background: var(--ds-panel); color: var(--ds-muted); border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
    .ds-chip[aria-pressed="true"] { border-color: var(--ds-accent); color: var(--ds-info-fg); background: var(--ds-info-bg); font-weight: 600; }
    .ds-source-row { display: flex; gap: 4px; flex-wrap: wrap; margin-bottom: 10px; }
    .ds-source-btn { flex: 1 1 auto; min-width: 64px; border: 1px solid var(--ds-border); background: var(--ds-panel); color: var(--ds-muted); border-radius: 6px; padding: 6px 8px; font-size: 12px; cursor: pointer; white-space: nowrap; }
    .ds-source-btn[aria-pressed="true"] { border-color: var(--ds-accent); color: var(--ds-fg); background: var(--ds-info-bg); font-weight: 600; }
    .ds-node-row { display: flex; align-items: center; gap: 8px; border: 1px solid var(--ds-border); border-radius: var(--ds-radius); padding: 8px 10px; margin-bottom: 8px; background: var(--ds-panel); }
    .ds-node-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ds-muted); flex: 0 0 auto; }
    .ds-node-dot-online { background: var(--ds-ok); }
    .ds-footer { display: flex; justify-content: space-between; gap: 8px; padding: 6px 14px 10px; font-size: 11px; color: var(--ds-muted); border-top: 1px solid var(--ds-border); }
    .ds-actions-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .ds-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45); display: flex; align-items: center; justify-content: center; padding: 12px; z-index: 20; }
    .ds-modal { width: min(432px, 100%); max-height: calc(100vh - 24px); overflow-y: auto; background: var(--ds-panel); color: var(--ds-fg); border: 1px solid var(--ds-border); border-radius: 10px; padding: 14px; box-shadow: 0 12px 32px rgba(0,0,0,0.25); }
    .ds-modal-title { font-size: 16px; font-weight: 650; margin: 0 0 2px; }
    .ds-modal-sub { font-size: 12px; color: var(--ds-muted); margin: 0 0 10px; }
    .ds-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
    .ds-receipt { border: 1px solid var(--ds-border); background: var(--ds-surface); border-radius: var(--ds-radius); padding: 8px 10px; margin-top: 8px; font-size: 12px; }
    .ds-receipt-row { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }
    .ds-receipt-key { color: var(--ds-muted); }
    .ds-receipt-unknown { border-color: var(--ds-warn); background: var(--ds-warn-bg); }
    .ds-mono-block { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: var(--ds-surface); border: 1px solid var(--ds-border); border-radius: 6px; padding: 8px; word-break: break-all; white-space: pre-wrap; }
    .ds-connector-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; }
    .ds-connector-row label { display: flex; align-items: center; gap: 6px; font-size: 13px; }
    .ds-empty { color: var(--ds-muted); font-size: 12px; padding: 8px 0; }
    @media (max-width: 380px) {
      .ds-wb-header { padding: 10px 14px 6px; }
      .ds-mode-switch { margin: 4px 14px 0; }
      .ds-tabs { margin: 8px 14px 0; }
      .ds-panels { padding: 10px 14px 6px; }
      .ds-footer { padding: 6px 14px 8px; }
      .ds-section-title { font-size: 17px; }
      .ds-kv { grid-template-columns: minmax(96px, 42%) minmax(0, 1fr); }
      .ds-stat-value { font-size: 18px; }
      .ds-btn { padding: 4px 8px; }
    }
  `;

  const root = document.createElement('div');
  root.className = 'ds-wb';
  root.setAttribute('data-testid', 'deepstack-workbench');

  const header = el('div', { class: 'ds-wb-header' },
    el('div', { class: 'ds-logo', text: 'DS' }),
    el('div', { class: 'ds-brand' },
      el('div', { class: 'ds-brand-title', text: 'DeepStack' }),
      el('div', { class: 'ds-brand-sub' }),
    ),
    el('button', { type: 'button', class: 'ds-settings-btn', id: 'ds-open-settings' }),
  );
  const subtitleEl = header.querySelector('.ds-brand-sub');
  const settingsBtn = header.querySelector('#ds-open-settings');

  const modeSwitch = el('div', { class: 'ds-mode-switch', role: 'tablist', 'aria-label': 'workbench view mode' });
  const modeButtons = {};
  for (const mode of ['local', 'remote']) {
    const btn = el('button', { type: 'button', class: 'ds-mode-btn', role: 'tab', 'data-mode-view': mode, 'aria-selected': 'false' });
    btn.addEventListener('click', () => {
      send({ type: 'set-view-mode', viewMode: mode });
      // optimistic local switch is not a role change; host persists the view mode.
      ui.pendingMode = mode;
      refreshUi();
    });
    modeButtons[mode] = btn;
    modeSwitch.append(btn);
  }

  const tabsNav = el('nav', { class: 'ds-tabs', role: 'tablist', 'aria-label': 'workbench tabs' });
  const tabButtons = {};
  for (const tab of TAB_IDS) {
    const btn = el('button', {
      type: 'button', class: 'ds-tab', role: 'tab', 'data-tab': tab, id: `ds-tab-${tab}`,
      'aria-selected': 'false', 'aria-controls': `ds-panel-${tab}`,
    });
    btn.addEventListener('click', () => {
      activeTab = tab;
      refreshUi();
    });
    btn.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const idx = TAB_IDS.indexOf(activeTab === 'settings' ? 'overview' : activeTab);
      const next = TAB_IDS[(idx + (event.key === 'ArrowRight' ? 1 : TAB_IDS.length - 1)) % TAB_IDS.length];
      activeTab = next;
      refreshUi();
      tabButtons[next]?.focus?.();
    });
    tabButtons[tab] = btn;
    tabsNav.append(btn);
  }

  const panelsHost = el('main', { class: 'ds-panels' });
  const footer = el('div', { class: 'ds-footer' },
    el('span', { class: 'ds-foot-left' }),
    el('span', { class: 'ds-foot-right' }),
  );
  const modalHost = el('div', { class: 'ds-modal-host' });

  root.append(header, modeSwitch, tabsNav, panelsHost, footer, modalHost);
  settingsBtn.addEventListener('click', () => {
    activeTab = activeTab === 'settings' ? 'overview' : 'settings';
    refreshUi();
  });

  // ------------------------------------------------------------------ shared small builders
  function sectionHeader(titleKey, subKey) {
    const d = dict();
    return [
      el('h2', { class: 'ds-section-title', text: d[titleKey] || titleKey }),
      subKey ? el('p', { class: 'ds-section-sub', text: d[subKey] || subKey }) : null,
    ];
  }

  function kvRow(key, valueNode) {
    return [el('div', { class: 'ds-k', text: key }), el('div', { class: 'ds-v' }, valueNode)];
  }

  function statusBadge(status) {
    const raw = status === null || status === undefined || status === '' ? 'UNKNOWN' : String(status);
    return badge(raw, statusTone(raw));
  }

  function taskStatusText(task, d) {
    const s = String(task?.status || '').toLowerCase();
    if (['terminal', 'done', 'history'].includes(s)) return { text: d.history, tone: 'neutral' };
    if (['dispatched', 'claimed', 'resumed', 'active', 'running', 'in_progress'].includes(s)) return { text: d.running, tone: 'info' };
    if (task?.bound) return { text: d.running, tone: 'info' };
    return { text: d.pending, tone: 'warn' };
  }

  function attentionText(code, d, detail) {
    if (code === 'recovery-problems' && Array.isArray(detail)) {
      if (detail.includes('review-identity-caller-declared')) {
        return lang === 'en'
          ? 'Reviewer identity is caller-declared (experimental), not independent proof.'
          : '评审身份为调用方声明（caller-declared）；仅作实验性参考，不构成独立证明。';
      }
      if (detail.includes('ci-evidence-unbound')) {
        return lang === 'en' ? 'CI evidence is unbound to the current task/candidate.' : 'CI 证据未绑定到当前任务或候选。';
      }
    }
    const map = {
      'evidence-mismatch': lang === 'en' ? 'Evidence does not match the current candidate; effective verdict is UNKNOWN.' : '证据与当前候选不匹配；当前有效结论为 UNKNOWN。',
      'ci-not-passed': lang === 'en' ? 'CI is not a current PASS; acceptance cannot be claimed.' : 'CI 尚未通过；不能宣称验收通过。',
      'ci-not-run': lang === 'en' ? 'CI has not run; acceptance cannot be claimed.' : 'CI 尚未运行；不能宣称验收通过。',
      'review-not-passed': lang === 'en' ? 'Independent review is not a current PASS.' : '独立评审尚未取得当前 PASS。',
      'advisor-waiting': lang === 'en' ? 'Advisor review is pending; the main model is waiting.' : '技术顾问正在审阅；主模型等待建议返回。',
      'recovery-problems': lang === 'en' ? 'Recovery issues need attention.' : '恢复诊断存在问题。',
      'review-identity-caller-declared': lang === 'en' ? 'Reviewer identity is caller-declared (experimental), not independent proof.' : '评审身份为调用方声明（caller-declared）；仅作实验性参考，不构成独立证明。',
      'no-bound-task': lang === 'en' ? 'No task is bound to the current session.' : '当前会话尚未绑定任务。',
      'connection-not-connected': lang === 'en' ? 'Control provider is not connected; cached state is not live.' : '控制连接未就绪；缓存状态不可作为实时结果。',
    };
    return map[code] || (lang === 'en' ? 'Needs attention.' : '需要关注。');
  }

  // ------------------------------------------------------------------ local pages
  function localOverview(view) {
    const d = dict();
    const ov = view.local.overview;
    const task = ov.task || {};
    const st = taskStatusText(task, d);
    const candidate = ov.candidate || {};
    const stageLabels = d.stages;
    const stageState = ov.stage || {};
    const attention = Array.isArray(ov.attention) ? ov.attention : [];
    const card = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-row-between' },
        el('div', { class: 'ds-grow' },
          el('div', { class: 'ds-card-title', text: task.taskId ? (task.title || task.taskId) : d.currentTask }),
          el('div', { class: 'ds-muted', text: task.taskId
            ? `${view.identity?.hostLabel || 'Pi-Web'} / ${task.taskId} · ${task.source === 'session' ? (lang === 'en' ? 'local session' : '本地会话') : task.source}`
            : d.noTaskSelected }),
        ),
        badge(st.text, st.tone),
      ),
    );
    const projection = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-card-title', text: d.projection }),
      el('div', { class: 'ds-kv' },
        ...kvRow(d.taskAttempt, el('span', { class: 'ds-mono', text: task.taskId ? `${task.taskId} / Attempt ${task.attempt ?? '—'}` : '—' })),
        ...kvRow(d.hostModel, el('span', { text: `${ov.hostModel?.host || '—'} / ${ov.hostModel?.model || '—'}` })),
        ...kvRow(d.writerLease, el('span', null, statusBadge(ov.lease?.status || 'UNKNOWN'), ov.lease?.owner ? ` · ${ov.lease.owner}` : '')),
        ...kvRow(d.candidateSha, el('span', { class: 'ds-mono', text: candidate.formed ? (candidate.head || candidate.tree || '—') : d.notFormed })),
        ...kvRow(d.stage, el('div', { class: 'ds-stages' },
          ...['goal', 'execution', 'verification', 'review', 'acceptance'].map((key) => {
            const state = stageState[key] || 'pending';
            return el('span', { class: `ds-stage ds-stage-${state}`, 'data-stage': key, 'data-stage-state': state, text: stageLabels[key] });
          }),
        )),
      ),
    );
    const attentionCard = el('div', { class: 'ds-card ds-card-surface' },
      el('div', { class: 'ds-card-title', text: d.attention }),
      ...(attention.length
        ? attention.map((a) => el('div', { class: 'ds-v', style: 'margin-top:4px', text: attentionText(a.code, d, a.detail) }))
        : [el('div', { class: 'ds-muted', text: '—' })]),
    );
    const actions = el('div', { class: 'ds-actions-row' },
      el('button', { type: 'button', class: 'ds-btn', 'data-action': 'goto-tasks', text: d.viewCurrentTask, onClick: () => { activeTab = 'tasks'; refreshUi(); } }),
      el('button', { type: 'button', class: 'ds-btn', 'data-action': 'goto-quality', text: d.viewQualityEvidence, onClick: () => { activeTab = 'quality'; refreshUi(); } }),
    );
    return [el('div', null, ...sectionHeader('currentTask', null)), card, projection, attentionCard, actions];
  }

  function localTasks(view) {
    const d = dict();
    const tasks = view.local.tasks || { sources: [], items: {} };
    const sources = Array.isArray(tasks.sources) ? tasks.sources.filter((s) => s.visible !== false) : [];
    if (!sources.some((s) => s.id === sourceTab)) sourceTab = sources[0]?.id || 'session';
    const sourceRow = el('div', { class: 'ds-source-row', role: 'group' },
      ...sources.map((src) => el('button', {
        type: 'button', class: 'ds-source-btn', 'data-source': src.id, 'aria-pressed': String(sourceTab === src.id),
        text: `${d.sources[src.id] || src.id}${typeof src.count === 'number' ? ` (${src.count})` : ''}`,
        onClick: () => { sourceTab = src.id; refreshUi(); },
      })),
    );
    const items = Array.isArray(tasks.items?.[sourceTab]) ? tasks.items[sourceTab] : [];
    const list = items.length
      ? el('ul', { class: 'ds-list' }, ...items.map((item) => {
        const st = taskStatusText(item, d);
        return el('li', { class: 'ds-list-item' },
          el('div', { class: 'ds-row-between' },
            el('div', { class: 'ds-grow ds-list-title', text: item.title || item.id || '—' }),
            badge(st.text, st.tone),
          ),
          el('div', { class: 'ds-list-sub', text: `${item.bound ? d.taskBound : d.taskUnbound}${item.attempt ? ` · Attempt ${item.attempt}` : ''}` }),
        );
      }))
      : el('div', { class: 'ds-empty', text: d.taskEmpty });
    const noteCard = el('div', { class: 'ds-info-box' },
      el('div', { style: 'font-weight:600;margin-bottom:2px', text: d.taskSourceNote }),
      el('div', { text: d.taskSourceNoteBody }),
    );
    return [
      ...sectionHeader('taskCenter', 'taskCenterSub'),
      sourceRow,
      list,
      noteCard,
    ];
  }

  function localCollaboration(view) {
    const d = dict();
    const adv = view.local.collaboration.advisor || {};
    const mode = adv.mode || 'off';
    const pending = adv.pending || { active: false };
    const history = Array.isArray(adv.history) ? adv.history : [];
    const activeBadge = mode === 'off' ? badge(d.advisorOff, 'neutral') : badge(d.advisorEnabled, 'ok');
    const modeSelect = select({
      class: 'ds-select', 'data-focus-key': 'advisor-mode', 'aria-label': d.advisorParticipation,
      onChange: (event) => { drafts.set('advisor-mode', event.target.value); send({ type: 'set-advisor-mode', mode: event.target.value }); },
    }, ['off', 'manual', 'bounded-auto'].map((m) => ({ value: m, label: d.modeOptions[m] })));
    modeSelect.value = ['off', 'manual', 'bounded-auto'].includes(mode) ? mode : 'off';
    drafts.set('advisor-mode', modeSelect.value);

    const advisorCard = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-row-between' },
        el('div', { class: 'ds-grow' },
          el('div', { class: 'ds-card-title', text: d.advisorTitle }),
          el('div', { class: 'ds-muted', text: d.advisorSub }),
        ),
        activeBadge,
      ),
      el('div', { class: 'ds-kv', style: 'margin-top:8px' },
        ...kvRow(d.advisorModel, el('span', { class: 'ds-mono', text: adv.model || '—' })),
        ...kvRow(d.advisorParticipation, modeSelect),
        ...kvRow(d.advisorInterval, el('span', { text: adv.intervalSteps ? `${adv.intervalSteps} / ${adv.finalReview ? (lang === 'en' ? 'on' : '开启') : (lang === 'en' ? 'off' : '关闭')}` : '—' })),
        ...kvRow(d.advisorSteps, el('span', { text: `${adv.steps ?? '—'} / ${adv.callsUsed ?? '—'} (max ${adv.maxCalls ?? '—'})` })),
        ...kvRow(d.advisorContext, el('span', { text: adv.contextShare || (lang === 'en' ? 'full session / authorized' : '完整会话 / 已授权') })),
      ),
      el('div', { class: 'ds-muted', style: 'margin-top:6px', text: d.advisorNote }),
    );

    const children = [el('div', null, ...sectionHeader('advisorTitle', 'advisorSub')), advisorCard];

    if (pending.active) {
      children.push(el('div', { class: 'ds-card', 'data-advisor-waiting': 'true' },
        el('div', { class: 'ds-row-between' },
          el('div', { class: 'ds-card-title', text: d.advisorWaitingTitle }),
          badge(d.advisorWaiting, 'warn'),
        ),
        el('div', { class: 'ds-muted', text: pending.trigger === 'final' ? (lang === 'en' ? 'Before final reply' : '最终回复前审阅') : (lang === 'en' ? `Every ${adv.intervalSteps || 10} steps / tools settled` : `每 ${adv.intervalSteps || 10} 步 / 工具已结束`) }),
        el('div', { class: 'ds-kv', style: 'margin-top:8px' },
          ...kvRow(d.advisorEngine, el('span', { text: d.advisorEngineValue })),
          ...kvRow(d.advisorTrigger, el('span', { text: pending.trigger === 'final' ? (lang === 'en' ? 'final review' : '最终审阅') : (lang === 'en' ? 'periodic / tools settled' : '定期 / 工具已结束') })),
          ...kvRow(d.advisorBudget, el('span', { text: `${adv.callsUsed ?? '—'} / ${adv.maxCalls ?? '—'}` })),
          ...kvRow(d.advisorWaited, el('span', { text: fmtDuration(pending.waitedSeconds) })),
        ),
        el('div', { class: 'ds-muted', style: 'margin-top:6px', text: d.advisorWaitingNote }),
        el('div', { class: 'ds-actions-row' },
          el('button', { type: 'button', class: 'ds-btn', 'data-action': 'advisor-cancel', text: d.cancelReview, onClick: () => send({ type: 'advisor-cancel' }) }),
        ),
      ));
    } else {
      children.push(el('div', { class: 'ds-card ds-card-surface' },
        el('div', { class: 'ds-card-title', text: d.advisorLastReview }),
        el('div', { class: 'ds-muted', text: adv.lastOutcome?.status === 'NO_CONCERNS'
          ? (lang === 'en' ? 'No material concerns.' : '无实质问题')
          : (adv.lastOutcome?.status || '—') }),
      ));
    }

    const historyBlock = el('div', { style: 'margin-top:8px' },
      ...(history.length
        ? history.slice(-5).map((h) => el('div', { class: 'ds-info-box' },
          el('div', { class: 'ds-row-between' },
            el('span', { class: 'ds-grow', text: h.question || h.id || '—' }),
            badge(h.status || 'UNKNOWN', statusTone(h.status)),
          ),
          h.recommendation ? el('div', { class: 'ds-muted', style: 'margin-top:3px', text: h.recommendation }) : null,
        ))
        : [el('div', { class: 'ds-empty', text: '—' })]),
    );
    const askInput = input({
      class: 'ds-input', type: 'text', 'data-focus-key': 'advisor-question', 'aria-label': d.advisorAsk,
      placeholder: d.advisorPlaceholder,
      onInput: (event) => drafts.set('advisor-question', event.target.value),
    });
    const askBlock = el('div', { class: 'ds-card', style: historyOpen ? '' : 'display:none' },
      el('div', { class: 'ds-card-title', text: d.advisorHistory }),
      historyBlock,
      el('div', { class: 'ds-field', style: 'margin-top:10px' },
        el('label', { class: 'ds-field-label', text: d.advisorAsk }),
        askInput,
      ),
      el('div', { class: 'ds-actions-row' },
        el('button', {
          type: 'button', class: 'ds-btn', 'data-action': 'advisor-send', text: d.advisorSend,
          onClick: () => {
            const q = (drafts.get('advisor-question') || askInput.value || '').trim();
            if (!q) return;
            send({ type: 'advisor-consult', question: q });
            drafts.set('advisor-question', '');
            askInput.value = '';
            refreshUi();
          },
        }),
      ),
    );
    children.push(el('div', { class: 'ds-card ds-card-surface', style: 'padding:8px 12px' },
      el('div', { class: 'ds-row-between' },
        el('span', { class: 'ds-muted', text: d.advisorHistoryBtn }),
        el('button', {
          type: 'button', class: 'ds-icon-btn', 'data-action': 'toggle-advisor-history',
          'aria-expanded': String(historyOpen),
          text: historyOpen ? d.closeBtn : d.edit,
          onClick: () => { historyOpen = !historyOpen; refreshUi(); },
        }),
      ),
    ));
    children.push(askBlock);
    return children;
  }

  function mismatchBlock(view, d) {
    const local = view.viewMode !== 'remote';
    const mismatch = local ? view.local.quality.mismatch : view.remote.quality.mismatch;
    if (!mismatch?.detected) return null;
    const block = el('div', { class: 'ds-card ds-warn-box', 'data-evidence-mismatch': 'true' },
      el('strong', { text: `${d.evidenceMismatch} · ${d.staleBadge}` }),
      el('div', { class: 'ds-kv', style: 'margin-top:6px' },
        ...kvRow(d.currentTree, el('span', { class: 'ds-mono', text: mismatch.currentTree || '—' })),
        ...kvRow(d.historyTree, el('span', { class: 'ds-mono', text: mismatch.evidenceTree || '—' })),
        ...kvRow(d.rawCi, el('span', null, badge(mismatch.rawStatus || '—', statusTone(mismatch.rawStatus)))),
        ...kvRow(d.effectiveVerdict, el('span', null, badge(mismatch.effectiveStatus || 'UNKNOWN', 'warn'))),
      ),
      el('div', { style: 'margin-top:6px', text: d.mismatchWarn }),
      el('div', { class: 'ds-actions-row' },
        el('button', {
          type: 'button', class: 'ds-btn', 'data-action': 'view-evidence-source', text: d.viewEvidenceSource,
          onClick: () => { evidenceDetailOpen = !evidenceDetailOpen; refreshUi(); },
        }),
        el('button', { type: 'button', class: 'ds-btn', 'data-formal-unavailable': 'true', text: d.formalUnavailable, disabled: true }),
      ),
      evidenceDetailOpen ? el('div', { class: 'ds-mono-block', style: 'margin-top:8px', text: JSON.stringify({
        current: { tree: mismatch.currentTree, sha: view.local?.quality?.candidate?.head || view.remote?.quality?.candidate?.head || null },
        evidence: { tree: mismatch.evidenceTree, rawStatus: mismatch.rawStatus, binding: mismatch.binding, reasons: mismatch.reasons || [] },
        effective: { status: mismatch.effectiveStatus },
      }, null, 2) }) : null,
    );
    return block;
  }

  function localQuality(view) {
    const d = dict();
    const q = view.local.quality;
    const cand = q.candidate || {};
    const checks = Array.isArray(q.checks) ? q.checks : [];
    const headerCard = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-card-title', text: d.currentCandidate }),
      el('div', { class: 'ds-kv' },
        ...kvRow(d.candidateSha, el('span', { class: 'ds-mono', text: cand.head || d.notFormed })),
        ...kvRow(d.candidateTree, el('span', { class: 'ds-mono', text: cand.tree || d.notFormed })),
        ...kvRow(d.attempt, el('span', { text: cand.attempt ?? '—' })),
      ),
    );
    const checkCard = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-card-title', text: d.verificationItems }),
      ...checks.map((check) => el('div', { class: 'ds-row-between', style: 'padding:4px 0', 'data-check': check.id, 'data-check-status': check.status },
        el('span', { class: 'ds-v', text: (d.checks && d.checks[check.id]) || check.id }),
        el('span', { class: 'ds-row' },
          check.id === 'review' && check.detail?.identityTrust === 'caller-declared' ? badge('caller-declared', 'warn') : null,
          check.rawStatus && check.rawStatus !== check.status ? badge(`raw ${check.rawStatus}`, statusTone(check.rawStatus)) : null,
          statusBadge(check.status),
        ),
      )),
    );
    const warnings = Array.isArray(q.warnings) ? q.warnings : [];
    const warningCard = el('div', { class: 'ds-card ds-card-surface' },
      el('div', { class: 'ds-card-title', text: d.evidenceWarnings }),
      ...(warnings.length
        ? warnings.map((w) => el('div', { class: 'ds-v', text: attentionText(w, d) }))
        : [el('div', { class: 'ds-muted', text: '—' })]),
    );
    return [
      ...sectionHeader('qualityTitle', null),
      headerCard,
      mismatchBlock(view, d),
      checkCard,
      warningCard,
    ];
  }

  function metricCard(label, value) {
    return el('div', { class: 'ds-stat' },
      el('div', { class: 'ds-stat-label', text: label }),
      el('div', { class: 'ds-stat-value', text: value }),
    );
  }

  function localInsights(view) {
    const d = dict();
    const ins = view.local.insights || {};
    const m = ins.metrics || {};
    const stats = el('div', { class: 'ds-stats' },
      metricCard(d.metrics.mainInput, fmtTokens(m.mainInput)),
      metricCard(d.metrics.mainOutput, fmtTokens(m.mainOutput)),
      metricCard(d.metrics.advisorTokens, fmtTokens(m.advisorTokens)),
      metricCard(d.metrics.totalCost, m.totalCost === null || m.totalCost === undefined ? '—' : String(m.totalCost)),
      metricCard(d.metrics.cacheHitRate, fmtPct(m.cacheHitRate)),
      metricCard(d.metrics.runtimeSeconds, fmtDuration(m.runtimeSeconds)),
    );
    const rows = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-kv' },
        ...kvRow(d.toolCalls, el('span', { text: m.toolCalls === null || m.toolCalls === undefined ? '—' : `${m.toolCalls}${lang === 'zh' ? ' 次' : ''}` })),
        ...kvRow(d.checkpoint, el('span', { text: ins.checkpoint || '—' })),
        ...kvRow(d.usageSource, el('span', { text: ins.usageSource || '—' })),
      ),
      el('div', { class: 'ds-muted', style: 'margin-top:6px', text: d.insightNote }),
    );
    return [
      ...sectionHeader('insightTitle', 'insightSub'),
      stats,
      rows,
    ];
  }

  // ------------------------------------------------------------------ remote pages
  function staleBanner(view, d) {
    const conn = view.remote.connection || {};
    if (conn.fresh) return null;
    return el('div', null,
      el('div', { class: 'ds-warn-box', 'data-stale-banner': 'true' },
        el('strong', { text: d.staleTitle }),
        el('div', { text: `${d.lastSync} ${fmtTime(conn.lastSyncAt, view.locale)}${conn.lastSyncAt ? '' : ' · —'}` }),
        el('div', { class: 'ds-row', style: 'margin-top:4px' }, badge(d.staleBadge, 'warn')),
        el('div', { style: 'margin-top:4px', text: d.staleLine1 }),
        el('div', { text: d.staleLine2 }),
      ),
      el('div', { class: 'ds-card' },
        el('div', { class: 'ds-kv' },
          ...kvRow(d.remoteTask, el('span', { text: 'UNKNOWN' })),
          ...kvRow(d.remoteWriter, el('span', { text: 'UNKNOWN' })),
          ...kvRow(d.ciReviewHistorical, el('span', { text: d.historicalOnly })),
        ),
      ),
      el('div', { class: 'ds-actions-row' },
        el('button', { type: 'button', class: 'ds-btn', 'data-action': 'reconnect', text: d.reconnect, onClick: () => send({ type: 'refresh' }) }),
        el('button', { type: 'button', class: 'ds-btn', 'data-control-disabled': 'true', text: d.controlUnavailable, disabled: true }),
      ),
    );
  }

  function remoteOverview(view) {
    const d = dict();
    const conn = view.remote.connection || {};
    const ov = view.remote.overview || {};
    const header = sectionHeader('remoteOverview', null);
    const subtitle = el('p', { class: 'ds-section-sub', text: `${d.allProjects} · ${d.updatedAt} ${fmtTime(ov.updatedAt, view.locale)}` });
    if (!conn.fresh) {
      return [el('div', null, ...header, subtitle), staleBanner(view, d)];
    }
    const counts = ov.counts || {};
    const stats = el('div', { class: 'ds-stats' },
      metricCard(d.countRunning, counts.running === null || counts.running === undefined ? '—' : String(counts.running)),
      metricCard(d.countIntervention, counts.intervention === null || counts.intervention === undefined ? '—' : String(counts.intervention)),
      metricCard(d.countQueued, counts.queued === null || counts.queued === undefined ? '—' : String(counts.queued)),
      metricCard(d.countReview, counts.review === null || counts.review === undefined ? '—' : String(counts.review)),
    );
    const projects = Array.isArray(ov.projects) ? ov.projects : [];
    const projectList = projects.length
      ? el('ul', { class: 'ds-list' }, ...projects.map((p) => el('li', { class: 'ds-list-item' },
        el('div', { class: 'ds-row-between' },
          el('div', { class: 'ds-grow ds-list-title', text: p.name || p.id || '—' }),
          badge(p.status || 'UNKNOWN', statusTone(p.status)),
        ),
        el('div', { class: 'ds-list-sub', text: [p.host, p.attempt ? `Attempt ${p.attempt}` : null, p.note].filter(Boolean).join(' · ') || '—' }),
      )))
      : el('div', { class: 'ds-empty', text: '—' });
    const attention = Array.isArray(ov.attention) ? ov.attention : [];
    const attentionCard = el('div', { class: 'ds-card ds-card-surface' },
      el('div', { class: 'ds-card-title', text: d.attentionRequired }),
      ...(attention.length
        ? attention.map((a) => el('div', { class: 'ds-v', text: (typeof a.detail === 'string' && a.detail) || attentionText(a.code, d, a.detail) }))
        : [el('div', { class: 'ds-muted', text: '—' })]),
    );
    return [el('div', null, ...header, subtitle), stats, projectList, attentionCard];
  }

  function remoteTasks(view) {
    const d = dict();
    const conn = view.remote.connection || {};
    const tasks = view.remote.tasks?.items || [];
    const query = searchQuery.toLowerCase();
    const filtered = tasks.filter((task) => {
      if (query) {
        const hay = `${task.id || ''} ${task.title || ''} ${task.project || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (remoteFilter === 'all') return true;
      const s = String(task.status || '').toUpperCase();
      if (remoteFilter === 'running') return ['RUNNING', 'EXECUTING'].includes(s);
      if (remoteFilter === 'blocked') return ['BLOCKED', 'INTERVENTION'].includes(s);
      if (remoteFilter === 'queued') return ['QUEUED', 'PENDING'].includes(s);
      return true;
    });
    const searchInput = input({
      class: 'ds-input', type: 'search', 'data-focus-key': 'task-search', 'aria-label': d.searchPlaceholder,
      placeholder: d.searchPlaceholder, value: searchQuery,
      onInput: (event) => { searchQuery = event.target.value; drafts.set('task-search', event.target.value); refreshUi(); },
    });
    const filterRow = el('div', { class: 'ds-filter-row' },
      ...['all', 'running', 'blocked', 'queued'].map((f) => el('button', {
        type: 'button', class: 'ds-chip', 'data-filter': f, 'aria-pressed': String(remoteFilter === f),
        text: d.filters[f],
        onClick: () => { remoteFilter = f; refreshUi(); },
      })),
    );
    const list = filtered.length
      ? el('ul', { class: 'ds-list' }, ...filtered.map((task) => el('li', null,
        el('button', {
          type: 'button', class: 'ds-list-item ds-list-item-btn', 'data-task-id': task.id || '',
          'aria-pressed': String(selectedRemoteTask(view)?.id === task.id),
          onClick: () => { ui.selectedTaskId = task.id; activeTab = 'collaboration'; refreshUi(); },
        },
          el('div', { class: 'ds-row-between' },
            el('div', { class: 'ds-grow ds-list-title', text: task.title || task.id || '—' }),
            statusBadge(task.status),
          ),
          el('div', { class: 'ds-list-sub', text: `${task.project || '—'} / Attempt ${task.attempt ?? '—'}` }),
        ),
      )))
      : el('div', { class: 'ds-empty', text: '—' });
    const proposeDisabled = !conn.fresh || !cap(view, 'propose').supported || !writesAllowed(view);
    const actions = el('div', { class: 'ds-actions-row' },
      el('button', {
        type: 'button', class: 'ds-btn ds-btn-primary ds-btn-block', 'data-action': 'open-proposal',
        text: d.newProposal, disabled: proposeDisabled,
        onClick: () => {
          ui.proposal = {
            commandId: newId('proposal'),
            taskId: `T-${Math.floor(Math.random() * 900 + 100)}`,
            projectId: (view.remote.overview?.projects || [])[0]?.id || '',
            goal: '', scope: '', acceptance: '', sent: false,
          };
          ui.modal = { type: 'proposal' };
          refreshUi();
        },
      }),
    );
    return [
      ...sectionHeader('remoteTasks', 'remoteAuthority'),
      searchInput,
      filterRow,
      list,
      actions,
    ];
  }

  function receiptView(view, receipt, d) {
    const st = receipt.state || 'unknown';
    const stages = receipt.stages || {};
    const unknown = st === 'unknown' || receipt.unknown === true;
    const stageLine = unknown
      ? el('div', { class: 'ds-warn-box', style: 'margin-top:6px', 'data-unknown-receipt': 'true' },
        el('div', { class: 'ds-row-between' },
          el('span', { class: 'ds-muted', text: d.stageDelivered }),
          badge('UNKNOWN', 'warn'),
        ),
        el('strong', { style: 'margin-top:4px', text: d.timeoutWarn }),
        el('div', { text: d.timeoutBody }),
      )
      : el('div', { class: 'ds-kv', style: 'margin-top:6px' },
        ...kvRow(d.stageSubmitted, el('span', null, badge(stages.submitted ? d.submitted : '—', stages.submitted ? 'neutral' : 'neutral'))),
        ...kvRow(d.stageAccepted, el('span', null, badge(stages.accepted ? d.accepted : '—', stages.accepted ? 'ok' : 'neutral'))),
        ...kvRow(d.stageDelivered, el('span', null, badge(stages.delivered ? d.deliveredEffected : (st === 'effected' ? d.deliveredEffected : '—'), stages.delivered || st === 'effected' ? 'ok' : 'neutral'))),
      );
    return el('div', { class: `ds-receipt${unknown ? ' ds-receipt-unknown' : ''}`, 'data-receipt-id': receipt.commandId || '', 'data-receipt-state': st },
      el('div', { class: 'ds-row-between' },
        el('span', { class: 'ds-mono', text: `${receipt.commandId || '—'} · ${d.actions[receipt.kind] || receipt.kind || '—'}` }),
        badge(d.stateLabels[st] || st, statusTone(st)),
      ),
      el('div', { class: 'ds-muted', style: 'margin-top:2px', text: `${d.target}: ${receipt.target?.taskId || '—'} / Attempt ${receipt.target?.attempt ?? '—'}${receipt.reason ? ` · ${receipt.reason}` : ''}` }),
      stageLine,
      unknown ? el('div', { class: 'ds-actions-row' },
        el('button', { type: 'button', class: 'ds-btn', 'data-action': 'reconcile', text: d.reconcile, onClick: () => send({ type: 'controller-reconcile', commandId: receipt.commandId }) }),
        el('button', { type: 'button', class: 'ds-btn', 'data-action': 'resubmit-disabled', text: d.resubmit, disabled: true }),
      ) : null,
    );
  }

  function openConfirm(view, kind, task, instruction) {
    const d = dict();
    const capInfo = cap(view, kind);
    if (!writesAllowed(view)) return;
    if (!capInfo.supported) {
      ui.connectionMessage = `${d.noCapability}${capInfo.reason || kind}`;
      refreshUi();
      return;
    }
    const payload = kind === 'message' ? { instruction: (instruction || '').trim() } : {};
    if (kind === 'message' && !payload.instruction) return;
    const commandId = newId(kind === 'message' ? 'msg' : 'cmd');
    ui.modal = {
      type: 'confirm',
      commandKind: kind,
      commandId,
      target: { taskId: task?.id, attempt: task?.attempt ?? null },
      candidate: task?.candidateHead || view.remote.quality.candidate.head || null,
      payload,
      sent: false,
    };
    refreshUi();
  }

  function remoteCollaboration(view) {
    const d = dict();
    const conn = view.remote.connection || {};
    const task = selectedRemoteTask(view);
    const receipts = Array.isArray(view.remote.collaboration.receipts) ? view.remote.collaboration.receipts : [];
    const latest = receipts.slice(0, 4);
    const unknown = receipts.find((r) => r.state === 'unknown') || (view.states?.commandUnknown ? view.unknownReceipt : null);
    const children = [...sectionHeader('interventionTitle', null)];
    if (!conn.fresh) {
      children.push(staleBanner(view, d));
      return children;
    }
    if (!task) {
      children.push(el('div', { class: 'ds-card' }, el('div', { class: 'ds-muted', text: d.noTaskSelected })));
    } else {
      const taskCard = el('div', { class: 'ds-card' },
        el('div', { class: 'ds-row-between' },
          el('div', { class: 'ds-grow' },
            el('div', { class: 'ds-card-title', text: task.title || d.taskBlocked }),
            el('div', { class: 'ds-muted', text: `${task.project || '—'} / ${task.id || '—'} / Attempt ${task.attempt ?? '—'}` }),
          ),
          statusBadge(task.status),
        ),
        el('div', { class: 'ds-kv', style: 'margin-top:8px' },
          ...kvRow(d.taskBlocked, el('span', { text: task.blockReason || '—' })),
          ...kvRow(d.workerHost, el('span', { text: `${view.remote.collaboration.worker?.id || '—'} / ${task.host || view.remote.collaboration.worker?.host || '—'}` })),
          ...kvRow(d.actualAuth, el('span', { text: task.authorization || '—' })),
        ),
      );
      children.push(taskCard);
    }
    const writable = writesAllowed(view) && Boolean(task);
    const messageCap = cap(view, 'message');
    const pauseCap = cap(view, 'pause');
    const stopCap = cap(view, 'stop');
    const instructionArea = textarea({
      class: 'ds-textarea', 'data-focus-key': 'supplement-instruction', 'aria-label': d.instructionLabel,
      placeholder: d.instructionPlaceholder,
      onInput: (event) => { ui.instruction = event.target.value; drafts.set('supplement-instruction', event.target.value); },
    });
    const instructionBlock = el('div', { class: 'ds-card' },
      el('label', { class: 'ds-field-label', text: d.instructionLabel }),
      instructionArea,
      el('div', { class: 'ds-actions-row' },
        el('button', {
          type: 'button', class: 'ds-btn', 'data-action': 'preview-message',
          text: d.previewConfirm, disabled: !(writable && messageCap.supported),
          title: !messageCap.supported ? `${d.noCapability}${messageCap.reason}` : undefined,
          onClick: () => openConfirm(view, 'message', task, ui.instruction),
        }),
        el('button', {
          type: 'button', class: 'ds-btn', 'data-action': 'pause-task',
          text: d.requestPause, disabled: !(writable && pauseCap.supported),
          title: !pauseCap.supported ? `${d.noCapability}${pauseCap.reason}` : undefined,
          onClick: () => openConfirm(view, 'pause', task),
        }),
        el('button', {
          type: 'button', class: 'ds-btn ds-btn-danger', 'data-action': 'stop-task',
          text: d.requestStop, disabled: !(writable && stopCap.supported),
          title: !stopCap.supported ? `${d.noCapability}${stopCap.reason}` : undefined,
          onClick: () => openConfirm(view, 'stop', task),
        }),
      ),
      !writable ? el('div', { class: 'ds-muted', style: 'margin-top:6px', text: conn.fresh ? d.allDenied : d.staleLine1 }) : null,
      ui.connectionMessage ? el('div', { class: 'ds-warn-box', style: 'margin-top:8px', text: ui.connectionMessage }) : null,
    );
    children.push(instructionBlock);

    if (unknown) {
      children.push(el('div', { class: 'ds-card', 'data-unknown-receipt-card': 'true' },
        el('div', { class: 'ds-card-title', text: d.receiptUnknownTitle }),
        receiptView(view, unknown, d),
      ));
    }
    children.push(el('div', { class: 'ds-card' },
      el('div', { class: 'ds-card-title', text: d.receipt }),
      el('div', { class: 'ds-muted', text: d.receiptNote }),
      ...(latest.length ? latest.map((r) => receiptView(view, r, d)) : [el('div', { class: 'ds-empty', text: '—' })]),
    ));
    return children;
  }

  function remoteQuality(view) {
    const d = dict();
    const conn = view.remote.connection || {};
    const q = view.remote.quality;
    const child = sec => el('div', { style: 'display:flex;flex-direction:column;gap:2px' },
      el('span', { class: 'ds-muted', text: sec.label }),
      sec.value,
    );
    const children = [...sectionHeader('remoteQuality', null)];
    if (!conn.fresh) {
      children.push(staleBanner(view, d));
      return children;
    }
    const checks = Array.isArray(q.checks) ? q.checks : [];
    const checkLabel = (id) => {
      const map = { ci: d.productCi, review: d.reviewer, 'formal-acceptance': d.acceptanceLabel, 'candidate-binding': d.candidateBinding };
      return map[id] || id;
    };
    const candCard = el('div', { class: 'ds-card' },
      el('div', { class: 'ds-card-title', text: `${q.candidate?.taskId || '—'} / Attempt ${q.candidate?.attempt ?? '—'}` }),
      el('div', { class: 'ds-kv' },
        ...kvRow(d.candidateShaTree, el('span', { class: 'ds-mono', text: `${q.candidate?.head || '—'} / ${q.candidate?.tree || '—'}` })),
        ...checks.map((check) => kvRow(checkLabel(check.id), el('span', null,
          check.rawStatus && check.rawStatus !== check.status ? badge(`raw ${check.rawStatus}`, statusTone(check.rawStatus)) : null,
          statusBadge(check.status),
        ))),
      ),
      q.authoritativeLink ? el('div', { class: 'ds-actions-row' },
        /^https?:\/\//.test(q.authoritativeLink)
          ? el('a', { class: 'ds-btn', href: q.authoritativeLink, target: '_blank', rel: 'noopener noreferrer', text: d.openEvidenceLink })
          : el('span', { class: 'ds-muted', text: q.authoritativeLink }),
      ) : null,
    );
    children.push(candCard);
    children.push(mismatchBlock(view, d));
    children.push(el('div', { class: 'ds-warn-box' },
      el('strong', { text: d.remediation }),
      el('div', { text: lang === 'en' ? 'Independent review found uncovered failure scenarios. CI passing cannot replace formal acceptance.' : '独立评审发现未覆盖的故障场景。CI 通过不能替代正式接收。' }),
      el('div', { style: 'margin-top:4px', text: d.acceptanceLabel + ': ' + (q.formalAcceptance || 'NOT_QUALIFIED') }),
    ));
    return children;
  }

  function remoteInsights(view) {
    const d = dict();
    const ins = view.remote.insights || {};
    const nodes = Array.isArray(ins.nodes) ? ins.nodes : [];
    const children = [...sectionHeader('remoteInsights', 'remoteInsightsSub')];
    const nodeRows = nodes.length ? nodes.map((node) => el('div', { class: 'ds-node-row' },
      el('span', { class: `ds-node-dot${node.status === 'ONLINE' ? ' ds-node-dot-online' : ''}` }),
      el('div', { class: 'ds-grow' },
        el('div', { class: 'ds-list-title', text: `${node.label || node.id || '—'} · ${node.host || '—'}` }),
        el('div', { class: 'ds-muted', text: node.heartbeatSeconds !== null && node.heartbeatSeconds !== undefined
          ? `${d.heartbeat} ${node.heartbeatSeconds} ${d.secondsAgo}${node.activity ? ` / ${node.activity}` : ''}`
          : (node.activity || '—') }),
      ),
      badge(node.status === 'ONLINE' ? d.online : (node.status === 'OFFLINE' ? d.offline : d.nodeUnknown), node.status === 'ONLINE' ? 'ok' : 'warn'),
    )) : [el('div', { class: 'ds-empty', text: '—' })];
    children.push(...nodeRows);
    children.push(el('div', { class: 'ds-stats' },
      metricCard(d.roundCost, ins.costThisRound === null || ins.costThisRound === undefined ? '—' : String(ins.costThisRound)),
      metricCard(d.eventLag, ins.eventLagMs === null || ins.eventLagMs === undefined ? '—' : `${ins.eventLagMs} ms`),
    ));
    children.push(el('div', { class: 'ds-card' },
      el('div', { class: 'ds-kv' },
        ...kvRow(d.stateSource, el('span', { text: ins.stateSource || '—' })),
      ),
      el('div', { class: 'ds-muted', style: 'margin-top:6px', text: d.remoteInsightNote }),
    ));
    return children;
  }

  // ------------------------------------------------------------------ settings
  function settingsSection(id, titleKey, valueNode, detailNode, actionLabelKey) {
    const d = dict();
    const open = expandedSettings.has(id);
    return el('div', { class: 'ds-settings-block', 'data-settings-section': id },
      el('div', { class: 'ds-settings-item' },
        el('div', { class: 'ds-grow' },
          el('div', { class: 'ds-settings-item-title', text: d[titleKey] }),
          el('div', { class: 'ds-muted', text: valueNode }),
        ),
        el('button', {
          type: 'button', class: 'ds-icon-btn', 'data-action': 'toggle-settings-section', 'data-section': id,
          'aria-expanded': String(open), text: open ? d.closeBtn : (d[actionLabelKey] || d.edit),
          onClick: () => {
            if (expandedSettings.has(id)) expandedSettings.delete(id);
            else expandedSettings.add(id);
            refreshUi();
          },
        }),
      ),
      open && detailNode ? el('div', { class: 'ds-settings-detail' }, detailNode) : null,
    );
  }

  function settingsPanel(view) {
    const d = dict();
    const s = view.settings || view.local?.settings || {};
    const conn = view.remote.connection || {};
    const isRemote = view.viewMode === 'remote';
    const langSelect = select({
      class: 'ds-select', 'data-focus-key': 'settings-language', 'aria-label': d.language,
      onChange: (event) => {
        lang = event.target.value === 'en' ? 'en' : 'zh';
        lastViewLocale = lang;
        ui.manualLang = true;
        drafts.set('settings-language', lang);
        send({ type: 'set-locale', locale: lang });
        refreshUi();
      },
    }, [{ value: 'zh', label: d.langZh }, { value: 'en', label: d.langEn }]);
    langSelect.value = lang;
    drafts.set('settings-language', lang);

    const advisorMode = s.advisor?.mode || 'off';
    const advSelect = select({
      class: 'ds-select', 'data-focus-key': 'settings-advisor-mode', 'aria-label': d.advisorModeLabel,
      onChange: (event) => send({ type: 'set-advisor-mode', mode: event.target.value }),
    }, ['off', 'manual', 'bounded-auto'].map((m) => ({ value: m, label: d.modeOptions[m] })));
    advSelect.value = ['off', 'manual', 'bounded-auto'].includes(advisorMode) ? advisorMode : 'off';
    drafts.set('settings-advisor-mode', advSelect.value);

    const connectors = s.connectors || { github: { enabled: false }, ops: { enabled: false } };
    const githubToggle = el('input', {
      type: 'checkbox', checked: connectors.github?.enabled === true, 'data-focus-key': 'connector-github',
      onChange: (event) => send({ type: 'set-connectors', connectors: { github: event.target.checked, ops: connectors.ops?.enabled === true } }),
    });
    const opsToggle = el('input', {
      type: 'checkbox', checked: connectors.ops?.enabled === true, 'data-focus-key': 'connector-ops',
      onChange: (event) => send({ type: 'set-connectors', connectors: { github: connectors.github?.enabled === true, ops: event.target.checked } }),
    });

    const provider = isRemote
      ? (view.remote.settings?.control?.providerKind === 'external' ? 'external' : (conn.providerId === 'local' ? 'local' : 'none'))
      : (conn.providerId === 'local' ? 'local' : 'none');
    const providerLocked = provider === 'external';
    const providerOptions = [
      ...(providerLocked ? [{ value: 'external', label: `OPS · ${conn.providerId || 'external'}` }] : []),
      { value: 'none', label: d.providerNone },
      { value: 'local', label: d.providerLocal },
    ];
    const providerSelect = select({
      class: 'ds-select', 'data-focus-key': 'control-provider', 'aria-label': d.controlProvider,
      ...(providerLocked ? { disabled: true, 'aria-disabled': 'true' } : {}),
      onChange: (event) => {
        if (providerLocked) return;
        drafts.set('control-provider', event.target.value);
        send({ type: 'controller-set-provider', provider: event.target.value });
      },
    }, providerOptions);
    providerSelect.value = providerOptions.some((o) => o.value === provider) ? provider : 'none';
    drafts.set('control-provider', providerSelect.value);

    const caps = (view.remote.capabilities || {});
    const capabilityText = CAP_KINDS.map((k) => `${k}:${caps[k]?.supported ? (lang === 'en' ? 'yes' : '可') : (lang === 'en' ? 'no' : '不可')}`).join(' · ');

    const generalDetail = el('div', null,
      el('div', { class: 'ds-field' },
        el('label', { class: 'ds-field-label', text: d.language }),
        langSelect,
      ),
      el('div', { class: 'ds-field' },
        el('label', { class: 'ds-field-label', text: d.theme }),
        el('div', { class: 'ds-v', text: d.themeHost }),
      ),
      el('div', { class: 'ds-muted', text: d.saveHint }),
    );
    const hostDetail = el('div', { class: 'ds-kv' },
      ...kvRow(d.hostModel, el('span', { text: `${view.host?.host || '—'} / ${view.host?.model || '—'}` })),
      ...kvRow(d.role, el('span', { text: isRemote ? (view.remote.identity?.role || '—') : d.localRole })),
      ...kvRow(d.settingsScope, el('span', { text: s.scope || '—' })),
    );
    const modelDetail = el('div', { class: 'ds-kv' },
      ...kvRow(d.advisorModeLabel, advSelect),
      ...kvRow(d.advisorModel, el('span', { class: 'ds-mono', text: s.model?.advisorModel || '—' })),
      ...kvRow(d.advisorModel, el('span', { text: s.model?.known ? (lang === 'en' ? 'host registry' : '宿主注册表') : '—' })),
    );
    const connectorDetail = el('div', null,
      el('div', { class: 'ds-connector-row' },
        el('label', null, githubToggle, el('span', { text: d.githubConnector })),
        el('span', { class: 'ds-muted', text: connectors.github?.enabled ? d.enabled : d.disabled }),
      ),
      el('div', { class: 'ds-connector-row' },
        el('label', null, opsToggle, el('span', { text: d.opsConnector })),
        el('span', { class: 'ds-muted', text: connectors.ops?.enabled ? d.enabled : d.disabled }),
      ),
      el('div', { class: 'ds-muted', text: d.settingsConnectorsDesc }),
    );
    const privacyDetail = el('div', { class: 'ds-kv' },
      ...kvRow(d.externalSharing, el('span', { text: d.deniedByDefault })),
      ...kvRow(d.writeCred, el('span', { text: d.credValue })),
      ...kvRow(d.managedStatus, el('span', { class: 'ds-mono', text: 'NOT_QUALIFIED' })),
    );
    const sources = Array.isArray(s.diagnostics?.configSources) ? s.diagnostics.configSources : [];
    const versionDetail = el('div', { class: 'ds-kv' },
      ...kvRow(d.usageSource, el('span', { class: 'ds-mono', text: view.version || '—' })),
      ...kvRow(d.hostModel, el('span', { text: `${view.identity?.hostLabel || 'Pi-Web'} / ${view.identity?.profile || s.host?.profile || view.identity?.repoRoot || '—'}` })),
      ...kvRow(d.operation, el('span', { text: (sources.length ? sources.map((src) => src.layer).join(' → ') : (s.diagnostics?.configState || '—')) })),
      ...kvRow(d.receiptState, el('span', { class: 'ds-mono', text: s.diagnostics?.build?.manifestSha256 ? s.diagnostics.build.manifestSha256.slice(0, 16) : '—' })),
    );

    const remoteConnection = isRemote ? el('div', { class: 'ds-card', 'data-remote-connection': 'true' },
      el('div', { class: 'ds-card-title', text: d.remoteConn }),
      el('div', { class: 'ds-muted', style: 'margin-bottom:8px', text: d.remoteConnSub }),
      el('div', { class: 'ds-kv' },
        ...kvRow(d.controlProvider, providerSelect),
        ...kvRow(d.connectionRef, el('span', { class: 'ds-mono', text: conn.connectionRef || '—' })),
        ...kvRow(d.role, el('span', { class: 'ds-mono', text: view.remote.identity?.role || '—' })),
        ...kvRow(d.authCaps, el('span', { text: capabilityText })),
        ...kvRow(d.writeCred, el('span', { text: d.credValue })),
        ...kvRow(d.testConnResult, el('span', null, badge(conn.status === 'CONNECTED' ? d.connected : d.disconnected, statusTone(conn.status)),
          conn.providerId && conn.providerId !== 'none' ? ` · ${conn.providerId}` : '')),
      ),
      el('div', { class: 'ds-actions-row' },
        el('button', { type: 'button', class: 'ds-btn', 'data-action': 'test-connection', text: d.testConnection, onClick: () => send({ type: 'controller-test-connection' }) }),
        el('button', {
          type: 'button', class: 'ds-btn', text: d.saveSettings,
          onClick: () => {
            if (!providerLocked) send({ type: 'controller-set-provider', provider: providerSelect.value });
            send({ type: 'refresh' });
          },
        }),
      ),
      el('div', { class: 'ds-info-box', style: 'margin-top:8px' },
        el('div', { style: 'font-weight:600;margin-bottom:2px', text: d.securityBoundary }),
        el('div', { text: d.securityBoundaryNote }),
      ),
    ) : null;

    const list = el('div', { class: 'ds-card ds-settings-list' },
      settingsSection('general', 'settingsGeneral', d.settingsGeneralDesc, generalDetail, 'edit'),
      settingsSection('host-role', 'settingsHostRole', d.settingsHostRoleDesc, hostDetail, 'view'),
      settingsSection('model-advisor', 'settingsModelAdvisor', d.settingsModelAdvisorDesc, modelDetail, 'edit'),
      settingsSection('connectors', 'settingsConnectors', d.settingsConnectorsDesc, connectorDetail, 'edit'),
      settingsSection('privacy', 'settingsPrivacy', d.settingsPrivacyDesc, privacyDetail, 'view'),
      settingsSection('version', 'settingsVersion', d.settingsVersionDesc, versionDetail, 'view'),
    );
    const note = el('div', { class: 'ds-info-box' },
      el('div', { style: 'font-weight:600;margin-bottom:2px', text: d.settingsConfigNote }),
      el('div', { text: d.settingsConfigNoteBody }),
    );
    return [
      el('h2', { class: 'ds-section-title', text: d.settingsTitle }),
      el('p', { class: 'ds-section-sub', text: d.settingsScope }),
      ...(remoteConnection ? [remoteConnection] : []),
      list,
      note,
    ];
  }

  // ------------------------------------------------------------------ modal rendering
  function renderModal(view) {
    const d = dict();
    modalHost.replaceChildren();
    const modal = ui.modal;
    if (!modal) return;
    let content = null;
    if (modal.type === 'proposal') {
      const draft = ui.proposal;
      if (!draft) { ui.modal = null; return; }
      const existing = receiptFor(view, draft.commandId);
      const projects = Array.isArray(view.remote.overview?.projects) ? view.remote.overview.projects : [];
      const projectOptions = projects.length
        ? projects.map((p) => ({ value: p.id || '', label: p.name || p.id || '—' }))
        : [{ value: '', label: '—' }];
      const projectSelect = select({
        class: 'ds-select', 'data-focus-key': 'proposal-project', 'aria-label': d.project,
        onChange: (event) => { draft.projectId = event.target.value; drafts.set('proposal-project', event.target.value); },
      }, projectOptions);
      projectSelect.value = draft.projectId || projectOptions[0].value;
      const goalInput = input({
        class: 'ds-input', type: 'text', 'data-focus-key': 'proposal-goal', 'aria-label': d.goal, value: draft.goal,
        onInput: (event) => { draft.goal = event.target.value; drafts.set('proposal-goal', event.target.value); },
      });
      const scopeArea = textarea({
        class: 'ds-textarea', 'data-focus-key': 'proposal-scope', 'aria-label': d.scopeAcceptance, value: draft.scope,
        onInput: (event) => { draft.scope = event.target.value; drafts.set('proposal-scope', event.target.value); },
      });
      content = el('div', { class: 'ds-modal', role: 'dialog', 'aria-modal': 'true', 'data-modal': 'proposal' },
        el('h3', { class: 'ds-modal-title', text: d.proposalTitle }),
        el('p', { class: 'ds-modal-sub', text: d.proposalSub }),
        el('div', { class: 'ds-field' },
          el('label', { class: 'ds-field-label', text: d.project }),
          projectSelect,
        ),
        el('div', { class: 'ds-field' },
          el('label', { class: 'ds-field-label', text: d.goal }),
          goalInput,
        ),
        el('div', { class: 'ds-field' },
          el('label', { class: 'ds-field-label', text: d.scopeAcceptance }),
          scopeArea,
        ),
        el('div', { class: 'ds-info-box' },
          el('div', { style: 'font-weight:600;margin-bottom:2px', text: d.preSubmit }),
          el('div', { text: d.proposalWarn }),
        ),
        existing ? receiptView(view, existing, d) : null,
        !existing && draft.sent ? el('div', { class: 'ds-muted', text: d.receiptNotSent }) : null,
        el('div', { class: 'ds-modal-actions' },
          el('button', { type: 'button', class: 'ds-btn', 'data-action': 'modal-cancel', text: d.cancel, onClick: () => { ui.modal = null; ui.proposal = null; refreshUi(); } }),
          el('button', {
            type: 'button', class: 'ds-btn ds-btn-primary', 'data-action': 'proposal-submit', text: d.submitProposal,
            disabled: !writesAllowed(view) || !cap(view, 'propose').supported || draft.sent,
            onClick: () => {
              const goal = (draft.goal || '').trim();
              if (!goal || draft.sent) return;
              draft.sent = true;
              send({
                type: 'controller-command',
                commandId: draft.commandId,
                kind: 'propose',
                target: { taskId: draft.taskId, projectId: draft.projectId || undefined, attempt: null },
                payload: { goal, scope: draft.scope || '', acceptance: draft.acceptance || draft.scope || '' },
              });
              refreshUi();
            },
          }),
        ),
      );
    } else if (modal.type === 'confirm') {
      const kind = modal.commandKind;
      const existing = receiptFor(view, modal.commandId);
      const act = d.actions[kind] || kind;
      const titleKey = kind === 'stop' ? 'confirmStopTitle' : kind === 'pause' ? 'confirmPauseTitle' : kind === 'takeover' ? 'confirmTakeoverTitle' : kind === 'retry' ? 'confirmRetryTitle' : 'confirmMessageTitle';
      const confirmKey = kind === 'stop' ? 'confirmSubmitStop' : kind === 'pause' ? 'confirmSubmitPause' : kind === 'message' ? 'confirmSubmitMessage' : 'confirmSubmitGeneric';
      content = el('div', { class: 'ds-modal', role: 'dialog', 'aria-modal': 'true', 'data-modal': 'confirm', 'data-command-kind': kind },
        el('h3', { class: 'ds-modal-title', text: d[titleKey] }),
        el('p', { class: 'ds-modal-sub', text: d.confirmSub }),
        el('div', { class: 'ds-kv', style: 'margin-bottom:8px' },
          ...kvRow(d.target, el('span', { class: 'ds-mono', text: `${modal.target?.taskId || '—'} / Attempt ${modal.target?.attempt ?? '—'}` })),
          ...kvRow(d.candidate, el('span', { class: 'ds-mono', text: modal.candidate || '—' })),
          ...kvRow(d.operation, el('span', { text: act })),
        ),
        kind === 'message' ? el('div', { class: 'ds-info-box', text: modal.payload?.instruction || '—' }) : null,
        kind === 'stop' || kind === 'takeover' ? el('div', { class: 'ds-warn-box' },
          el('strong', { text: d.stopWarnTitle }),
          el('div', { text: d.stopWarnBody }),
        ) : null,
        existing ? receiptView(view, existing, d) : el('div', { class: 'ds-receipt', 'data-receipt-pending': 'true', text: d.receiptNotSent }),
        el('div', { class: 'ds-modal-actions' },
          el('button', { type: 'button', class: 'ds-btn', 'data-action': 'modal-cancel', text: d.cancel, onClick: () => { ui.modal = null; refreshUi(); } }),
          el('button', {
            type: 'button', class: 'ds-btn ds-btn-primary', 'data-action': 'confirm-submit', text: d[confirmKey],
            disabled: modal.sent,
            onClick: () => {
              if (modal.sent) return;
              modal.sent = true;
              send({
                type: 'controller-command',
                commandId: modal.commandId,
                kind,
                target: modal.target,
                payload: modal.payload,
                ...(kind === 'stop' || kind === 'takeover' ? { confirmed: true } : {}),
              });
              refreshUi();
            },
          }),
        ),
      );
    }
    if (content) {
      const overlay = el('div', { class: 'ds-overlay', onClick: (event) => { if (event.target === overlay && !modal.sent) { ui.modal = null; refreshUi(); } } }, content);
      overlay.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !modal.sent) { ui.modal = null; refreshUi(); }
      });
      modalHost.append(overlay);
    }
  }

  // ------------------------------------------------------------------ render
  function render() {
    const d = dict();
    const view = getView();
    if (view.locale && view.locale !== lastViewLocale) {
      lastViewLocale = view.locale === 'en' ? 'en' : 'zh';
      if (!ui.manualLang) lang = lastViewLocale;
    }
    const viewMode = ui.pendingMode || view.viewMode || 'local';
    if (ui.pendingMode && view.viewMode === ui.pendingMode) ui.pendingMode = null;
    const activeView = viewMode === 'remote'
      ? { ...view, viewMode: 'remote' }
      : { ...view, viewMode: 'local' };
    const effectiveLang = lang;
    const dd = I18N[effectiveLang] || I18N.zh;

    root.setAttribute('data-view-mode', viewMode);
    root.setAttribute('data-tab', activeTab);
    root.setAttribute('data-locale', effectiveLang);
    root.setAttribute('lang', effectiveLang === 'en' ? 'en' : 'zh-CN');

    const identity = view.identity || {};
    const roleLabel = viewMode === 'remote'
      ? (view.remote.identity?.role || dd.localRole)
      : dd.localRole;
    const conn = view.remote.connection || {};
    const providerLabel = conn.providerId === 'local'
      ? dd.providerLocal
      : (conn.providerId && conn.providerId !== 'none'
        ? (conn.providerKind === 'external' ? `OPS · ${conn.providerId}` : String(conn.providerId))
        : dd.providerNone);
    const subtitle = viewMode === 'remote'
      ? `${providerLabel} · ${conn.status === 'CONNECTED' ? dd.connected : dd.disconnected} · ${roleLabel}`
      : `${identity.hostLabel || 'Pi-Web'} · ${effectiveLang === 'en' ? 'local' : '本地'} · ${roleLabel}`;
    subtitleEl.textContent = subtitle;
    settingsBtn.textContent = dd.settings;
    settingsBtn.setAttribute('aria-pressed', String(activeTab === 'settings'));
    settingsBtn.setAttribute('aria-label', dd.settings);

    modeButtons.local.textContent = dd.modeLocal;
    modeButtons.remote.textContent = dd.modeRemote;
    modeButtons.local.setAttribute('aria-selected', String(viewMode === 'local'));
    modeButtons.remote.setAttribute('aria-selected', String(viewMode === 'remote'));

    for (const tab of TAB_IDS) {
      tabButtons[tab].textContent = dd.tabs[tab];
      const selected = activeTab === tab;
      tabButtons[tab].setAttribute('aria-selected', String(selected));
      tabButtons[tab].setAttribute('tabindex', selected || (activeTab === 'settings' && tab === 'overview') ? '0' : '-1');
    }
    settingsBtn.classList.toggle('ds-settings-btn-active', activeTab === 'settings');

    const savedFocus = captureFocus();
    captureDrafts();
    const scrollTop = panelsHost.scrollTop;
    panelsHost.replaceChildren();

    let content = [];
    if (activeTab === 'settings') {
      content = settingsPanel(activeView);
    } else if (activeTab === 'overview') {
      content = viewMode === 'remote' ? remoteOverview(activeView) : localOverview(activeView);
    } else if (activeTab === 'tasks') {
      content = viewMode === 'remote' ? remoteTasks(activeView) : localTasks(activeView);
    } else if (activeTab === 'collaboration') {
      content = viewMode === 'remote' ? remoteCollaboration(activeView) : localCollaboration(activeView);
    } else if (activeTab === 'quality') {
      content = viewMode === 'remote' ? remoteQuality(activeView) : localQuality(activeView);
    } else if (activeTab === 'insights') {
      content = viewMode === 'remote' ? remoteInsights(activeView) : localInsights(activeView);
    }
    const panel = el('section', {
      class: 'ds-panel', role: 'tabpanel', id: `ds-panel-${activeTab}`,
      'aria-labelledby': activeTab === 'settings' ? 'ds-open-settings' : `ds-tab-${activeTab}`,
      'data-panel': activeTab, 'data-view': viewMode,
    }, ...content);
    panelsHost.append(panel);
    panelsHost.scrollTop = scrollTop;

    footer.querySelector('.ds-foot-left').textContent = dd.footLeft;
    footer.querySelector('.ds-foot-right').textContent = dd.footRight;

    renderModal(activeView);
    restoreFocus(savedFocus);
  }

  if (card?.el) {
    card.el.appendChild(style);
    card.el.appendChild(root);
  }
  render();

  return {
    update(next) {
      const prevLocale = current?.props?.locale;
      current = next;
      if (next?.props?.locale && next.props.locale !== prevLocale) {
        lang = next.props.locale === 'en' ? 'en' : 'zh';
        lastViewLocale = lang;
        ui.manualLang = false;
        drafts.delete('settings-language');
      }
      render();
    },
    dispose() {
      root.remove();
      style.remove();
    },
  };
}
