/**
 * DeepStack Right-Panel Engineering Workbench (Pi-Web ADR 0008 Command Card).
 * Self-contained single-file ES module; zero external imports, zero network calls.
 * Default UI language is Simplified Chinese (zh) with an English switch; the host persists
 * the user's locale preference via the set-locale UI message.
 */

const I18N = {
  zh: {
    title: 'DeepStack 工程工作台',
    close: '关闭',
    refresh: '刷新状态',
    langToggle: 'EN',
    tabs: {
      overview: '概览',
      tasks: '任务与租约',
      verification: '质量验收',
      recovery: '恢复诊断',
      performance: '性能与搜索',
      advisor: '技术顾问/蜂巢协作',
      remote: '远程连接',
      settings: '设置',
    },
    status: {
      unknown: '未知',
      none: '无',
      notConfigured: '未配置',
      disconnected: '未连接',
      readOnly: '只读',
      yes: '是',
      no: '否',
      notQualified: '不具备资格',
      experimental: '实验隔离证据（不构成正式生产接收）',
      unverifiedEvidence: '未绑定或无法验证的证据',
      formalEvidence: '正式生产验收证据',
      noReview: '尚无独立评审记录',
      pendingAdvisor: '等待独立技术顾问回答',
    },
    enums: {
      PASS: '通过',
      FAIL: '失败',
      UNKNOWN: '未知',
      NOT_RUN: '未执行',
      BLOCKED: '阻塞',
      PARTIAL: '部分通过',
      READY_FOR_RELEASE: '具备发布资格',
      NOT_QUALIFIED: '不具备资格',
      LOCKED: '锁定',
      UNLOCKED: '未锁定',
      PENDING_ADVISOR: '等待技术顾问',
      ANSWERED: '已回答',
      PENDING_REVIEW: '等待独立评审',
      RECONCILED: '已收敛',
      ACTIVE: '活跃',
      DISCONNECTED: '未连接',
      CONNECTED: '已连接',
      OFF_DEFAULT: '默认关闭',
      OPT_IN_ON: '自愿启用',
    },
    labels: {
      version: '插件版本',
      mode: '运行模式',
      host: '宿主/引擎',
      project: '当前仓库',
      session: '会话 ID',
      lease: '写入租约',
      leaseOwner: '租约持有者',
      leaseId: '租约编号',
      envelope: '任务信封',
      taskId: '任务 ID',
      envelopeState: '信封状态',
      attempt: '尝试次数',
      candidateHead: '候选提交',
      candidateTree: '候选树',
      packageId: '执行包编号',
      sessionBound: '会话已绑定任务',
      riskPolicy: '风险/策略',
      hostEvidence: '宿主证据',
      parallelAdmission: '并行准入',
      stateReadable: '状态可读 (stateReadable)',
      executionReconciled: '执行收敛 (executionReconciled)',
      storageSettled: '存储收尾 (storageSettled)',
      nextActions: '合法恢复建议',
      problemCodes: '问题代码',
      advisorMode: '技术顾问模式',
      advisorBudget: '调用预算',
      advisorAsk: '手动咨询技术顾问（只读）',
      advisorSend: '发送咨询',
      advisorPlaceholder: '输入要咨询技术顾问的问题…',
      hiveRoles: '蜂巢协作角色',
      hiveRoleList: '协调者 · 技术顾问 · 研究员 · 执行者 · 测试者 · 独立评审者 · 集成者 · 用户',
      advisorHistory: '咨询记录',
      advisorQuestion: '问题',
      advisorStatus: '状态',
      recommendation: '顾问建议',
      risks: '风险',
      verifications: '建议验证项',
      answeredBy: '回答者',
      boundedBytes: '有界字节数',
      searchRewrite: '保守搜索改写 (grep/find → rg/fd)',
      toolCalls: '工具调用次数',
      blockedWrites: '已阻止写入次数',
      batchP50: '批处理 p50',
      batchP95: '批处理 p95',
      searchRewrites: '改写次数',
      managedStatus: '正式 Managed 状态',
      managedNote: '正式 Managed 默认关闭（NOT_QUALIFIED），不可由界面开关自行授权。',
      qualityGate: '质量门',
      ci: 'CI 证据',
      ciBinding: 'CI 证据绑定',
      ciCommit: '证据提交',
      ciRun: 'CI 运行编号',
      review: '独立评审',
      reviewBinding: '评审证据绑定',
      reviewIdentity: '评审身份信任',
      formalAcceptance: '正式接收状态',
      formalAcceptanceNote: '独立评审记录由调用方声明身份（caller-declared）；实验隔离证据不得展示为正式生产接收，正式 Managed 资质仍为 NOT_QUALIFIED。',
      reviewRecordTitle: '独立评审记录',
      noReviewRecord: '尚无独立评审记录。',
      reviewer: '评审者',
      reviewerHost: '评审宿主',
      reviewerSession: '评审会话 ID',
      boundTask: '绑定任务',
      boundAttempt: '绑定尝试',
      boundCandidateSha: '绑定候选提交',
      boundCandidateTree: '绑定候选树',
      independence: '独立性声明',
      identityTrust: '身份信任等级',
      evidenceAuthority: '证据等级/权威',
      evidenceGrade: '证据等级',
      formalGranted: '正式接收已授予',
      recordedAt: '记录时间',
      evidenceRefs: '证据引用',
      summary: '评审摘要',
      adjudication: '裁决',
      bridgeStatus: '桥接状态',
      environment: '环境',
      remoteSession: '远程会话',
      cursor: '事件游标',
      pendingRequests: '待处理请求',
      uiAuthzGuard: '界面授权守卫',
      rejectedMessages: '已拒绝消息',
      language: '界面语言',
      languageNote: '语言偏好保存在当前仓库的 .git/deepstack/workbench-prefs.json；默认简体中文。',
      languageZh: '中文',
      languageEn: 'English',
      noData: '暂无数据',
      readOnlyNote: '只读投影',
      optionOff: '关闭 (off)',
      optionManual: '手动 (manual)',
      optionBoundedAuto: '有界自动 (bounded-auto)',
      optionOn: '启用',
      optionDisable: '停用',
    },
    details: {
      experimentalBanner: '实验隔离证据（不构成正式生产接收）',
      formalBanner: '正式生产验收证据',
      unverifiedBanner: '未绑定或无法验证的证据（不得作为当前验收结论）',
      advisorNote: '技术顾问请求需绑定任务、尝试次数与会话；回答由独立技术顾问完成，结果展示在咨询记录中。',
      remoteNote: '仅支持本机回环连接与隔离实验环境；令牌不会在界面或日志中回显。',
    },
  },
  en: {
    title: 'DeepStack Workbench',
    close: 'Close',
    refresh: 'Refresh',
    langToggle: '中文',
    tabs: {
      overview: 'Overview',
      tasks: 'Tasks & Lease',
      verification: 'Verification',
      recovery: 'Recovery',
      performance: 'Performance & Search',
      advisor: 'Advisor / Hive',
      remote: 'Remote',
      settings: 'Settings',
    },
    status: {
      unknown: 'UNKNOWN',
      none: 'None',
      notConfigured: 'NOT_CONFIGURED',
      disconnected: 'DISCONNECTED',
      readOnly: 'Read-only',
      yes: 'Yes',
      no: 'No',
      notQualified: 'NOT_QUALIFIED',
      experimental: 'Experimental isolated evidence (not formal production acceptance)',
      unverifiedEvidence: 'Unbound or unverifiable evidence',
      formalEvidence: 'Formal production acceptance evidence',
      noReview: 'No independent review record yet',
      pendingAdvisor: 'Awaiting an independent advisor answer',
    },
    enums: {
      PASS: 'PASS',
      FAIL: 'FAIL',
      UNKNOWN: 'UNKNOWN',
      NOT_RUN: 'NOT_RUN',
      BLOCKED: 'BLOCKED',
      PARTIAL: 'PARTIAL',
      READY_FOR_RELEASE: 'READY_FOR_RELEASE',
      NOT_QUALIFIED: 'NOT_QUALIFIED',
      LOCKED: 'LOCKED',
      UNLOCKED: 'UNLOCKED',
      PENDING_ADVISOR: 'PENDING_ADVISOR',
      ANSWERED: 'ANSWERED',
      PENDING_REVIEW: 'PENDING_REVIEW',
      RECONCILED: 'RECONCILED',
      ACTIVE: 'ACTIVE',
      DISCONNECTED: 'DISCONNECTED',
      CONNECTED: 'CONNECTED',
      OFF_DEFAULT: 'OFF (DEFAULT)',
      OPT_IN_ON: 'OPT-IN ON',
    },
    labels: {
      version: 'Plugin Version',
      mode: 'Mode',
      host: 'Host / Engine',
      project: 'Repository',
      session: 'Session ID',
      lease: 'Writer Lease',
      leaseOwner: 'Lease Owner',
      leaseId: 'Lease ID',
      envelope: 'Task Envelope',
      taskId: 'Task ID',
      envelopeState: 'Envelope State',
      attempt: 'Attempt',
      candidateHead: 'Candidate SHA',
      candidateTree: 'Candidate Tree',
      packageId: 'Execution Package ID',
      sessionBound: 'Session Bound to Task',
      riskPolicy: 'Risk / Policy',
      hostEvidence: 'Host Evidence',
      parallelAdmission: 'Parallel Admission',
      stateReadable: 'stateReadable',
      executionReconciled: 'executionReconciled',
      storageSettled: 'storageSettled',
      nextActions: 'Legal Recovery Actions',
      problemCodes: 'Problem Codes',
      advisorMode: 'Advisor Mode',
      advisorBudget: 'Call Budget',
      advisorAsk: 'Manual Read-Only Consult',
      advisorSend: 'Consult',
      advisorPlaceholder: 'Ask the read-only advisor…',
      hiveRoles: 'Hive Roles',
      hiveRoleList: 'Coordinator · Advisor · Researcher · Worker · Tester · Reviewer · Integrator · User',
      advisorHistory: 'Consult History',
      advisorQuestion: 'Question',
      advisorStatus: 'Status',
      recommendation: 'Recommendation',
      risks: 'Risks',
      verifications: 'Suggested Verifications',
      answeredBy: 'Answered By',
      boundedBytes: 'Bounded Bytes',
      searchRewrite: 'Conservative Search Rewrite (grep/find → rg/fd)',
      toolCalls: 'Tool Calls',
      blockedWrites: 'Blocked Writes',
      batchP50: 'Batch p50',
      batchP95: 'Batch p95',
      searchRewrites: 'Rewrites',
      managedStatus: 'Formal Managed Status',
      managedNote: 'Production Managed is NOT_QUALIFIED and disabled by default; cannot be authorized via UI.',
      qualityGate: 'Quality Gate',
      ci: 'CI Evidence',
      ciBinding: 'CI Evidence Binding',
      ciCommit: 'Evidence Commit',
      ciRun: 'CI Run ID',
      review: 'Independent Review',
      reviewBinding: 'Review Evidence Binding',
      reviewIdentity: 'Review Identity Trust',
      formalAcceptance: 'Formal Acceptance Status',
      formalAcceptanceNote: 'Reviewer identities are caller-declared; experimental isolated evidence must never be shown as formal production acceptance. Formal Managed remains NOT_QUALIFIED.',
      reviewRecordTitle: 'Independent Review Record',
      noReviewRecord: 'No independent review record yet.',
      reviewer: 'Reviewer',
      reviewerHost: 'Reviewer Host',
      reviewerSession: 'Reviewer Session ID',
      boundTask: 'Bound Task',
      boundAttempt: 'Bound Attempt',
      boundCandidateSha: 'Bound Candidate SHA',
      boundCandidateTree: 'Bound Candidate Tree',
      independence: 'Independence',
      identityTrust: 'Identity Trust',
      evidenceAuthority: 'Evidence Grade / Authority',
      evidenceGrade: 'Evidence Grade',
      formalGranted: 'Formal Acceptance Granted',
      recordedAt: 'Recorded At',
      evidenceRefs: 'Evidence Refs',
      summary: 'Summary',
      adjudication: 'Adjudication',
      bridgeStatus: 'Bridge Status',
      environment: 'Environment',
      remoteSession: 'Remote Session',
      cursor: 'Event Cursor',
      pendingRequests: 'Pending Requests',
      uiAuthzGuard: 'UI Authz Guard',
      rejectedMessages: 'Rejected Messages',
      language: 'Interface Language',
      languageNote: 'Language preference is saved in this repository at .git/deepstack/workbench-prefs.json; Simplified Chinese is the default.',
      languageZh: '中文',
      languageEn: 'English',
      noData: 'No data',
      readOnlyNote: 'read-only projection',
      optionOff: 'off',
      optionManual: 'manual',
      optionBoundedAuto: 'bounded-auto',
      optionOn: 'Enable',
      optionDisable: 'Disable',
    },
    details: {
      experimentalBanner: 'Experimental isolated evidence (not formal production acceptance)',
      formalBanner: 'Formal production acceptance evidence',
      unverifiedBanner: 'Unbound or unverifiable evidence (must not be shown as the current verdict)',
      advisorNote: 'Advisor requests must bind task, attempt and session; an independent advisor answers and results appear in the consult history.',
      remoteNote: 'Loopback-only connection in an isolated experimental environment; tokens are never echoed in the UI or logs.',
    },
  },
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function badge(text, tone = 'neutral') {
  return `<span class="ds-badge ds-badge-${tone}">${esc(text)}</span>`;
}

const VALID_TABS = new Set(Object.keys(I18N.zh.tabs));

export default function workbenchCard(card) {
  let current = card;
  const initialLocale = String(card?.props?.locale || card?.locale || 'zh').toLowerCase();
  let lang = initialLocale === 'en' ? 'en' : 'zh';
  let activeTab = VALID_TABS.has(card?.props?.initialTab) ? card.props.initialTab : 'overview';
  let advisorQuestion = '';

  const style = document.createElement('style');
  style.textContent = `
    :root {
      --ds-bg: var(--bg, #ffffff);
      --ds-fg: var(--text, var(--fg, #18181b));
      --ds-muted: var(--text-muted, var(--muted, #71717a));
      --ds-border: var(--border, #e4e4e7);
      --ds-surface: var(--bg-panel, var(--surface, #f4f4f5));
      --ds-accent: var(--accent, #2563eb);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ds-bg: var(--bg, #09090b);
        --ds-fg: var(--text, var(--fg, #fafafa));
        --ds-muted: var(--text-muted, var(--muted, #a1a1aa));
        --ds-border: var(--border, #27272a);
        --ds-surface: var(--bg-panel, var(--surface, #18181b));
        --ds-accent: var(--accent, #60a5fa);
      }
    }
    .ds-wb { font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--ds-fg); background: var(--ds-bg); padding: 12px; font-size: 13px; line-height: 1.45; }
    .ds-hdr { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 1px solid var(--ds-border); padding-bottom: 8px; margin-bottom: 10px; }
    .ds-title { font-weight: 600; font-size: 14px; }
    .ds-actions { display: flex; gap: 6px; align-items: center; }
    .ds-btn { border: 1px solid var(--ds-border); background: var(--ds-surface); color: var(--ds-fg); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
    .ds-btn:hover { border-color: var(--ds-accent); }
    .ds-btn-active { border-color: var(--ds-accent); font-weight: 600; }
    .ds-tabs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 10px; }
    .ds-tab { border: 1px solid transparent; background: transparent; color: var(--ds-muted); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
    .ds-tab.active { background: var(--ds-surface); color: var(--ds-fg); border-color: var(--ds-border); font-weight: 600; }
    .ds-card { border: 1px solid var(--ds-border); border-radius: 8px; padding: 10px; margin-bottom: 8px; background: var(--ds-surface); }
    .ds-card-title { font-weight: 600; margin-bottom: 6px; }
    .ds-kv { display: grid; grid-template-columns: minmax(120px, 40%) 1fr; gap: 6px 10px; align-items: baseline; }
    .ds-k { color: var(--ds-muted); font-size: 12px; }
    .ds-v { word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .ds-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; border: 1px solid var(--ds-border); }
    .ds-badge-ok { color: #16a34a; border-color: #16a34a44; }
    .ds-badge-warn { color: #d97706; border-color: #d9770644; }
    .ds-badge-err { color: #dc2626; border-color: #dc262644; }
    .ds-badge-neutral { color: var(--ds-muted); }
    .ds-input { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--ds-border); background: var(--ds-bg); color: var(--ds-fg); font-size: 12px; margin-top: 6px; font-family: inherit; }
    .ds-pre { white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, monospace; font-size: 11px; background: var(--ds-bg); padding: 6px; border-radius: 6px; border: 1px solid var(--ds-border); margin: 4px 0 0; }
    .ds-note { color: var(--ds-muted); font-size: 12px; margin-top: 6px; }
    .ds-banner { border-radius: 6px; padding: 6px 8px; font-size: 12px; margin-bottom: 8px; }
    .ds-banner-warn { border: 1px solid #d97706; color: #d97706; }
    .ds-banner-ok { border: 1px solid #16a34a; color: #16a34a; }
    .ds-list { margin: 4px 0 0; padding-left: 18px; }
    .ds-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 6px; }
  `;

  const root = document.createElement('div');
  root.className = 'ds-wb';

  function send(msg) {
    if (typeof current?.send === 'function') current.send(msg);
  }

  function render() {
    const dict = I18N[lang] || I18N.zh;
    const L = dict.labels;
    const S = dict.status;
    const E = dict.enums;
    const D = dict.details;
    const p = current?.props || {};
    const enumText = (value, fallback) => {
      const raw = value === undefined || value === null ? (fallback || 'UNKNOWN') : String(value);
      return E[raw] && E[raw] !== raw ? `${E[raw]} (${raw})` : raw;
    };
    const enumBadge = (value, tone, fallback) => badge(enumText(value, fallback), tone || 'neutral');
    const none = `<span class="ds-note">${esc(S.none)}</span>`;
    const listHtml = (items) => (Array.isArray(items) && items.length
      ? `<ul class="ds-list">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`
      : none);
    const tabsHtml = Object.entries(dict.tabs)
      .map(([id, label]) => `<button type="button" class="ds-tab ${activeTab === id ? 'active' : ''}" data-tab="${id}">${esc(label)}</button>`)
      .join('');

    let bodyHtml = '';
    if (activeTab === 'overview') {
      const lease = p.lease || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.version)}</div><div class="ds-v">${esc(p.version || S.unknown)}</div>
          <div class="ds-k">${esc(L.mode)}</div><div class="ds-v">${badge(p.mode || 'observe', p.mode === 'managed-experimental' ? 'warn' : 'ok')}</div>
          <div class="ds-k">${esc(L.host)}</div><div class="ds-v">${esc(p.host || 'pi')} (${enumBadge(p.hostEvidenceStatus, p.hostEvidenceStatus === 'CURRENT_PASS' ? 'ok' : 'warn')} · ${esc(p.parallelAdmission || 'SEQUENTIAL_FALLBACK')})</div>
          <div class="ds-k">${esc(L.project)}</div><div class="ds-v">${esc(p.repoRoot || S.unknown)}</div>
          <div class="ds-k">${esc(L.session)}</div><div class="ds-v">${esc(p.sessionId || S.unknown)}</div>
          <div class="ds-k">${esc(L.lease)}</div><div class="ds-v">${enumBadge(lease.status, lease.held ? 'warn' : 'ok')}${lease.owner ? ` · owner=${esc(lease.owner)}` : ''}</div>
          <div class="ds-k">${esc(L.riskPolicy)}</div><div class="ds-v">${esc(p.riskLevel || S.unknown)}</div>
        </div></div>`;
    } else if (activeTab === 'tasks') {
      const lease = p.lease || {};
      const env = p.envelope || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.lease)}</div><div class="ds-v">${enumBadge(lease.status, lease.held ? 'warn' : 'ok')}${lease.owner ? ` · owner=${esc(lease.owner)}` : ''}${lease.id ? ` · id=${esc(lease.id)}` : ''}</div>
          <div class="ds-k">${esc(L.taskId)}</div><div class="ds-v">${esc(env.taskId || S.notConfigured)}</div>
          <div class="ds-k">${esc(L.envelopeState)}</div><div class="ds-v">${env.status ? enumBadge(env.status) : none}</div>
          <div class="ds-k">${esc(L.attempt)}</div><div class="ds-v">${esc(env.attempt ?? S.unknown)}</div>
          <div class="ds-k">${esc(L.candidateHead)}</div><div class="ds-v">${esc(env.candidateHead || S.unknown)}</div>
          <div class="ds-k">${esc(L.candidateTree)}</div><div class="ds-v">${esc(env.candidateTree || S.unknown)}</div>
          <div class="ds-k">${esc(L.packageId)}</div><div class="ds-v">${esc(env.executionPackageId || S.none)}</div>
          <div class="ds-k">${esc(L.sessionBound)}</div><div class="ds-v">${badge(env.taskSessionBound ? S.yes : S.no, env.taskSessionBound ? 'ok' : 'warn')}</div>
        </div></div>`;
    } else if (activeTab === 'verification') {
      const v = p.verification || {};
      const ciRecord = v.ciRecord || {};
      const rr = v.reviewRecord || null;
      let reviewRecordHtml;
      if (rr) {
        const grade = rr.evidenceGrade;
        const banner = grade === 'formal-production'
          ? `<div class="ds-banner ds-banner-ok">${esc(D.formalBanner)}</div>`
          : grade === 'unverified'
            ? `<div class="ds-banner ds-banner-warn">${esc(D.unverifiedBanner)}</div>`
            : `<div class="ds-banner ds-banner-warn">${esc(D.experimentalBanner)}</div>`;
        reviewRecordHtml = `
          ${banner}
          <div class="ds-kv">
            <div class="ds-k">${esc(L.review)}</div><div class="ds-v">${enumBadge(rr.status, rr.status === 'PASS' ? 'ok' : 'warn')} · binding=${esc(rr.binding || S.unknown)}</div>
            <div class="ds-k">${esc(L.reviewer)}</div><div class="ds-v">${esc(rr.reviewerClientId || S.unknown)}</div>
            <div class="ds-k">${esc(L.reviewerHost)}</div><div class="ds-v">${esc(rr.reviewerHostId || S.unknown)}</div>
            <div class="ds-k">${esc(L.reviewerSession)}</div><div class="ds-v">${esc(rr.reviewerSessionId || S.unknown)}</div>
            <div class="ds-k">${esc(L.boundTask)}</div><div class="ds-v">${esc(rr.taskId || S.unknown)}</div>
            <div class="ds-k">${esc(L.boundAttempt)}</div><div class="ds-v">${esc(rr.attempt ?? S.unknown)}</div>
            <div class="ds-k">${esc(L.boundCandidateSha)}</div><div class="ds-v">${esc(rr.candidateSha || S.unknown)}</div>
            <div class="ds-k">${esc(L.boundCandidateTree)}</div><div class="ds-v">${esc(rr.candidateTree || S.unknown)}</div>
            <div class="ds-k">${esc(L.independence)}</div><div class="ds-v">${esc(rr.independence || S.unknown)}</div>
            <div class="ds-k">${esc(L.identityTrust)}</div><div class="ds-v">${esc(rr.identityTrust || S.unknown)}</div>
            <div class="ds-k">${esc(L.evidenceAuthority)}</div><div class="ds-v">${esc(rr.evidenceAuthority || S.unknown)}</div>
            <div class="ds-k">${esc(L.evidenceGrade)}</div><div class="ds-v">${badge(grade === 'formal-production' ? S.formalEvidence : (grade === 'unverified' ? S.unverifiedEvidence : S.experimental), grade === 'formal-production' ? 'ok' : 'warn')}</div>
            <div class="ds-k">${esc(L.formalGranted)}</div><div class="ds-v">${badge(rr.formalAcceptanceGranted ? S.yes : S.no, rr.formalAcceptanceGranted ? 'ok' : 'warn')}</div>
            <div class="ds-k">${esc(L.adjudication)}</div><div class="ds-v">${esc(rr.adjudication || S.unknown)}</div>
            <div class="ds-k">${esc(L.recordedAt)}</div><div class="ds-v">${esc(rr.recordedAt || S.unknown)}</div>
            <div class="ds-k">${esc(L.evidenceRefs)}</div><div class="ds-v">${listHtml(rr.evidenceRefs)}</div>
            <div class="ds-k">${esc(L.summary)}</div><div class="ds-v">${esc(rr.summary || '')}</div>
          </div>`;
      } else {
        reviewRecordHtml = `<div class="ds-note">${esc(S.noReview)}</div>`;
      }
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.qualityGate)}</div><div class="ds-v">${badge(v.qualityGate || S.notConfigured)}</div>
          <div class="ds-k">${esc(L.ci)}</div><div class="ds-v">${enumBadge(v.ci || S.unknown)}${(ciRecord.rawStatus || v.ciRawStatus) && (ciRecord.rawStatus || v.ciRawStatus) !== v.ci ? ` · raw=${esc(ciRecord.rawStatus || v.ciRawStatus)}` : ''} · binding=${esc(ciRecord.binding || v.ciBinding || S.unknown)}</div>
          <div class="ds-k">${esc(L.ciCommit)}</div><div class="ds-v">${esc(ciRecord.commitSha || S.unknown)}</div>
          <div class="ds-k">${esc(L.ciRun)}</div><div class="ds-v">${esc(ciRecord.runId ?? S.unknown)}</div>
          <div class="ds-k">${esc(L.review)}</div><div class="ds-v">${enumBadge(v.review || S.unknown)}${v.reviewRawStatus && v.reviewRawStatus !== v.review ? ` · raw=${esc(v.reviewRawStatus)}` : ''} · binding=${esc(v.reviewBinding || S.unknown)}</div>
          <div class="ds-k">${esc(L.reviewIdentity)}</div><div class="ds-v">${esc(v.reviewIdentityTrust || S.unknown)}</div>
          <div class="ds-k">${esc(L.hostEvidence)}</div><div class="ds-v">${enumBadge(v.hostEvidence || p.hostEvidenceStatus, 'warn')}</div>
          <div class="ds-k">${esc(L.formalAcceptance)}</div><div class="ds-v">${badge(S.notQualified, 'neutral')}</div>
        </div></div>
        <div class="ds-card"><div class="ds-card-title">${esc(L.reviewRecordTitle)}</div>${reviewRecordHtml}</div>
        <div class="ds-card"><div class="ds-note">${esc(L.formalAcceptanceNote)}</div></div>`;
    } else if (activeTab === 'recovery') {
      const r = p.recovery || {};
      const nextList = Array.isArray(r.next) ? r.next : [];
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.stateReadable)}</div><div class="ds-v">${badge(String(r.stateReadable ?? S.unknown), r.stateReadable ? 'ok' : 'err')}</div>
          <div class="ds-k">${esc(L.executionReconciled)}</div><div class="ds-v">${enumBadge(r.executionReconciled || 'UNKNOWN', r.executionReconciled === 'RECONCILED' ? 'ok' : 'warn')}</div>
          <div class="ds-k">${esc(L.storageSettled)}</div><div class="ds-v">${badge(String(r.storageSettled ?? S.unknown), r.storageSettled ? 'ok' : 'warn')}</div>
          <div class="ds-k">${esc(L.problemCodes)}</div><div class="ds-v">${Array.isArray(r.problemCodes) && r.problemCodes.length ? esc(r.problemCodes.join(', ')) : esc(S.none)}</div>
        </div></div>
        <div class="ds-card">
          <div class="ds-k">${esc(L.nextActions)}</div>
          ${nextList.length ? nextList.map((n) => `<pre class="ds-pre">${esc(n.command || n.action)}\n# ${esc(n.reason || '')}</pre>`).join('') : `<div class="ds-v">${esc(S.none)}</div>`}
        </div>`;
    } else if (activeTab === 'performance') {
      const perf = p.performance || {};
      const search = p.searchRewrite || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.toolCalls)}</div><div class="ds-v">${esc(perf.toolCalls ?? 0)}</div>
          <div class="ds-k">${esc(L.blockedWrites)}</div><div class="ds-v">${esc(perf.blockedWrites ?? 0)}</div>
          <div class="ds-k">${esc(L.batchP50)}</div><div class="ds-v">${esc(perf.batchP50Ms ?? S.unknown)} ms</div>
          <div class="ds-k">${esc(L.batchP95)}</div><div class="ds-v">${esc(perf.batchP95Ms ?? S.unknown)} ms</div>
          <div class="ds-k">${esc(L.searchRewrite)}</div><div class="ds-v">${badge(search.enabled ? enumText('OPT_IN_ON') : enumText('OFF_DEFAULT'), search.enabled ? 'warn' : 'neutral')} · ${esc(L.searchRewrites)}=${esc(search.rewrites ?? 0)}</div>
        </div></div>`;
    } else if (activeTab === 'advisor') {
      const adv = p.advisor || {};
      const history = Array.isArray(adv.history) ? adv.history : [];
      const historyHtml = history.length
        ? history.slice(-8).map((h) => {
            const statusTone = h.status === 'ANSWERED' ? 'ok' : (h.status === 'PENDING_ADVISOR' ? 'warn' : 'neutral');
            return `<div class="ds-card">
              <div class="ds-row">${enumBadge(h.status, statusTone, 'PENDING_ADVISOR')}${h.boundedBytes !== null && h.boundedBytes !== undefined ? badge(`${L.boundedBytes}=${h.boundedBytes}`) : ''}${h.taskId ? badge(`${L.taskId}=${h.taskId}`) : ''}</div>
              <div class="ds-v" style="margin-top:4px">${esc(L.advisorQuestion)}: ${esc(h.question || '')}</div>
              ${h.recommendation ? `<div class="ds-v" style="margin-top:4px">${esc(L.recommendation)}: ${esc(h.recommendation)}</div>` : `<div class="ds-note">${esc(S.pendingAdvisor)}</div>`}
              ${h.risks && h.risks.length ? `<div class="ds-note">${esc(L.risks)}:</div>${listHtml(h.risks)}` : ''}
              ${h.verifications && h.verifications.length ? `<div class="ds-note">${esc(L.verifications)}:</div>${listHtml(h.verifications)}` : ''}
              ${h.answeredBy ? `<div class="ds-note">${esc(L.answeredBy)}: ${esc((h.answeredBy.clientId || 'UNKNOWN') + ' @ ' + (h.answeredBy.hostId || 'UNKNOWN') + ' (' + (h.answeredBy.role || 'UNKNOWN') + ')')}</div>` : ''}
            </div>`;
          }).join('')
        : `<div class="ds-card"><div class="ds-note">${esc(S.none)}</div></div>`;
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.advisorMode)}</div><div class="ds-v">${badge(adv.mode || 'manual')} (${esc(S.readOnly)})</div>
          <div class="ds-k">${esc(L.advisorBudget)}</div><div class="ds-v">${esc(adv.callsUsed === null ? S.unknown : (adv.callsUsed ?? 0))} / ${esc(adv.maxCallsPerTask ?? 3)}</div>
          <div class="ds-k">${esc(L.hiveRoles)}</div><div class="ds-v">${esc(L.hiveRoleList)}</div>
        </div></div>
        <div class="ds-card">
          <div class="ds-k">${esc(L.advisorAsk)}</div>
          <input class="ds-input" id="ds-adv-q" type="text" value="${esc(advisorQuestion)}" placeholder="${esc(L.advisorPlaceholder)}" />
          <div class="ds-row"><button type="button" class="ds-btn" id="ds-adv-send">${esc(L.advisorSend)}</button></div>
          <div class="ds-note">${esc(D.advisorNote)}</div>
        </div>
        <div class="ds-card-title">${esc(L.advisorHistory)}</div>
        ${historyHtml}`;
    } else if (activeTab === 'remote') {
      const rem = p.remote || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.bridgeStatus)}</div><div class="ds-v">${enumBadge(rem.status || 'DISCONNECTED', rem.status === 'CONNECTED' ? 'ok' : 'neutral')} ${rem.environment ? esc(rem.environment) : ''}</div>
          <div class="ds-k">${esc(L.environment)}</div><div class="ds-v">${esc(rem.environment || S.unknown)}</div>
          <div class="ds-k">${esc(L.remoteSession)}</div><div class="ds-v">${esc(rem.sessionRef || S.notConfigured)}</div>
          <div class="ds-k">${esc(L.taskId)}</div><div class="ds-v">${esc(rem.taskId || S.notConfigured)}</div>
          <div class="ds-k">${esc(L.cursor)}</div><div class="ds-v">${esc(rem.cursor ?? 0)} (${esc(L.pendingRequests)}=${esc(rem.pendingRequests ?? 0)})</div>
        </div>
        <div class="ds-note">${esc(D.remoteNote)}</div></div>`;
    } else if (activeTab === 'settings') {
      const search = p.searchRewrite || {};
      const adv = p.advisor || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(L.managedStatus)}</div><div class="ds-v">${badge(S.notQualified, 'neutral')}<div class="ds-note">${esc(L.managedNote)}</div></div>
          <div class="ds-k">${esc(L.advisorMode)}</div>
          <div class="ds-v">
            <button type="button" class="ds-btn ${adv.mode === 'off' ? 'ds-btn-active' : ''}" data-adv-mode="off">${esc(L.optionOff)}</button>
            <button type="button" class="ds-btn ${adv.mode === 'manual' ? 'ds-btn-active' : ''}" data-adv-mode="manual">${esc(L.optionManual)}</button>
            <button type="button" class="ds-btn ${adv.mode === 'bounded-auto' ? 'ds-btn-active' : ''}" data-adv-mode="bounded-auto">${esc(L.optionBoundedAuto)}</button>
          </div>
          <div class="ds-k">${esc(L.searchRewrite)}</div>
          <div class="ds-v"><button type="button" class="ds-btn" id="ds-toggle-search">${search.enabled ? esc(L.optionDisable) : esc(L.optionOn)}</button></div>
          <div class="ds-k">${esc(L.uiAuthzGuard)}</div><div class="ds-v">${esc(L.rejectedMessages)}=${esc(p.rejectedUiMessages ?? 0)}</div>
          <div class="ds-k">${esc(L.language)}</div>
          <div class="ds-v">
            <button type="button" class="ds-btn ${lang === 'zh' ? 'ds-btn-active' : ''}" data-locale="zh">${esc(L.languageZh)}</button>
            <button type="button" class="ds-btn ${lang === 'en' ? 'ds-btn-active' : ''}" data-locale="en">${esc(L.languageEn)}</button>
            <div class="ds-note">${esc(L.languageNote)}</div>
          </div>
        </div></div>`;
    }

    root.innerHTML = `
      <div class="ds-hdr">
        <div class="ds-title">${esc(dict.title)}</div>
        <div class="ds-actions">
          <button type="button" class="ds-btn" id="ds-lang">${esc(dict.langToggle)}</button>
          <button type="button" class="ds-btn" id="ds-refresh">${esc(dict.refresh)}</button>
          <button type="button" class="ds-btn" id="ds-close">${esc(dict.close)}</button>
        </div>
      </div>
      <div class="ds-tabs">${tabsHtml}</div>
      <div>${bodyHtml}</div>
    `;

    root.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.getAttribute('data-tab');
        render();
      });
    });
    root.querySelector('#ds-lang')?.addEventListener('click', () => {
      lang = lang === 'zh' ? 'en' : 'zh';
      // Persist the user's language preference in the host workbench prefs (default zh).
      send({ type: 'set-locale', locale: lang });
      render();
    });
    root.querySelector('#ds-refresh')?.addEventListener('click', () => {
      send({ type: 'refresh' });
    });
    root.querySelector('#ds-close')?.addEventListener('click', () => {
      if (typeof current?.cancel === 'function') current.cancel();
    });
    const advInput = root.querySelector('#ds-adv-q');
    advInput?.addEventListener('input', (e) => {
      advisorQuestion = e.target.value;
    });
    root.querySelector('#ds-adv-send')?.addEventListener('click', () => {
      if (advisorQuestion.trim()) {
        send({ type: 'advisor-consult', question: advisorQuestion.trim() });
        advisorQuestion = '';
      }
    });
    root.querySelectorAll('[data-adv-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        send({ type: 'set-advisor-mode', mode: btn.getAttribute('data-adv-mode') });
      });
    });
    root.querySelector('#ds-toggle-search')?.addEventListener('click', () => {
      send({ type: 'toggle-search-rewrite' });
    });
    root.querySelectorAll('[data-locale]').forEach((btn) => {
      btn.addEventListener('click', () => {
        lang = btn.getAttribute('data-locale') === 'en' ? 'en' : 'zh';
        send({ type: 'set-locale', locale: lang });
        render();
      });
    });
  }

  if (card?.el) {
    card.el.appendChild(style);
    card.el.appendChild(root);
  }
  render();

  return {
    update(next) {
      current = next;
      render();
    },
    dispose() {
      root.remove();
      style.remove();
    },
  };
}
