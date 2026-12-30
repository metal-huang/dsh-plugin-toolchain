// dsh-plugin-toolchain 官方 Plugins 页轻量工作台 UI（零构建纯 JS 真源，由 build-client.mjs 校验体积与边界）。
// 严格遵循 DSH 0.3 官方 UI 规范：
// - 零官方 Client UI 内部包运行时引用（仅使用 React 与原生 DOM）；
// - 仅使用 --dsw-alias-* 主题变量与原生可访问控件；
// - 零启动期后台扫描、零空闲定时器、卸载自动取消在途请求；
// - 体检后衔接官方精确版本安装（绝不装 latest、绝不自动安装、绝不替用户批准 approvedBuilds）。

window.__ModuleLoader__.load({
  id: 'dsh-plugin-toolchain',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dshPluginToolchain'

    const ROUTES = {
      overview: '/api/dsh-plugin-toolchain/overview',
      audit: '/api/dsh-plugin-toolchain/audit',
      inspectProject: '/api/dsh-plugin-toolchain/inspect-project',
      prototypes: '/api/dsh-plugin-toolchain/prototypes',
      projectPlan: '/api/dsh-plugin-toolchain/project-plan',
      verifyPlan: '/api/dsh-plugin-toolchain/verify-plan',
    }

    const FALLBACK_EN = {
      tabTitle: 'Plugin Tools',
      auditHeading: 'Pre-install Package Check',
      auditPlaceholder: 'Enter npm package name or exact version',
      auditButton: 'Audit Package',
      auditRunning: 'Checking...',
      auditDepsTree: 'Also scan transitive dependency install scripts',
      auditNote: 'Static analysis only — never executes target plugin code.',
      installExact: 'Continue install',
      riskClean: 'No covered risk findings',
      riskReview: 'Review required',
      riskNative: 'Contains native code',
      riskIncomplete: 'Incomplete scan',
      riskError: 'Check failed',
      devHeading: 'Plugin Development',
      workspaceLabel: 'Workspace',
      runInWorkspace: 'Run in workspace:',
      planConflictsTitle: 'Conflicts detected (command blocked until resolved):',
      planWarningsTitle: 'Warnings:',
      modeInspect: 'Inspect Workspace Plugin',
      modeCreate: 'Create New Project',
      modeGraduate: 'Graduate Create-Mode Prototype',
      noWorkspaceHint: 'No authorized workspace detected. Run CLI inside your plugin directory:',
      runStaticInspect: 'Inspect Project',
      verifyNotice:
        'Isolated verification (--unit / --load) isolates DSH_HOME state, not OS permissions.',
      recentHeading: 'Recent Checks',
      detailHeading: 'Plugin Security & Health Check',
      detailOfficialNote: 'Official bundle — static inspection available on demand.',
      detailScan: 'Inspect Plugin',
      detailRescan: 'Re-check',
      addActionTitle: 'Audit npm package before installing',
      addActionDesc: 'Inspect install scripts, native binaries, and size without running code.',
    }

    const FALLBACK_ZH = {
      tabTitle: '体检与开发',
      auditHeading: '安装前体检',
      auditPlaceholder: '输入 npm 包名或精确版本（如 dsh-session-recap@0.1.1）',
      auditButton: '开始体检',
      auditRunning: '体检中...',
      auditDepsTree: '同时检查间接依赖的安装脚本',
      auditNote: '纯静态分析，绝不执行目标插件代码；查询 npm 注册表需要联网。',
      installExact: '继续安装',
      riskClean: '本次静态检查未发现已覆盖风险项',
      riskReview: '需要审阅',
      riskNative: '包含本机代码',
      riskIncomplete: '检查不完整',
      riskError: '检查失败',
      devHeading: '插件开发',
      workspaceLabel: '工作区',
      runInWorkspace: '在工作区目录执行：',
      planConflictsTitle: '检测到目标冲突（解决前暂不可直接执行）：',
      planWarningsTitle: '注意事项：',
      modeInspect: '检查工作区插件',
      modeCreate: '新建工程计划',
      modeGraduate: '导出创造模式原型',
      noWorkspaceHint: '当前页面未检测到已授权工作区，可直接在插件目录运行以下命令：',
      runStaticInspect: '运行静态检查',
      verifyNotice:
        '隔离验证（--unit / --load）使用临时 DSH_HOME 软件状态隔离，目标代码仍以当前系统用户权限运行。',
      recentHeading: '最近检查',
      detailHeading: '插件体检',
      detailOfficialNote: '官方组合包，可按需运行静态体检。',
      detailScan: '检查此插件',
      detailRescan: '重新检查',
      addActionTitle: '安装前安全体检',
      addActionDesc: '不执行对方代码，先查看安装脚本、原生二进制与包体大小。',
    }

    function resolveApiUrl(path) {
      try {
        const base =
          typeof document !== 'undefined' && document.baseURI
            ? document.baseURI
            : 'http://127.0.0.1/'
        const clean = path.replace(/^\//, '')
        return new URL(clean, base).toString()
      } catch {
        return path
      }
    }

    async function postJson(path, body, signal) {
      const res = await fetch(resolveApiUrl(path), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal,
      })
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      return data
    }

    const styles = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '20px',
        padding: '16px 4px',
        color: 'var(--dsw-alias-text-primary, inherit)',
        fontSize: '13px',
        lineHeight: 1.5,
      },
      card: {
        border: '1px solid var(--dsw-alias-border-subtle, #e2e8f0)',
        borderRadius: '10px',
        padding: '16px',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      },
      heading: { margin: 0, fontSize: '14px', fontWeight: 600 },
      muted: { color: 'var(--dsw-alias-text-secondary, #64748b)', fontSize: '12px', margin: 0 },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      input: {
        flex: '1 1 240px',
        minWidth: '180px',
        padding: '7px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-default, #cbd5e1)',
        background: 'var(--dsw-alias-bg-primary, transparent)',
        color: 'var(--dsw-alias-text-primary, inherit)',
        fontSize: '13px',
      },
      btnPrimary: {
        padding: '7px 14px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-strong, #3b82f6)',
        background: 'var(--dsw-alias-brand-primary, #2563eb)',
        color: 'var(--dsw-alias-text-on-brand, #ffffff)',
        fontSize: '13px',
        fontWeight: 500,
        cursor: 'pointer',
      },
      btnSecondary: {
        padding: '6px 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-default, #cbd5e1)',
        background: 'var(--dsw-alias-bg-secondary, transparent)',
        color: 'var(--dsw-alias-text-primary, inherit)',
        fontSize: '12px',
        cursor: 'pointer',
      },
      btnStyle: (base, disabled) =>
        disabled ? { ...base, opacity: 0.5, cursor: 'not-allowed' } : base,
      code: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        padding: '8px 10px',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-secondary, rgba(148,163,184,0.12))',
        overflowX: 'auto',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
      },
      badge: (tone) => ({
        display: 'inline-block',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 600,
        border: '1px solid var(--dsw-alias-border-subtle, #cbd5e1)',
        background:
          tone === 'clean'
            ? 'var(--dsw-alias-status-success-bg, rgba(16,185,129,0.14))'
            : tone === 'error' || tone === 'native_code'
              ? 'var(--dsw-alias-status-danger-bg, rgba(239,68,68,0.14))'
              : 'var(--dsw-alias-status-warning-bg, rgba(245,158,11,0.14))',
      }),
    }

    function riskLabel(risk, t) {
      if (risk === 'clean') return t('riskClean')
      if (risk === 'native_code') return t('riskNative')
      if (risk === 'incomplete') return t('riskIncomplete')
      if (risk === 'error') return t('riskError')
      return t('riskReview')
    }

    function formatBytes(n) {
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
      return `${(n / (1024 * 1024)).toFixed(2)} MiB`
    }

    function renderAuditReportCard(report, t, onInstall) {
      if (!report) return null
      const canInstall =
        typeof onInstall === 'function' &&
        report.packageName &&
        report.resolvedVersion &&
        report.source === 'registry'
      return h(
        'div',
        {
          'data-testid': 'toolchain-audit-result',
          role: 'status',
          style: {
            borderTop: '1px solid var(--dsw-alias-border-subtle, #e2e8f0)',
            paddingTop: '10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          },
        },
        h(
          'div',
          { style: styles.row },
          h('strong', null, report.resolvedSpec || report.packageName || 'Package'),
          h('span', { style: styles.badge(report.risk) }, riskLabel(report.risk, t)),
          h(
            'span',
            { style: styles.muted },
            `${report.fileCount} files · ${formatBytes(report.unpackedBytes)} · ` +
              (report.source === 'local' ? 'local static' : 'registry static') +
              ' · targetCodeExecuted=false',
          ),
        ),
        report.findings && report.findings.length > 0
          ? h(
              'ul',
              { style: { margin: 0, paddingLeft: '18px', fontSize: '12px' } },
              report.findings
                .slice(0, 8)
                .map((f, idx) =>
                  h(
                    'li',
                    { key: `${f.code}-${idx}` },
                    `[${f.severity}] ${f.code} (${f.path}): ${f.detail}`,
                  ),
                ),
            )
          : null,
        canInstall
          ? h(
              'div',
              { style: styles.row },
              h(
                'button',
                {
                  type: 'button',
                  style: styles.btnPrimary,
                  'data-testid': 'toolchain-install-exact',
                  onClick: () =>
                    onInstall({
                      spec: `${report.packageName}@${report.resolvedVersion}`,
                      title: report.packageName,
                      version: report.resolvedVersion,
                    }),
                },
                `${t('installExact')} ${report.resolvedVersion}`,
              ),
            )
          : null,
      )
    }

    function PluginToolsTab(props) {
      const t = props && typeof props.t === 'function' ? props.t : (k) => FALLBACK_EN[k] || k
      const [overview, setOverview] = React.useState(null)
      const [spec, setSpec] = React.useState('')
      const [depsTree, setDepsTree] = React.useState(false)
      const [auditBusy, setAuditBusy] = React.useState(false)
      const [auditErr, setAuditErr] = React.useState(null)
      const [auditReport, setAuditReport] = React.useState(null)

      const [devMode, setDevMode] = React.useState('inspect')
      const [selectedWs, setSelectedWs] = React.useState('')
      const [selectedProj, setSelectedProj] = React.useState('')
      const [devBusy, setDevBusy] = React.useState(false)
      const [devErr, setDevErr] = React.useState(null)
      const [projReport, setProjReport] = React.useState(null)
      const [planPreview, setPlanPreview] = React.useState(null)
      const [prototypes, setPrototypes] = React.useState([])
      const [newName, setNewName] = React.useState('dsh-my-plugin')
      const [newTpl, setNewTpl] = React.useState('host-tool')
      const [newProfile, setNewProfile] = React.useState('minimal')
      const [selectedProto, setSelectedProto] = React.useState('')

      const abortRef = React.useRef(null)
      const seqRef = React.useRef({ prototypes: 0, projectPlan: 0, inspectProject: 0 })

      React.useEffect(() => {
        const ac = new AbortController()
        abortRef.current = ac
        postJson(ROUTES.overview, {}, ac.signal)
          .then((data) => {
            setOverview(data)
            const firstWs = data.workspaces?.length ? data.workspaces[0].workspaceId : ''
            if (firstWs) setSelectedWs(firstWs)
            const firstMatch = (data.projects || []).find((p) => p.workspaceId === firstWs)
            setSelectedProj(firstMatch ? firstMatch.projectId : '')
          })
          .catch(() => {})
        return () => ac.abort()
      }, [])

      const runAudit = () => {
        const clean = spec.trim()
        if (!clean || auditBusy) return
        setAuditBusy(true)
        setAuditErr(null)
        postJson(ROUTES.audit, { packageSpec: clean, depsTree }, abortRef.current?.signal)
          .then((rep) => {
            setAuditReport(rep)
            return postJson(ROUTES.overview, {}, abortRef.current?.signal)
              .then(setOverview)
              .catch(() => {})
          })
          .catch((e) => setAuditErr(e.message || String(e)))
          .finally(() => setAuditBusy(false))
      }

      const runInspectProject = () => {
        if (!selectedProj || devBusy) return
        const seq = ++seqRef.current.inspectProject
        setDevBusy(true)
        setDevErr(null)
        postJson(ROUTES.inspectProject, { projectId: selectedProj }, abortRef.current?.signal)
          .then((rep) => {
            if (seq === seqRef.current.inspectProject) setProjReport(rep)
          })
          .catch((e) => {
            if (seq === seqRef.current.inspectProject) setDevErr(e.message || String(e))
          })
          .finally(() => {
            if (seq === seqRef.current.inspectProject) setDevBusy(false)
          })
      }

      const runProjectPlan = (action) => {
        if (!selectedWs || devBusy) return
        const seq = ++seqRef.current.projectPlan
        setDevBusy(true)
        setDevErr(null)
        const payload =
          action === 'create'
            ? {
                action: 'create',
                workspaceId: selectedWs,
                name: newName.trim(),
                template: newTpl,
                profile: newProfile,
              }
            : {
                action: 'graduate',
                workspaceId: selectedWs,
                prototypeId: selectedProto,
                name: newName.trim(),
                profile: newProfile,
              }
        postJson(ROUTES.projectPlan, payload, abortRef.current?.signal)
          .then((plan) => {
            if (seq === seqRef.current.projectPlan) setPlanPreview(plan)
          })
          .catch((e) => {
            if (seq === seqRef.current.projectPlan) setDevErr(e.message || String(e))
          })
          .finally(() => {
            if (seq === seqRef.current.projectPlan) setDevBusy(false)
          })
      }

      const loadPrototypes = (wsIdOverride) => {
        const targetWs = wsIdOverride !== undefined ? wsIdOverride : selectedWs
        if (!targetWs) return
        const seq = ++seqRef.current.prototypes
        setDevBusy(true)
        setDevErr(null)
        postJson(ROUTES.prototypes, { workspaceId: targetWs }, abortRef.current?.signal)
          .then((res) => {
            if (seq !== seqRef.current.prototypes) return
            const list = res.prototypes || []
            setPrototypes(list)
            setSelectedProto(list.length ? list[0].id : '')
          })
          .catch((e) => {
            if (seq === seqRef.current.prototypes) setDevErr(e.message || String(e))
          })
          .finally(() => {
            if (seq === seqRef.current.prototypes) setDevBusy(false)
          })
      }

      const workspaces = overview?.workspaces || []
      const projects = overview?.projects || []
      const recent = overview?.recentReports || []
      const wsLabelById = Object.fromEntries(workspaces.map((w) => [w.workspaceId, w.label]))
      const activeWsLabel = wsLabelById[selectedWs] || ''

      const selectWorkspace = (nextWsId, { nextProjectId } = {}) => {
        seqRef.current.prototypes += 1
        seqRef.current.projectPlan += 1
        seqRef.current.inspectProject += 1
        setSelectedWs(nextWsId)
        setPrototypes([])
        setSelectedProto('')
        setPlanPreview(null)
        setDevErr(null)
        setDevBusy(false)
        const resolvedProj =
          nextProjectId !== undefined
            ? nextProjectId
            : projects.find((p) => p.workspaceId === nextWsId)?.projectId || ''
        setSelectedProj(resolvedProj)
        if (!resolvedProj || resolvedProj !== selectedProj) setProjReport(null)
        if (devMode === 'graduate' && nextWsId) loadPrototypes(nextWsId)
      }

      const renderPlanPreviewDetails = (plan) => {
        const conflicts = plan.conflicts || []
        const warnings = plan.warnings || []
        const blocked = plan.ok === false || conflicts.length > 0
        const wsLabel = plan.workspaceLabel || activeWsLabel
        return [
          wsLabel
            ? h(
                'p',
                { key: 'ws', 'data-testid': 'toolchain-plan-workspace', style: styles.muted },
                `${t('runInWorkspace')} ${wsLabel}`,
              )
            : null,
          blocked
            ? h(
                'div',
                {
                  key: 'conflicts',
                  'data-testid': 'toolchain-plan-conflicts',
                  role: 'alert',
                  style: {
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-status-danger-text, #ef4444)',
                    background: 'var(--dsw-alias-status-danger-bg, rgba(239,68,68,0.12))',
                    fontSize: '12px',
                  },
                },
                h('strong', null, t('planConflictsTitle')),
                h(
                  'ul',
                  { style: { margin: '4px 0 0', paddingLeft: '18px' } },
                  conflicts.map((c, idx) =>
                    h('li', { key: `${c.path}-${idx}` }, `${c.path}: ${c.reason}`),
                  ),
                ),
              )
            : h(
                'pre',
                { key: 'cmd', 'data-testid': 'toolchain-plan-command', style: styles.code },
                plan.recommendedCommand,
              ),
          warnings.length > 0
            ? h(
                'div',
                {
                  key: 'warnings',
                  'data-testid': 'toolchain-plan-warnings',
                  style: { ...styles.muted, fontSize: '12px' },
                },
                h('strong', null, t('planWarningsTitle')),
                h(
                  'ul',
                  { style: { margin: '4px 0 0', paddingLeft: '18px' } },
                  warnings.map((w, idx) =>
                    h('li', { key: `${w.code || idx}-${idx}` }, `[${w.code}] ${w.detail}`),
                  ),
                ),
              )
            : null,
        ]
      }

      return h(
        'div',
        {
          style: styles.root,
          'data-dsh-plugin': 'dsh-plugin-toolchain',
          'data-testid': 'toolchain-tab',
        },
        // Section 1: Pre-install Package Check (all users)
        h(
          'section',
          { style: styles.card, 'aria-label': t('auditHeading') },
          h('h3', { style: styles.heading }, t('auditHeading')),
          h(
            'div',
            { style: styles.row },
            h('input', {
              type: 'text',
              value: spec,
              placeholder: t('auditPlaceholder'),
              'aria-label': t('auditHeading'),
              'data-testid': 'toolchain-audit-input',
              style: styles.input,
              onChange: (e) => setSpec(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') runAudit()
              },
            }),
            h(
              'button',
              {
                type: 'button',
                disabled: auditBusy || !spec.trim(),
                style: styles.btnStyle(styles.btnPrimary, auditBusy || !spec.trim()),
                'data-testid': 'toolchain-audit-btn',
                onClick: runAudit,
              },
              auditBusy ? t('auditRunning') : t('auditButton'),
            ),
          ),
          h(
            'label',
            { style: { ...styles.row, fontSize: '12px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: depsTree,
              onChange: (e) => setDepsTree(e.target.checked),
            }),
            t('auditDepsTree'),
          ),
          h('p', { style: styles.muted }, t('auditNote')),
          auditErr
            ? h(
                'p',
                {
                  style: { ...styles.muted, color: 'var(--dsw-alias-status-danger-text, #ef4444)' },
                },
                auditErr,
              )
            : null,
          renderAuditReportCard(auditReport, t, props?.install),
        ),
        // Section 2: Plugin Development (plugin authors)
        h(
          'section',
          { style: styles.card, 'aria-label': t('devHeading') },
          h('h3', { style: styles.heading }, t('devHeading')),
          h(
            'div',
            { style: styles.row },
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'toolchain-mode-inspect',
                style: devMode === 'inspect' ? styles.btnPrimary : styles.btnSecondary,
                onClick: () => setDevMode('inspect'),
              },
              t('modeInspect'),
            ),
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'toolchain-mode-create',
                style: devMode === 'create' ? styles.btnPrimary : styles.btnSecondary,
                onClick: () => setDevMode('create'),
              },
              t('modeCreate'),
            ),
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'toolchain-mode-graduate',
                style: devMode === 'graduate' ? styles.btnPrimary : styles.btnSecondary,
                onClick: () => {
                  setDevMode('graduate')
                  loadPrototypes()
                },
              },
              t('modeGraduate'),
            ),
          ),
          workspaces.length > 0
            ? h(
                'div',
                { style: styles.row },
                h(
                  'label',
                  {
                    htmlFor: 'toolchain-ws-select',
                    style: { ...styles.muted, fontWeight: 600 },
                  },
                  t('workspaceLabel'),
                ),
                h(
                  'select',
                  {
                    id: 'toolchain-ws-select',
                    'data-testid': 'toolchain-workspace-select',
                    value: selectedWs,
                    style: styles.input,
                    onChange: (e) => selectWorkspace(e.target.value),
                  },
                  workspaces.map((w) =>
                    h(
                      'option',
                      { key: w.workspaceId, value: w.workspaceId },
                      w.hasCreatedPrototypes ? `${w.label} [prototypes]` : w.label,
                    ),
                  ),
                ),
              )
            : null,
          workspaces.length === 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('p', { style: styles.muted }, t('noWorkspaceHint')),
                h(
                  'pre',
                  { style: styles.code },
                  [
                    'npx dsh-plugin-toolchain create my-dsh-plugin --template host-tool',
                    'npx dsh-plugin-toolchain graduate --list',
                    'npx dsh-plugin-toolchain verify --dir . --unit --load',
                  ].join('\n'),
                ),
              )
            : devMode === 'inspect'
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                  h(
                    'div',
                    { style: styles.row },
                    h(
                      'select',
                      {
                        'data-testid': 'toolchain-project-select',
                        value: selectedProj,
                        style: styles.input,
                        onChange: (e) => {
                          const nextProj = e.target.value
                          const hit = projects.find((p) => p.projectId === nextProj)
                          if (hit && hit.workspaceId && hit.workspaceId !== selectedWs) {
                            selectWorkspace(hit.workspaceId, { nextProjectId: nextProj })
                          } else {
                            seqRef.current.inspectProject += 1
                            setSelectedProj(nextProj)
                            setProjReport(null)
                            setDevBusy(false)
                          }
                        },
                      },
                      projects.map((p) => {
                        const wsTag = wsLabelById[p.workspaceId]
                        const loc = wsTag ? `${wsTag}/${p.label}` : p.label
                        return h(
                          'option',
                          { key: p.projectId, value: p.projectId },
                          `${p.name} (${loc})`,
                        )
                      }),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: devBusy || !selectedProj,
                        style: styles.btnStyle(styles.btnPrimary, devBusy || !selectedProj),
                        'data-testid': 'toolchain-inspect-project-btn',
                        onClick: runInspectProject,
                      },
                      t('runStaticInspect'),
                    ),
                  ),
                  projReport
                    ? h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                        h(
                          'div',
                          { style: styles.row },
                          h('strong', null, `${projReport.name}@${projReport.version || '-'}`),
                          h(
                            'span',
                            {
                              style: styles.badge(
                                projReport.checks.structure.status === 'passed' ? 'clean' : 'error',
                              ),
                            },
                            `Structure: ${projReport.checks.structure.status}`,
                          ),
                          h(
                            'span',
                            {
                              style: styles.badge(
                                projReport.checks.declaredCompat.status === 'passed'
                                  ? 'clean'
                                  : 'review',
                              ),
                            },
                            `Compat: ${projReport.checks.declaredCompat.status}`,
                          ),
                          h(
                            'span',
                            {
                              style: styles.badge(
                                projReport.checks.releaseReadiness.status === 'passed'
                                  ? 'clean'
                                  : 'review',
                              ),
                            },
                            `Release: ${projReport.checks.releaseReadiness.status}`,
                          ),
                        ),
                        h('p', { style: styles.muted }, t('verifyNotice')),
                        h(
                          'pre',
                          { style: styles.code },
                          projReport.checks.verification.recommendedCommand,
                        ),
                      )
                    : null,
                )
              : devMode === 'create'
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                    h(
                      'div',
                      { style: styles.row },
                      h('input', {
                        type: 'text',
                        value: newName,
                        style: styles.input,
                        onChange: (e) => setNewName(e.target.value),
                      }),
                      h(
                        'select',
                        {
                          value: newTpl,
                          style: styles.btnSecondary,
                          onChange: (e) => setNewTpl(e.target.value),
                        },
                        h('option', { value: 'host-tool' }, 'host-tool'),
                        h('option', { value: 'ui-panel' }, 'ui-panel'),
                        h('option', { value: 'fullstack' }, 'fullstack'),
                      ),
                      h(
                        'select',
                        {
                          value: newProfile,
                          style: styles.btnSecondary,
                          onChange: (e) => setNewProfile(e.target.value),
                        },
                        h('option', { value: 'minimal' }, 'minimal'),
                        h('option', { value: 'e2e' }, 'e2e'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          disabled: devBusy,
                          style: styles.btnStyle(styles.btnPrimary, devBusy),
                          'data-testid': 'toolchain-preview-create-btn',
                          onClick: () => runProjectPlan('create'),
                        },
                        'Preview Plan',
                      ),
                    ),
                    planPreview && planPreview.kind === 'create'
                      ? h(
                          'div',
                          {
                            'data-testid': 'toolchain-create-preview',
                            style: { display: 'flex', flexDirection: 'column', gap: '6px' },
                          },
                          h(
                            'p',
                            { style: styles.muted },
                            `${planPreview.files.length} files · target: ${planPreview.target}`,
                          ),
                          ...renderPlanPreviewDetails(planPreview),
                        )
                      : null,
                  )
                : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                    prototypes.length === 0
                      ? h(
                          'p',
                          { style: styles.muted },
                          'No .dsh-created-plugins prototypes found in workspace.',
                        )
                      : h(
                          'div',
                          { style: styles.row },
                          h(
                            'select',
                            {
                              'data-testid': 'toolchain-prototype-select',
                              value: selectedProto,
                              style: styles.input,
                              onChange: (e) => setSelectedProto(e.target.value),
                            },
                            prototypes.map((p) =>
                              h(
                                'option',
                                { key: p.id, value: p.id },
                                `${p.id} (${p.packageName || 'unknown'})`,
                              ),
                            ),
                          ),
                          h('input', {
                            type: 'text',
                            value: newName,
                            style: styles.input,
                            onChange: (e) => setNewName(e.target.value),
                          }),
                          h(
                            'button',
                            {
                              type: 'button',
                              disabled: devBusy || !selectedProto,
                              style: styles.btnStyle(styles.btnPrimary, devBusy || !selectedProto),
                              'data-testid': 'toolchain-preview-graduate-btn',
                              onClick: () => runProjectPlan('graduate'),
                            },
                            'Preview Graduate',
                          ),
                        ),
                    planPreview && planPreview.kind === 'graduate'
                      ? h(
                          'div',
                          {
                            'data-testid': 'toolchain-graduate-preview',
                            style: { display: 'flex', flexDirection: 'column', gap: '6px' },
                          },
                          h(
                            'p',
                            { style: styles.muted },
                            `${planPreview.oldPackageName} -> ${planPreview.packageName} · ${planPreview.files.length} files · ${planPreview.unresolvedReferences.length} unresolved ref(s)`,
                          ),
                          ...renderPlanPreviewDetails(planPreview),
                        )
                      : null,
                  ),
          devErr
            ? h(
                'p',
                {
                  style: { ...styles.muted, color: 'var(--dsw-alias-status-danger-text, #ef4444)' },
                },
                devErr,
              )
            : null,
        ),
        // Section 3: Recent Checks
        recent.length > 0
          ? h(
              'section',
              { style: styles.card, 'aria-label': t('recentHeading') },
              h('h3', { style: styles.heading }, t('recentHeading')),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                recent.slice(0, 8).map((item, idx) =>
                  h(
                    'div',
                    {
                      key: `${item.label}-${idx}`,
                      style: { ...styles.row, justifyContent: 'space-between' },
                    },
                    h('span', null, item.label),
                    h('span', { style: styles.badge(item.risk) }, riskLabel(item.risk, t)),
                  ),
                ),
              ),
            )
          : null,
      )
    }

    function PluginDetailAuditSection(props) {
      const subject = props && props.subject
      const pkg =
        subject && (subject.kind === 'bundle' || subject.kind === 'row') && subject.pkg?.name
          ? subject.pkg
          : null
      const pkgName = pkg ? pkg.name : ''
      const pkgVersion = pkg && typeof pkg.version === 'string' ? pkg.version : ''
      const t = props && typeof props.t === 'function' ? props.t : (k) => FALLBACK_EN[k] || k
      const [report, setReport] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const abortRef = React.useRef(null)

      // Read cached report only; zero network or disk scan on browse.
      React.useEffect(() => {
        if (!pkgName) return undefined
        const ac = new AbortController()
        abortRef.current = ac
        setReport(null)
        setErr(null)
        postJson(ROUTES.overview, { cachedPackage: pkgName }, ac.signal)
          .then((data) => {
            const cached = data?.cachedAudit
            if (!cached) return
            if (pkgVersion && cached.resolvedVersion && cached.resolvedVersion !== pkgVersion) {
              return
            }
            setReport(cached)
          })
          .catch(() => {})
        return () => ac.abort()
      }, [pkgName, pkgVersion])

      // `item` subjects have no `pkg`; render null cleanly after unconditional hooks.
      if (!pkg) return null

      const triggerScan = () => {
        if (busy) return
        setBusy(true)
        setErr(null)
        postJson(ROUTES.audit, { bundleName: pkg.name, depsTree: false }, abortRef.current?.signal)
          .then(setReport)
          .catch((e) => setErr(e.message || String(e)))
          .finally(() => setBusy(false))
      }

      return h(
        'section',
        {
          'data-dsh-plugin': 'dsh-plugin-toolchain-detail',
          'data-testid': 'toolchain-detail-section',
          style: { ...styles.card, marginTop: '12px' },
        },
        h(
          'div',
          { style: { ...styles.row, justifyContent: 'space-between' } },
          h('h4', { style: styles.heading }, t('detailHeading')),
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              style: styles.btnStyle(styles.btnSecondary, busy),
              'data-testid': 'toolchain-detail-scan-btn',
              onClick: triggerScan,
            },
            busy ? t('auditRunning') : report ? t('detailRescan') : t('detailScan'),
          ),
        ),
        pkg.official && !report ? h('p', { style: styles.muted }, t('detailOfficialNote')) : null,
        err
          ? h(
              'p',
              { style: { ...styles.muted, color: 'var(--dsw-alias-status-danger-text, #ef4444)' } },
              err,
            )
          : null,
        renderAuditReportCard(report, t, null),
      )
    }

    function AddPluginAuditAction(props) {
      const t = props && typeof props.t === 'function' ? props.t : (k) => FALLBACK_EN[k] || k
      return h(
        'button',
        {
          type: 'button',
          'data-testid': 'toolchain-add-action',
          style: {
            width: '100%',
            textAlign: 'left',
            padding: '10px 12px',
            border: 'none',
            background: 'transparent',
            color: 'var(--dsw-alias-text-primary, inherit)',
            cursor: 'pointer',
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
          },
          onClick: () => {
            if (typeof props?.onDismiss === 'function') props.onDismiss()
          },
        },
        h('span', { style: { fontWeight: 600, fontSize: '13px' } }, t('addActionTitle')),
        h('span', { style: styles.muted }, t('addActionDesc')),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        if (ctx?.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(
            () => ctx.locale.register(NS, { en: FALLBACK_EN, zh: FALLBACK_ZH }),
            'dsh-plugin-toolchain: locale',
          )
        }
        const t =
          ctx?.locale && typeof ctx.locale.bind === 'function'
            ? ctx.locale.bind(NS)
            : (key) => FALLBACK_EN[key] || key

        if (ctx?.slots && typeof ctx.slots.inject === 'function') {
          ctx.slots.inject('plugins.tab', () =>
            ctx.slots.register(
              {
                name: 'plugins.tab',
                id: 'dsh-plugin-toolchain',
                order: 20,
                label: () => t('tabTitle'),
                locale: NS,
              },
              PluginToolsTab,
            ),
          )
          ctx.slots.inject('plugins.detail.section', () =>
            ctx.slots.register(
              {
                name: 'plugins.detail.section',
                id: 'dsh-plugin-toolchain.detail',
                order: 10,
                locale: NS,
              },
              PluginDetailAuditSection,
            ),
          )
          ctx.slots.inject('plugins.add.actions', () =>
            ctx.slots.register(
              {
                name: 'plugins.add.actions',
                id: 'dsh-plugin-toolchain.audit-action',
                order: 15,
                locale: NS,
              },
              AddPluginAuditAction,
            ),
          )
        }
      },
    }
  },
})
