
    /* ──────────────── 控制中心整页 + 侧边栏入口 + 会话「规则」视图 ──────────────── */

    const TABS = [
      { id: 'overview', label: '总览', icon: IconCheckOutline16 },
      { id: 'rule', label: '规则', icon: IconContextInjectionOutline16 },
      { id: 'mcp', label: 'MCP 服务器', icon: IconCordisPluginOutline14 },
      { id: 'settings', label: '设置', icon: IconSettingsOutline16 },
    ]

    /**
     * 侧边栏底部入口（`sidebar.footer.action`，正好在「设置」上方）。
     */
    function ControlCenterEntry({ wide }) {
      const panel = usePanelState()
      return h(
        'div',
        { className: wide ? 'dcc-sideentry-row' : 'dcc-sideentry-row dcc-sideentry-railrow' },
        h(
          'button',
          {
            type: 'button',
            className: wide ? 'dcc-sideentry' : 'dcc-sideentry dcc-sideentry-rail',
            'data-active': panel.open,
            'data-rail': wide ? undefined : 'true',
            title: '控制中心',
            'aria-label': '控制中心',
            onClick: () => (panel.open ? panelStore.close() : panelStore.open()),
          },
          h(IconSettingsOutline16, { size: wide ? 16 : 18 }),
          wide ? h('span', { className: 'dcc-sideentry-label' }, '控制中心') : null,
        ),
      )
    }

    /** 每个标签页右上角的条目数。 */
    function tabCount(state, id) {
      if (state === null) return null
      if (id === 'rule') return state.rules.items.length
      if (id === 'mcp') return state.mcp.items.length
      return null
    }

    /** 总览：规则、MCP、注入预算与最近变更，点卡片切到对应页。 */
    function OverviewSection({ state, act, busy, error, setTab }) {
      const rules = state.rules ?? { items: [], injectBytes: 0 }
      const mcp = state.mcp ?? { items: [] }
      const budget = Number(state.budget?.rules ?? 0)
      const used = Number(rules.injectBytes ?? 0)
      const percent = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0
      const statCard = (key, value, label, supporting, Icon, tone, tab) =>
        h(
          'button',
          { key, type: 'button', className: 'dcc-statcard', 'data-tone': tone, onClick: () => setTab(tab) },
          h('span', { className: 'dcc-stat-icon' }, h(Icon, { size: 18 })),
          h('span', { className: 'dcc-statvalue' }, String(value)),
          h('span', { className: 'dcc-statlabel' }, label),
          h('span', { className: 'dcc-stat-support' }, supporting),
        )
      const recent = [
        ...rules.items.slice(0, 3).map((rule) => ({
          key: `rule:${rule.file ?? rule.name}`,
          title: rule.name,
          meta: rule.mode === 'always' ? '强加载' : '按需',
          supporting: rule.mode === 'always' ? '强加载 · 正文注入每个会话' : '按需 · 只给路径索引',
          tab: 'rule',
        })),
        ...mcp.items.slice(0, 2).map((server) => ({
          key: `mcp:${server.rowId ?? server.name}`,
          title: server.name,
          meta: `${server.transport ?? 'MCP'} · ${server.status?.state === 'mounted' ? '已挂载' : '未激活'}`,
          supporting: '由连接器提供工具，控制中心不重复注入',
          tab: 'mcp',
        })),
      ]
      return h(
        'div',
        { className: 'dcc-layout' },
        h(ErrorLine, { text: error }),
        h(
          'div',
          { className: 'dcc-statgrid' },
          statCard('rules', rules.items.length, '全局规则', `${rules.alwaysCount ?? 0} 条强加载 · ${rules.ondemandCount ?? 0} 条按需`, IconContextInjectionOutline16, 'primary', 'rule'),
          statCard('mcp', mcp.items.length, 'MCP 服务器', mcp.ready === false ? '连接器不可用' : '连接器已同步', IconCordisPluginOutline14, 'tonal', 'mcp'),
          statCard('budget', `${percent}%`, '注入预算', `已用 ${formatBytes(used)} / ${formatBytes(budget)}`, IconSparkle16, 'surface', 'rule'),
        ),
        h(
          'div',
          { className: 'dcc-field' },
          h('span', { className: 'dcc-label' }, `规则注入 ${formatBytes(used)} / ${formatBytes(budget)}`),
          h('div', { className: 'dcc-progress' }, h('div', { className: 'dcc-progress-fill', style: { width: `${percent}%` } })),
        ),
        h(
          'div',
          { className: 'dcc-quick' },
          h(Button, { variant: 'primary', icon: h(IconPlusOutline16, { size: 14 }), onClick: () => setTab('rule') }, '新建规则'),
          h(Button, { variant: 'outline', icon: h(IconPlusOutline16, { size: 14 }), onClick: () => setTab('mcp') }, '添加 MCP'),
        ),
        h('div', { className: 'dcc-label' }, '最近变更'),
        h(
          'div',
          { className: 'dcc-list' },
          recent.length === 0
            ? h(Empty, { text: '还没有规则或 MCP 服务器。' })
            : recent.map((item) =>
                h(Card, {
                  key: item.key,
                  title: item.title,
                  badges: h(Badge, null, item.meta),
                  desc: item.supporting,
                  onPick: () => setTab(item.tab),
                }),
              ),
        ),
      )
    }

    /** 设置：只暴露本插件真实存在的字段（优化开关、审批档位、路由）。 */
    function SettingsSection({ state, act, busy, error }) {
      const settings = state.settings ?? {}
      const [draft, setDraft] = useState(() => ({
        optimize: { ...(settings.optimize ?? {}) },
        rules: { ...(settings.rules ?? {}) },
      }))
      const patchOptimize = (values) => setDraft((previous) => ({ ...previous, optimize: { ...previous.optimize, ...values } }))
      const patchRules = (values) => setDraft((previous) => ({ ...previous, rules: { ...previous.rules, ...values } }))
      const save = async () => {
        const { ok } = await act.run({ section: 'settings', op: 'save', settings: draft })
        if (!ok) return
      }
      return h(
        'div',
        { className: 'dcc-layout' },
        h(ErrorLine, { text: error }),
        h(
          'div',
          { className: 'dcc-field' },
          h('span', { className: 'dcc-label' }, '输入框提示词优化'),
          h(Toggle, { checked: draft.optimize.enabled !== false, onChange: (value) => patchOptimize({ enabled: value }), label: '显示 ✨ 优化按钮' }),
        ),
        h(
          'div',
          { className: 'dcc-field' },
          h('span', { className: 'dcc-label' }, 'AI 改规则'),
          h(
            'select',
            { value: draft.rules.approval ?? 'ask', onChange: (event) => patchRules({ approval: event.target.value }) },
            h('option', { value: 'ask' }, '每次询问'),
            h('option', { value: 'allow' }, '始终允许'),
            h('option', { value: 'deny-always' }, '禁止且不再询问'),
          ),
        ),
        h(
          'div',
          { className: 'dcc-field' },
          h('span', { className: 'dcc-label' }, '优化专属模型'),
          h(
            'input',
            {
              type: 'text',
              value: draft.optimize.model ?? '',
              placeholder: '留空跟随 DSH 默认模型',
              onChange: (event) => patchOptimize({ model: event.target.value }),
            },
          ),
        ),
        h('div', { className: 'dcc-hint' }, 'MCP 工具注入由连接器负责，控制中心不重复注入。'),
        h(
          'div',
          { className: 'dcc-foot' },
          h(Button, { variant: 'primary', disabled: busy, onClick: save }, '保存设置'),
        ),
      )
    }

    /**
     * 控制中心整页。
     *
     * 挂在 `shell.overlay`（list 型、root 作用域）上，覆盖整个窗口——所以它是一个网页。
     * 顶部留白由 `useTitleBarGuard` 量出来：只在面板顶边真的压到 Windows 窗口按钮那一条时才补 padding。
     *
     * **这里只管全局规则**：项目规则由会话里的「规则」视图负责。
     */
    function ControlCenterPanel() {
      const panel = usePanelState()
      const rootRef = useRef(null)
      const guard = useTitleBarGuard(rootRef)
      const [tab, setTab] = useState('overview')
      const ctl = useController({})
      const { state, error, busy, flash, setFlash, act } = ctl

      // 外部（侧边栏入口）把面板叫起来时，切到它要求的那一页。
      useEffect(() => {
        if (!panel.open) return
        if (panel.tab !== null && panel.tab !== undefined) setTab(panel.tab)
      }, [panel.open, panel.tab])

      // Esc 关闭整页。
      useEffect(() => {
        if (!panel.open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') panelStore.close()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [panel.open])

      if (!panel.open) return null

      return h(
        'div',
        { className: 'dcc dcc-panel', ref: rootRef, style: { paddingTop: `${guard.top}px`, paddingLeft: `${guard.left}px` } },
        h(
          'div',
          { className: 'dcc-padlines', 'aria-hidden': 'true' },
          h('div', { className: 'dcc-padline' }),
          h('div', { className: 'dcc-padline' }),
        ),
        h(
          'div',
          { className: 'dcc-panel-head' },
          h('h2', { className: 'dcc-title' }, '控制中心'),
          h('div', { className: 'dcc-sub' }, state === null ? '加载中…' : `数据根目录 ${state.root}`),
          h(
            'button',
            {
              type: 'button',
              className: 'dcc-close',
              title: '关闭控制中心，返回 DSH 主界面',
              'aria-label': '关闭控制中心，返回 DSH 主界面',
              onClick: () => panelStore.close(),
            },
            h(IconCloseOutline16, { size: 16 }),
          ),
        ),
        h(
          'div',
          { className: 'dcc-tabs' },
          ...TABS.map((item) =>
            h(
              'button',
              { key: item.id, type: 'button', className: 'dcc-tab', 'data-active': tab === item.id, onClick: () => setTab(item.id) },
              h(item.icon, { size: 14 }),
              item.label,
              tabCount(state, item.id) === null ? null : h('span', { className: 'dcc-count' }, tabCount(state, item.id)),
            ),
          ),
        ),
        h(Toast, { flash, onClose: () => setFlash(null) }),
        state === null
          ? h(Empty, { text: error === null ? '正在读取…' : `读取失败：${error}` })
          : h(
              'div',
              { className: 'dcc-panel-body' },
              tab === 'overview' ? h(OverviewSection, { state, act, busy, error, setTab }) : null,
              tab === 'rule' ? h(RulesSection, { state, act, busy, error, scope: 'global', workspace: '' }) : null,
              tab === 'mcp' ? h(McpTab, { state, act, busy, error }) : null,
              tab === 'settings' ? h(SettingsSection, { state, act, busy, error }) : null,
            ),
      )
    }

    /**
     * 会话里的「规则」视图（`conversation.view`，与「对话」「轨迹」并排）。
     *
     * 这是**项目规则**的唯一编辑入口。编辑的是当前会话工作区的项目规则：
     * host 用 session id 反查工作目录，浏览器侧因此不需要猜会话快照的形状。
     */
    function ProjectRulesView({ sessionId }) {
      const ctl = useController({ session: sessionId })
      // 平台的输入框与左右两条宽度拖动边缘跟规则页无关，本页在位时给 <body> 打标记。
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        document.body.setAttribute('data-dcc-rules-view', '')
        return () => document.body.removeAttribute('data-dcc-rules-view')
      }, [])
      const { state, error, busy, act } = ctl
      if (state === null) return h(Empty, { text: error === null ? '正在读取项目规则…' : `读取失败：${error}` })
      const workspace = state.project?.workspace ?? ''
      return h(
        'div',
        { className: 'dcc dcc-view' },
        h(Toast, { flash: ctl.flash, onClose: () => ctl.setFlash(null) }),
        h(RulesSection, { state, act, busy, error, scope: 'project', workspace }),
      )
    }
