import type { JsonValue } from 'orca'

const now = Date.now()
type Fixture = { rules: string[] } & Record<'repos' | 'items' | 'chats' | 'worktrees', Record<string, JsonValue>[]>

export const fixture: Fixture = {
  rules: ['/sample/erp-ai-assistant/AGENTS.md', '/sample/huiyinwanjia/AGENTS.md'],
  repos: [
    { id: 'erp', kind: 'git', path: '/sample/erp-ai-assistant' },
    { id: 'design', kind: 'git', path: '/sample/huiyinwanjia' },
    { id: 'preview', kind: 'git', path: '/sample/psd-signage-preview' },
    { id: 'notes', kind: 'git', path: '/sample/notes', displayName: '工作笔记' }
  ],
  chats: [
    { id: 'home', title: '项目', home: true },
    { id: 'c-erp', title: '小灵 ERP 项目负责人' },
    { id: 'c-design', title: '慧印万佳项目负责人' }
  ],
  worktrees: [{ id: 'tree', workspaceKind: 'git', repoId: 'design', agents: [
    { agentType: 'Codex', state: 'working', taskTitle: '检查大图导出时的文字清晰度' }
  ] }],
  items: [
    { number: 21, title: '报价单的折扣显示方式', createdAt: now - 6000000, lastEventId: 'e21', status: 'needs_you',
      chat: { id: 'c-erp' }, question: { gist: '销售同事需要核对合同金额，客户也想看懂最终价格。', decisions: [
        { question: '报价单上怎样显示折扣？', replies: [
          { label: '同时显示原价和折后价', recommended: true }, { label: '只显示折后价' }
        ] }
      ] } },
    { number: 22, title: '海报预览页做好了', createdAt: now - 4200000, lastEventId: 'e22', status: 'needs_you',
      chat: { id: 'c-design' }, question: { gist: '手机上也能放大看文字了。', text: '新版预览效果满意吗？\n- 满意，标为完成\n- 还要改' } },
    { number: 23, title: '选择导出的文件格式', createdAt: now - 3000000, lastEventId: 'e23', status: 'needs_you',
      chat: { id: 'c-design' }, question: '优先支持哪种格式？\n- PDF\n- PNG' },
    { number: 24, title: '小灵 ERP 历史报价归档', createdAt: now - 1200000, lastEventId: 'e24',
      status: 'needs_you', question: '先归档今年以前的报价吗？' },
    { number: 25, title: '导出报价单时保留客户备注', createdAt: now - 900000, status: 'planned', chat: { id: 'c-erp' } },
    { number: 26, title: '整理常用规格的模板', createdAt: now - 600000, status: 'planned', chat: { id: 'c-erp' } },
    { number: 27, title: '支持按客户筛选', closedAt: now - 86400000, status: 'done', chat: { id: 'c-erp' } },
    { number: 28, title: '核对导出分辨率', status: 'in_progress', chat: { id: 'c-design' } }
  ]
}

function scenario(initialTab = 'queue', empty = false) {
  const items = empty ? fixture.items.filter(i => i.status !== 'needs_you') : fixture.items
  return { storage: { __mockSnapshot: { ...fixture, items }, __initialTab: initialTab,
    queueState: { tailOrder: {}, pendingHandled: {}, grilling: {} } } }
}

export const scenarios = {
  focus: scenario('queue', false),
  empty: scenario('queue', true),
  projects: scenario('projects', false),
  models: { storage: {
    ...scenario('models').storage,
    __mockSnapshot: { ...fixture, botLayers: [
      { name: '项目', agent: 'antigravity', exists: true },
      { name: '项目经理', agent: 'claude', exists: true }
    ], botLaunches: {
      项目: { model: 'gemini-4-neon', effort: 'high' },
      项目经理: { model: '', effort: '' }
    }, modelCatalog: { fetchedAt: now, agents: [
      { id: 'codex', name: 'Codex', isDefault: true, models: [
        { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] }
      ] },
      { id: 'claude', name: 'Claude', models: [
        { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
      ] },
      { id: 'antigravity', name: 'Antigravity', models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
      ] },
      { id: 'grok', name: 'Grok', models: [{ id: 'grok-4.7', label: 'Grok 4.7', efforts: [] }] }
    ] } }
  } }
}
