// @vitest-environment jsdom
/** Checks the standalone workspace's primary task flow, brand icon, inline message receipts, inspector coordination, and pipeline view. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StandaloneRoot } from '../src/client/standalone-web.tsx'
import { formatSmartTimestamp } from '../src/client/standalone-api.ts'

vi.mock('../src/client/app.tsx', () => ({ App: () => <div data-testid="management-content">Management content</div> }))
vi.mock('../src/client/panel-draft.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/client/panel-draft.ts')>(),
  readPanelDraftImages: async () => [],
}))
declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  localStorage.clear()
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('panel/messages')
    ? {
        messages: [
          { id: 'm1', sender: 'operator', text: '不要一直弹 shell 窗，见 D:\example\RHarness\\.artifacts\\openclaw-to-rharness-plan.md', at: '2026-11-07T15:42:06Z' },
        ],
        next: 1,
        receipts: {
          m1: {
            triggerId: 'panel:m1',
            kind: 'followup',
            ticketId: '809ac0ef46b95c33ce07874b59835bc8',
            ticketTitle: '面板重设计与防弹窗',
            ticketState: 'completed',
            sessionId: 'worker-809ac0ef46b95c33ce07874b59835bc8',
            branch: 'agent/panel-layout-redesign',
            acked: true,
          },
        },
        topics: [
          { conversation: 'main', title: '面板重设计与防弹窗', messageCount: 2, ticketCount: 1, status: 'completed', updatedAt: '2026-11-07T15:42:06Z' },
        ],
      }
    : url.includes('markdown/list')
      ? {
          items: [
            { path: '.artifacts/openclaw-to-rharness-plan.md', title: 'OpenClaw 迁移方案', group: 'artifacts', size: 1024, updatedAt: '2026-11-08T11:50:00Z', nodeName: 'claw' },
          ],
        }
    : url.includes('markdown/read')
      ? {
          path: '.artifacts/openclaw-to-rharness-plan.md',
          resolvedPath: 'D:/example/RHarness/.artifacts/openclaw-to-rharness-plan.md',
          title: 'OpenClaw 迁移方案',
          content: '# OpenClaw 迁移方案\n\n## 1. 业务盘点\n\n| 业务 | 建议 |\n|---|---|\n| 邮件与待办 | 首批只读接入 |',
          size: 1024,
          updatedAt: '2026-11-08T11:50:00Z',
          sourceNode: 'claw',
        }
    : url.includes('sessions/worker-809ac0ef46b95c33ce07874b59835bc8')
      ? {
          id: 'worker-809ac0ef46b95c33ce07874b59835bc8',
          title: '面板重设计与防弹窗',
          status: 'idle',
          cwd: '/work/wt',
          model: { provider: 'niumacode', model: 'gpt-6.1-sol' },
          tools: [],
          events: [],
          liveTrace: [{ seq: 1, at: '2026-11-07T15:43:00Z', kind: 'assistant', title: 'Assistant', detail: '已隐藏后台控制台窗口' }],
        }
      : {
          sessions: [
            { id: 'orchestrator-main', title: 'Main', status: 'idle', model: { provider: 'deepseek-official', model: 'deepseek-flash' } },
            { id: 'worker-809ac0ef46b95c33ce07874b59835bc8', title: '面板重设计与防弹窗', status: 'idle', model: { provider: 'niumacode', model: 'gpt-6.1-sol' } },
          ],
          roleModels: {
            eval: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' },
            executor: { provider: 'niumacode', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
          },
          modelProfiles: {
            config: {
              activeProfileId: 'profile-1',
              profiles: [
                {
                  id: 'profile-1',
                  name: '主力混合',
                  eval: { defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }, timeSlots: [] },
                  executor: { defaultModel: { provider: 'niumacode', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }, timeSlots: [] },
                },
              ],
            },
            activeProfile: {
              id: 'profile-1',
              name: '主力混合',
              eval: { defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }, timeSlots: [] },
              executor: { defaultModel: { provider: 'niumacode', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }, timeSlots: [] },
            },
            evalModel: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' },
            executorModel: { provider: 'niumacode', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
          },
          load: { running: 0, maxWorkers: 3 },
          assistantMessages: [
            { id: 'am-user-1', sender: 'operator', text: '今天有什么安排？', at: '2026-11-08T08:00:00Z' },
            { id: 'am-bot-1', sender: 'Claw', bot: true, text: '上午 10:00 有评审会议。', at: '2026-11-08T08:00:03Z' },
          ],
          pipeline: [
            {
              triggerId: 'panel:m1',
              source: 'panel',
              threadKey: 'panel:main',
              actor: 'operator',
              text: '不要一直弹 shell 窗',
              at: '2026-11-07T15:42:06Z',
              intake: { kind: 'followup', label: { zh: '并入运行工单', en: 'Follow-up to Ticket' }, detail: { zh: '执行器已确认接手', en: 'Acknowledged' } },
              ticket: { id: '809ac0ef46b95c33ce07874b59835bc8', title: '面板重设计与防弹窗', state: 'completed', branch: 'agent/panel-layout-redesign', sessionId: 'worker-809ac0ef46b95c33ce07874b59835bc8', acked: true },
              delivery: { state: 'merged', summary: '已完成并合入 main' },
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })))
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals() })

it('drops the old conversation URL when switching workspaces so reload stays on the chosen tab', async () => {
  const baseFetch = globalThis.fetch
  vi.stubGlobal('fetch', (path: string, req: RequestInit) => {
    if (path.includes('/federation/index')) return Response.json({url:'', sessions:[], bindings:[]})
    if (path.includes('/federation/view?')) return Response.json({id:'test', title:'Chat', live:'', messages:[], pending:[], running:false, cursor:0})
    return baseFetch(path, req)
  })
  const initial = window.location.href
  try {
    window.history.replaceState(null, '', '?keep=yes#federation?session=test')
    await act(async () => root.render(<StandaloneRoot />))
    expect(container.querySelector('.dt-standalone-root')?.getAttribute('data-view-mode')).toBe('federation')
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
    expect(window.location.hash).toBe('')
    expect(window.location.search).toBe('?keep=yes')
    await act(async () => root.render(<StandaloneRoot key="reload" />))
    expect(container.querySelector('.dt-standalone-root')?.getAttribute('data-view-mode')).toBe('assistant')
  } finally { window.history.replaceState(null, '', initial) }
})

it('surfaces new approvals in the toolbar and fullscreen chat, previews the exact note and clears the badge after approval', async () => {
  const url = 'siyuan://blocks/20260101000000-abcdefg'
  const baseFetch = globalThis.fetch
  let pending = false
  let record = { id: 'proposal', title: '思源归档 · Plan', kind: 'action', tool: 'siyuan_archive', owner: 'assistant', state: 'review', revision: 1, result: '',
    text: JSON.stringify({ action: 'append', instance: 'siyuan-rh', notebookName: 'My notes', path: '/Plan', markdown: 'Line 1\nLine 2' }) }
  const transport = vi.fn(async (path: string, req: RequestInit) => {
    if (!path.includes('/standalone/workspace')) return baseFetch(path, req)
    if (path.includes('view=')) return Response.json({ items: pending ? [record] : [] })
    if (path.endsWith('/decide')) {
      expect(JSON.parse(req.body as string)).toEqual({ id: 'proposal', revision: 1, approve: true })
      record = { ...record, state: 'done', revision: 3, result: JSON.stringify({ url }) }
    }
    return Response.json(record)
  })
  vi.stubGlobal('fetch', transport)
  await act(async () => root.render(<StandaloneRoot />))
  const button = (text: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.includes(text))!
  const trigger = () => container.querySelector<HTMLButtonElement>('.dt-approval-trigger')!
  expect(trigger().textContent).toBe('草稿与确认')
  pending = true
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(trigger().textContent).toContain('1 待确认')
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="layout-studio"]')!.click())
  expect(trigger().textContent).toContain('1 待确认')
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="assistant-chat-fullscreen-btn"]')!.click())
  const chatTrigger = container.querySelector<HTMLButtonElement>('[data-fullscreen="true"] .dt-approval-trigger')!
  expect(chatTrigger.textContent).toContain('1 待确认')
  await act(async () => chatTrigger.click())
  expect(transport.mock.calls.some(([path]) => path.endsWith('/decide'))).toBe(false)
  expect(document.body.textContent).toContain('追加到笔记')
  expect(document.body.textContent).toContain('个人私有库 · My notes · /Plan')
  expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe('Line 1\nLine 2')
  expect(document.querySelector('a[href^="siyuan:"]')).toBeNull()
  await act(async () => button('确认执行此版本').click())
  expect(document.querySelector('a[href^="siyuan:"]')?.getAttribute('href')).toBe(url)
  expect(button('确认执行此版本')).toBeUndefined()
  expect(trigger().textContent).toBe('草稿与确认')
  expect(container.querySelector('[data-fullscreen="true"] .dt-approval-trigger')).toBeNull()
})

it('keeps the cancelled action on its original message across reloads and removes it from the pending count', async () => {
  const baseFetch = globalThis.fetch
  const common = { title: 'todo_write', tool: 'todo_write', kind: 'action', state: 'review', owner: 'claw-assistant-main', revision: 1, evidence: [] }
  const current = { ...common, id: 'current', subject: '新待办', text: '{"summary":"新待办"}', origin: { conversation: 'assistant:main', messageId: 'request' } }
  const legacy = { ...common, id: 'legacy', subject: '归还图书', text: '{"summary":"归还图书"}' }
  const panel = { ...common, id: 'worker', owner: 'worker-1', subject: '工程事项', origin: { conversation: 'panel:main', messageId: 'm1' } }
  const otherTopic = { ...panel, id: 'other', subject: '另一话题', origin: { conversation: 'panel:other', messageId: 'm1' } }
  let items = [current, legacy, panel, otherTopic]
  const dismissed: typeof items = []
  const receipt = JSON.stringify({ state: 'review', id: legacy.id, revision: 1 })
  const history = [
    { id: 'reply', bot: true, sender: 'Claw', text: '请确认', at: '2026-11-27T12:14:26Z',
      replyMeta: { toolCalls: [{ name: 'todo_write', output: receipt }, { name: 'todo_write', output: receipt }] } },
    { id: 'unrelated', bot: true, sender: 'Claw', text: '查阅草稿', at: '2026-11-28T12:14:26Z',
      replyMeta: { toolCalls: [{ name: 'workspace_read', output: receipt }] } },
    { id: 'request', sender: 'operator', text: '新请求', at: '2026-12-01T13:42:06Z' },
  ]
  const transport = vi.fn(async (path: string, req: RequestInit) => {
    if (path.includes('/workspace?view=')) return Response.json({ items, dismissed })
    if (path.endsWith('/workspace?id=legacy')) return Response.json(dismissed[0] ?? legacy)
    if (path.endsWith('/workspace/decide')) {
      expect(JSON.parse(String(req.body))).toEqual({ id: legacy.id, revision: 1, approve: false })
      items = items.filter(item => item.id !== legacy.id)
      dismissed.push({ ...legacy, state: 'dismissed', revision: 2 })
      return Response.json(dismissed[0])
    }
    if (path.endsWith('/assistant/messages')) return Response.json({ messages: history })
    const res = await baseFetch(path, req)
    if (path.endsWith('/sessions')) return Response.json({ ...await res.json(), assistantMessages: history })
    return res
  })
  vi.stubGlobal('fetch', transport)
  await act(async () => root.render(<StandaloneRoot />))
  const panelCards = container.querySelectorAll('#local-chat .dt-message-approval')
  expect([...panelCards].map(card => card.textContent)).toEqual([expect.stringContaining('工程事项')])
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
  const cards = (id: string) => container.querySelectorAll<HTMLButtonElement>(`[data-testid="assistant-msg-${id}"] .dt-message-approval`)
  expect(cards('request')[0]?.textContent).toContain('新待办')
  expect(cards('unrelated')).toHaveLength(0)
  expect(cards('reply')).toHaveLength(1)
  expect(cards('reply')[0]?.textContent).toContain('归还图书')
  await act(async () => cards('reply')[0]!.click())
  expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe(legacy.text)
  expect(transport.mock.calls.some(([path]) => path.endsWith('/decide'))).toBe(false)
  await act(async () => [...document.querySelectorAll('button')].find(el => el.textContent === '取消操作')!.click())
  expect(cards('reply')[0]?.textContent).toContain('已取消')
  expect(container.querySelector('.dt-approval-trigger')?.textContent).toContain('3 待确认')
  await act(async () => root.render(<StandaloneRoot key="reload" />))
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
  expect(cards('reply')).toHaveLength(1)
  expect(cards('reply')[0]?.textContent).toContain('已取消归还图书')
  await act(async () => cards('reply')[0]!.click())
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('已取消')
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('确认执行此版本')
  expect(cards('request')).toHaveLength(1)
})

it('distinguishes unloaded personal records from an empty history and keeps loaded data on a later failure', async () => {
  const healthyFetch = globalThis.fetch
  let rejectRequest!: (reason: Error) => void
  let pending = true
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    pending && String(input).endsWith('/standalone/sessions')
      ? new Promise<Response>((_, reject) => { rejectRequest = reject })
      : healthyFetch(input, init))
  await act(async () => root.render(<StandaloneRoot />))
  const tab = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="view-tab-${id}"]`)!
  expect(container.textContent).toContain('正在读取本机记录')
  expect(tab('assistant').textContent).not.toContain('(0)')
  expect(tab('knowledge').textContent).not.toContain('(0)')
  expect(container.querySelector('[data-testid="assistant-message-stream"]')).toBeNull()
  await act(async () => rejectRequest(new Error('Offline')))
  expect(container.textContent).toContain('正在自动重试')
  pending = false
  const retry = [...container.querySelectorAll('button')].find(b => b.textContent === '立即重试')!
  await act(async () => retry.click())
  expect(tab('assistant').textContent).toContain('(2)')
  expect(container.querySelectorAll('[data-testid^="assistant-msg-"]')).toHaveLength(2)
  pending = true
  await act(async () => tab('knowledge').click())
  await act(async () => tab('assistant').click())
  await act(async () => rejectRequest(new Error('Offline again')))
  expect(container.textContent).toContain('正在自动重试')
  expect(container.querySelectorAll('[data-testid^="assistant-msg-"]')).toHaveLength(2)
})

it('renders conversation and input first, management next, and live execution last with direct navigation', async () => {
  await act(async () => root.render(<StandaloneRoot />))
  const chat = container.querySelector('#local-chat')!
  const management = container.querySelector('#management')!
  expect(container.querySelector('svg.dt-brand-logo')).not.toBeNull()
  expect(chat.querySelector('textarea')).not.toBeNull()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(chat.compareDocumentPosition(management) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(chat.querySelector('details')?.open).toBe(false)
  // The Live Execution Inspector is NOT rendered on other views anymore: it lives on its own tab only
  expect(container.querySelector('#live-execution')).toBeNull()
  const inspectorTab = container.querySelector<HTMLButtonElement>('[data-testid="view-tab-live-inspector"]')!
  expect(inspectorTab).not.toBeNull()
  await act(async () => { inspectorTab.click() })
  const live = container.querySelector('#live-execution')!
  expect(live).not.toBeNull()
  expect(management.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  const links = [...container.querySelectorAll<HTMLAnchorElement>('.dt-workspace-nav a')]
  expect(links.map(link => link.getAttribute('href'))).toEqual(['#local-chat', '#management', '#live-execution'])
  expect(links.every(link => container.querySelector(link.getAttribute('href')!))).toBe(true)
})

it('shows inline message receipt cards, coordinates right-hand session inspection, and switches to the 4-stage pipeline audit', async () => {
  await act(async () => root.render(<StandaloneRoot />))
  expect(container.textContent).toContain('并入工单 #809ac0')
  expect(container.textContent).toContain('执行器已确认接手')
  expect(container.textContent).toContain('Eval:')
  expect(container.textContent).toContain('deepseek-flash (low)')
  expect(container.textContent).toContain('gpt-6.1-sol (xhigh)')

  const inspectBtn = [...container.querySelectorAll<HTMLButtonElement>('.dt-receipt-inspect-btn')][0]!
  await act(async () => { inspectBtn.click() })
  expect(container.querySelector<HTMLSelectElement>('#live-execution select')?.value).toBe('worker-809ac0ef46b95c33ce07874b59835bc8')

  const pipelineTab = [...container.querySelectorAll<HTMLButtonElement>('.dt-mode-tab')].find(btn => btn.textContent?.includes('管线追踪'))!
  await act(async () => { pipelineTab.click() })
  expect(container.textContent).toContain('1. 来源与触发 (Trigger)')
  expect(container.textContent).toContain('2. 路由与评估 (Intake / Eval)')
  expect(container.textContent).toContain('3. 归属工单 (Ticket)')
  expect(container.textContent).toContain('4. 交付结果 (Outbox / Git)')
})

it('previews either layout without replacing drafts, the active tab or the user’s saved choice', async () => {
  const original = location.href
  try {
    localStorage.setItem('rharness.web.layout', 'studio')
    history.replaceState(null, '', '?layout=focus&source=review#management')
    await act(async () => root.render(<StandaloneRoot />))
    const shell = container.querySelector<HTMLElement>('.dt-standalone-root')!
    const input = container.querySelector<HTMLTextAreaElement>('.dt-assistant-composer textarea')!
    expect(shell.dataset.layout).toBe('focus')
    expect(localStorage.getItem('rharness.web.layout')).toBe('studio')
    const click = (id: string) => act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click())
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'unsent')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('layout-studio')
    expect(shell.dataset.layout).toBe('studio')
    expect(location.search + location.hash).toBe('?layout=studio&source=review#management')
    expect(container.querySelector('.dt-assistant-composer textarea')).toBe(input)
    expect(input.value).toBe('unsent')
    await click('view-tab-workbench')
    const engineer = container.querySelector('.dt-chat-stage textarea')
    await click('layout-focus')
    expect(shell.dataset.viewMode).toBe('workbench')
    expect(container.querySelector('.dt-chat-stage textarea')).toBe(engineer)
    expect(localStorage.getItem('rharness.web.layout')).toBe('focus')
  } finally { history.replaceState(null, '', original) }
})

it('defaults to Apricot in Studio without overriding explicit color or layout preferences', async () => {
  const palette = () => container.querySelector<HTMLElement>('.dt-palette')!.dataset.palette
  await act(async () => root.render(<StandaloneRoot />))
  expect(container.querySelector('.dt-standalone-root')?.getAttribute('data-layout')).toBe('studio')
  expect(palette()).toBe('apricot')
  expect(localStorage.getItem('rharness.web.palette')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="layout-focus"]')!.click())
  expect(palette()).toBe('blue')
  localStorage.setItem('rharness.web.layout', 'studio')
  localStorage.setItem('rharness.web.palette', 'jade')
  await act(async () => root.render(<StandaloneRoot key="returning" />))
  expect(palette()).toBe('jade')
})

it('previews palettes without saving or replacing the conversation', async () => {
  const original = location.href
  const control = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="palette-${id}"]`)!
  const current = () => container.querySelector<HTMLElement>('.dt-palette')!.dataset.palette
  try {
    history.replaceState(null, '', '?palette=apricot&source=review#management')
    localStorage.setItem('rharness.web.palette', 'iris')
    await act(async () => root.render(<StandaloneRoot />))
    expect(container.querySelector('.dt-standalone-root')?.getAttribute('data-layout')).toBe('studio')
    const editor = container.querySelector('.dt-assistant-composer textarea')!
    expect(current()).toBe('apricot')
    await act(async () => control('trigger').click())
    expect(container.querySelectorAll('.dt-palette-choice')).toHaveLength(6)
    expect(control('apricot').getAttribute('aria-pressed')).toBe('true')
    await act(async () => control('graphite').focus())
    expect(current()).toBe('graphite')
    await act(async () => { control('graphite').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(current()).toBe('apricot')
    expect(document.activeElement).toBe(control('trigger'))
    expect(localStorage.getItem('rharness.web.palette')).toBe('iris')
    await act(async () => control('trigger').click())
    await act(async () => control('rose').click())
    expect(current()).toBe('rose')
    expect(localStorage.getItem('rharness.web.palette')).toBe('rose')
    expect(location.search + location.hash).toBe('?palette=rose&source=review#management')
    expect(container.querySelector('.dt-assistant-composer textarea')).toBe(editor)
    history.replaceState(null, '', '?palette=constructor')
    await act(async () => root.render(<StandaloneRoot key="reload" />))
    expect(current()).toBe('rose')
  } finally { history.replaceState(null, '', original) }
})

it('keeps secondary views and tools reachable from the phone navigation in both layouts', async () => {
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('matchMedia', () => media)
  await act(async () => root.render(<StandaloneRoot />))
  const palette = container.querySelector<HTMLButtonElement>('.dt-palette-trigger')!
  await act(async () => palette.click())
  expect(container.querySelectorAll('.dt-palette-choice')).toHaveLength(6)
  await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(palette.getAttribute('aria-expanded')).toBe('false')
  for (const layout of ['focus', 'studio']) {
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="layout-${layout}"]`)!.click())
    expect(Array.from(container.querySelectorAll('.dt-workspace-tabs [role=tab]'), el => el.getAttribute('data-testid'))).toEqual([
      'view-tab-assistant', 'view-tab-discovery', 'view-tab-federation', 'view-tab-workbench',
    ])
    await act(async () => container.querySelector<HTMLButtonElement>('.dt-nav-more')!.click())
    expect(document.querySelector('.dt-nav-tools [data-testid="open-markdown-reader-btn"]')).toBeTruthy()
    await act(async () => document.querySelector<HTMLButtonElement>('.dt-nav-tools [data-testid="view-tab-live-inspector"]')!.click())
    expect(container.querySelector('.dt-standalone-root')?.getAttribute('data-view-mode')).toBe('live-inspector')
    expect(document.querySelector('.dt-nav-tools')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
  }
  await act(async () => { media.matches = false; media.dispatchEvent(new Event('change')) })
  expect(container.querySelector('.dt-workspace-tabs [data-testid="view-tab-live-inspector"]')).toBeTruthy()
})

it('opens discovery inline from either entry point and reuses the same page when switching workspaces', async () => {
  const baseFetch = globalThis.fetch
  vi.stubGlobal('fetch', (path: string, req: RequestInit) => {
    if (path.includes('/discovery/config')) return Response.json({ sources: { tasks: [], social: {} }, models: [] })
    if (path.includes('/discovery')) return Response.json({ candidates: [], reports: [] })
    return baseFetch(path, req)
  })
  await act(async () => root.render(<StandaloneRoot />))
  expect(container.querySelector('rh-discovery')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('.dt-discovery-link')!.click())
  const host = container.querySelector<HTMLElement>('rh-discovery')!
  expect(host.hidden).toBe(false)
  expect(host.querySelectorAll('.disc-tabs button')).toHaveLength(4)
  expect(host.querySelector('.discovery-page')?.closest('dialog')).toBeNull()
  expect(container.querySelector('.dt-assistant-page')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!.click())
  expect(host.hidden).toBe(true)
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="view-tab-discovery"]')!.click())
  expect(container.querySelector('rh-discovery')).toBe(host)
  expect(host.hidden).toBe(false)
})

it('keeps the inline input and draft while switching the workspace language', async () => {
  localStorage.clear()
  await act(async () => root.render(<StandaloneRoot />))
  const textarea = container.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'keep across language changes')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'English')!.click() })
  expect(container.querySelector('textarea')?.value).toBe('keep across language changes')
  expect(container.querySelector('#local-chat-title')?.textContent).toBe('Local chat')
  // The inspector lives on its own tab now: open its tab, then check the localized label.
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="view-tab-live-inspector"]')!.click() })
  expect(container.querySelector('#live-execution')?.getAttribute('aria-label')).toBe('Live execution')
})

it('shows simple text in the profile group view, opens the standalone visual picker on 设置 or + 添加时间段, and saves on 保存并关闭', async () => {
  await act(async () => root.render(<StandaloneRoot />))
  const profilesBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '配置组')!
  await act(async () => { profilesBtn.click() })
  const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')]
  expect(dialogs().length).toBe(1)
  const profileDialog = dialogs()[0]!
  // Resting view shows only simple text summaries, with no giant inline picker or raw text inputs
  expect(profileDialog.textContent).toContain('deepseek-official / deepseek-flash · low')
  expect(profileDialog.textContent).toContain('niumacode / gpt-6.1-sol · xhigh')
  expect(profileDialog.querySelectorAll('.dt-model-picker').length).toBe(0)

  // Clicking "+ 添加时间段" opens the standalone visual configuration dialog
  const addSlotBtn = [...profileDialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('+ 添加时间段'))!
  await act(async () => { addSlotBtn.click() })
  expect(dialogs().length).toBe(2)
  const configDialog = dialogs()[1]!
  expect(configDialog.querySelectorAll('.dt-model-picker').length).toBe(1)
  expect(configDialog.querySelectorAll('.dt-model input').length).toBe(0)
  expect(configDialog.querySelectorAll('select.dt-select').length).toBe(2)

  // Clicking "保存并关闭" inside the visual configuration dialog commits the slot and returns to the simple text view
  const saveAndCloseBtn = [...configDialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '保存并关闭')!
  await act(async () => { saveAndCloseBtn.click() })
  expect(dialogs().length).toBe(1)
  expect(profileDialog.textContent).toContain('上午高峰段')
  expect(profileDialog.textContent).toContain('09:30 → 12:00')
})

it('formats non-today timestamps with Chinese year-month-day and opens/closes fullscreen message view via UI or ESC', async () => {
  const refNow = new Date(2026, 10, 8, 19, 15, 0)
  const sameDay = new Date(2026, 10, 8, 9, 5, 6).toISOString()
  const prevDay = new Date(2026, 10, 7, 19, 5, 45).toISOString()
  expect(formatSmartTimestamp(sameDay, 'zh', refNow)).toBe('09:05:06')
  expect(formatSmartTimestamp(prevDay, 'zh', refNow)).toBe('2026年11月7日 19:05:45')

  await act(async () => root.render(<StandaloneRoot />))
  const fullBtn = container.querySelector<HTMLButtonElement>('[data-testid="panel-fullscreen-m1"]')!
  expect(fullBtn).not.toBeNull()
  await act(async () => { fullBtn.click() })
  const modal = document.querySelector<HTMLElement>('.dt-modal.dt-fullscreen-modal')!
  expect(modal).not.toBeNull()
  expect(modal.textContent).toContain('不要一直弹 shell 窗')

  // Pressing Escape closes the expanded modal
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(document.querySelector('.dt-modal.dt-fullscreen-modal')).toBeNull()

  // Clicking the modal backdrop (.dt-modal-mask) on the sides also closes the expanded modal
  await act(async () => { fullBtn.click() })
  expect(document.querySelector('.dt-modal.dt-fullscreen-modal')).not.toBeNull()
  const mask = document.querySelector<HTMLElement>('.dt-modal-mask')!
  await act(async () => { mask.click() })
  expect(document.querySelector('.dt-modal.dt-fullscreen-modal')).toBeNull()

  // Clicking a .md path in a chat message opens the floating Markdown Reader Modal with TOC outline and GFM table
  const mdLinkBtn = [...container.querySelectorAll<HTMLButtonElement>('button.dt-textlink')].find(b =>
    b.textContent?.includes('openclaw-to-rharness-plan.md'),
  )!
  expect(mdLinkBtn).not.toBeUndefined()
  await act(async () => { mdLinkBtn.click() })
  const mdModal = document.querySelector<HTMLElement>('.dt-modal.dt-fullscreen-modal')!
  expect(mdModal).not.toBeNull()
  expect(mdModal.textContent).toContain('OpenClaw 迁移方案')
  expect(mdModal.textContent).toContain('1. 业务盘点')
  expect(mdModal.querySelector('table.dt-table')).not.toBeNull()
  expect(mdModal.textContent).toContain('首批只读接入')
})

it('shows measured reachability in the toolbar and opens per-direction test results', async () => {
  const originalFetch = fetch
  const at = new Date().toISOString()
  const health = { self: 'a', at, nodes: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
    row: { source: 'a', links: [{ target: 'b', at, state: 'unreachable', samples: [], lost: 0, attempts: [{ url: 'http://beta', error: 'timeout', ms: 1500 }] }] } }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/network/health')) return Response.json(health)
    if (url.endsWith('/network/test')) return Response.json({ ...health, rows: [health.row], missing: [{ source: 'b', reason: 'unreachable' }] })
    if (url.endsWith('/cluster-update/status') || url.endsWith('/datacenter-backup/status')) return Response.json(null)
    return originalFetch(url)
  })
  await act(async () => root.render(<StandaloneRoot />))
  const button = container.querySelector<HTMLButtonElement>('[data-testid="open-nodes-modal-btn"]')!
  expect(button.textContent).toContain('1/2 在线')
  await act(async () => button.click())
  const panel = document.querySelector<HTMLElement>('section[aria-label="节点连接检测"]')!
  expect(panel.textContent).toContain('Beta · 不可达')
  await act(async () => panel.querySelector('button')!.click())
  expect(panel.querySelector('table')?.textContent).toContain('未测')
  await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="Alpha → Beta"]')!.click())
  expect(panel.textContent).toContain('http://beta · timeout')
})

it('opens a scheduled notice beside the assistant without adding it to either conversation', async () => {
  const originalFetch = fetch
  const text = '📋 今日待办汇总（08:30）\n\n核对行程'
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/personal-notices')) return Response.json({ items: [{ id: 'notice1', kind: 'todo', text, at: '2026-11-20T00:30:00Z' }] })
    const response = await originalFetch(url)
    if (!url.endsWith('/sessions')) return response
    return Response.json({ ...await response.json(), plugins: [{ id: 'dsh-personal-skills', enabled: true }] })
  })
  await act(async () => root.render(<StandaloneRoot />))
  const rail = container.querySelector<HTMLElement>('aside[aria-label="助理提示"]')!
  expect(rail.querySelector('h2')?.textContent).toBe('助理提示')
  expect(rail.querySelector('.dt-notice-toggle')?.textContent).toBe('助理提示')
  const collapse = rail.querySelector<HTMLButtonElement>('h2 button')!
  await act(async () => collapse.click())
  expect(collapse.getAttribute('aria-expanded')).toBe('false')
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="layout-studio"]')!.click())
  expect(rail.getAttribute('data-collapsed')).toBe('true')
  await act(async () => collapse.click())
  expect(collapse.getAttribute('aria-expanded')).toBe('true')
  expect(rail.textContent).toContain('今日待办')
  expect(container.querySelector('.dt-assistant-stream')?.textContent).not.toContain('核对行程')
  expect(container.querySelector('#local-chat')?.textContent).not.toContain('核对行程')
  await act(async () => rail.querySelector('button.dt-notice-row')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(text)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('shows arbitrary events without personal skills and only collects storage when the operator clicks refresh', async () => {
  const originalFetch=fetch, requested:string[]=[]
  const node={id:'win',name:'Windows',history:[]}
  vi.stubGlobal('fetch',async (url:string)=>{
    requested.push(url)
    if(url.endsWith('/personal-notices')) return Response.json({items:[{kind:'event',id:'job',title:'备份完成',source:'backup',text:'4 files',severity:'info',at:new Date().toISOString()}]})
    if(url.endsWith('/storage/health')) return Response.json({nodes:[node]})
    if(url.includes('/storage/health?')) return Response.json(node)
    if(url.includes('/storage/refresh?')) return Response.json({...node,snapshot:{at:new Date().toISOString(),volumes:[],pools:[{name:'Data',layout:'Mirror',status:'Healthy'}],disks:[],notes:[]}})
    if(url.endsWith('/cluster-update/status') || url.endsWith('/datacenter-backup/status')) return Response.json(null)
    return originalFetch(url)
  })
  await act(async()=>root.render(<StandaloneRoot/>))
  expect(container.querySelector('.dt-personal-notices')?.textContent).toContain('备份完成')
  await act(async()=>container.querySelector<HTMLButtonElement>('[data-testid="open-nodes-modal-btn"]')!.click())
  await act(async()=>document.querySelector<HTMLButtonElement>('.dt-storage-toggle')!.click())
  expect(requested.filter(u=>u.includes('/storage/refresh'))).toHaveLength(0)
  await act(async()=>Array.from(document.querySelectorAll<HTMLButtonElement>('.dt-storage button')).find(b=>b.textContent==='刷新存储数据')!.click())
  expect(requested.filter(u=>u.includes('/storage/refresh'))).toHaveLength(1)
  expect(document.querySelector('.dt-storage')?.textContent).toContain('Healthy')
})

it('expands Personal Assistant into full-screen chat-app mode with self/bot bubbles and exits on button or ESC', async () => {
  await act(async () => root.render(<StandaloneRoot />))
  const assistantTab = container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!
  await act(async () => { assistantTab.click() })

  const shell = container.querySelector<HTMLElement>('.dt-assistant-shell')!
  expect(shell).not.toBeNull()
  expect(shell.getAttribute('data-fullscreen')).toBeNull()

  const userBubble = container.querySelector<HTMLElement>('[data-testid="assistant-msg-am-user-1"]')!
  const botBubble = container.querySelector<HTMLElement>('[data-testid="assistant-msg-am-bot-1"]')!
  expect(userBubble.getAttribute('data-sender')).toBe('self')
  expect(botBubble.getAttribute('data-sender')).toBe('bot')

  const fsBtn = container.querySelector<HTMLButtonElement>('[data-testid="assistant-chat-fullscreen-btn"]')!
  expect(fsBtn.textContent).toContain('全屏对话')
  await act(async () => { fsBtn.click() })
  expect(shell.getAttribute('data-fullscreen')).toBe('true')
  expect(document.body.style.overflow).toBe('hidden')
  expect(fsBtn.textContent).toContain('退出全屏')

  // Pressing Escape exits full-screen chat mode and restores page scrolling
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(shell.getAttribute('data-fullscreen')).toBeNull()
  expect(document.body.style.overflow).toBe('')
})

it('renders inline ephemeral live status & streaming text bubbles in both Personal Assistant and Engineering Chat, then replaces them once settled', async () => {
  let activePhase = true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url.includes('panel/messages')
      ? {
          messages: [{ id: 'pm-1', sender: 'operator', text: '请帮我检查构建配置', at: '2026-11-08T09:00:00Z' }],
          next: 1,
          receipts: {},
          topics: [{ conversation: 'main', title: '构建检查', messageCount: 1, ticketCount: 1, status: 'running', updatedAt: '2026-11-08T09:00:00Z' }],
          liveRuns: activePhase
            ? [{
                sessionId: 'worker-demo123456',
                role: 'worker',
                title: '构建检查',
                ticketId: 'demo123456',
                ticketTitle: '检查构建配置',
                startedAt: '2026-11-08T09:00:01Z',
                stepCount: 2,
                phaseLabel: { zh: '📂 正在读取文件 (tsconfig.json)…', en: '📂 Reading file (tsconfig.json)…' },
                streamingText: '已定位配置项，正在核对编译参数…',
              }]
            : [],
        }
      : url.includes('assistant/messages')
        ? {
            messages: activePhase
              ? [{ id: 'am-1', sender: 'operator', text: '帮我查一下最近的笔记', at: '2026-11-08T09:00:00Z' }]
              : [
                  { id: 'am-1', sender: 'operator', text: '帮我查一下最近的笔记', at: '2026-11-08T09:00:00Z' },
                  { id: 'am-2', sender: 'claw-assistant', bot: true, text: '已为您查到笔记全文如下。', at: '2026-11-08T09:00:05Z' },
                ],
            liveRun: activePhase
              ? {
                  sessionId: 'claw-assistant-main',
                  role: 'assistant',
                  title: 'Claw 个人助理',
                  startedAt: '2026-11-08T09:00:01Z',
                  stepCount: 2,
                  phaseLabel: { zh: '🔍 正在检索思源笔记 (最近笔记)…', en: '🔍 Searching SiYuan notes…' },
                  streamingText: '正在为您整理检索结果…',
                }
              : null,
          }
        : {
            sessions: [{ id: 'claw-assistant-main', title: 'Claw', status: activePhase ? 'running' : 'idle', model: { provider: 'stepfun', model: 'step-3.7-flash' } }],
            assistantMessages: activePhase
              ? [{ id: 'am-1', sender: 'operator', text: '帮我查一下最近的笔记', at: '2026-11-08T09:00:00Z' }]
              : [
                  { id: 'am-1', sender: 'operator', text: '帮我查一下最近的笔记', at: '2026-11-08T09:00:00Z' },
                  { id: 'am-2', sender: 'claw-assistant', bot: true, text: '已为您查到笔记全文如下。', at: '2026-11-08T09:00:05Z' },
                ],
            assistantLiveRun: activePhase
              ? {
                  sessionId: 'claw-assistant-main',
                  role: 'assistant',
                  title: 'Claw 个人助理',
                  startedAt: '2026-11-08T09:00:01Z',
                  stepCount: 2,
                  phaseLabel: { zh: '🔍 正在检索思源笔记 (最近笔记)…', en: '🔍 Searching SiYuan notes…' },
                  streamingText: '正在为您整理检索结果…',
                }
              : null,
          },
  ), { status: 200, headers: { 'content-type': 'application/json' } })))

  await act(async () => root.render(<StandaloneRoot />))

  // 1. Engineering Chat shows the inline Worker ephemeral live bubble with tool status & streaming text
  const workerBubble = container.querySelector<HTMLElement>('[data-testid="panel-live-bubble-worker-demo123456"]')!
  expect(workerBubble).not.toBeNull()
  expect(workerBubble.textContent).toContain('正在读取文件 (tsconfig.json)')
  expect(workerBubble.textContent).toContain('已定位配置项，正在核对编译参数')

  // 2. Switch to Personal Assistant -> shows the inline Assistant ephemeral live bubble
  const assistantTab = container.querySelector<HTMLButtonElement>('[data-testid="view-tab-assistant"]')!
  await act(async () => { assistantTab.click() })
  const asstLiveBubble = container.querySelector<HTMLElement>('[data-testid="assistant-live-bubble"]')!
  expect(asstLiveBubble).not.toBeNull()
  expect(asstLiveBubble.textContent).toContain('正在检索思源笔记')
  expect(asstLiveBubble.textContent).toContain('正在为您整理检索结果')

  // 3. Once the turn completes (`liveRun: null` + final bot reply arrives), the ephemeral bubble disappears and final reply renders
  activePhase = false
  await act(async () => { await new Promise(r => setTimeout(r, 750)) })
  expect(container.querySelector('[data-testid="assistant-live-bubble"]')).toBeNull()
  expect(container.textContent).toContain('已为您查到笔记全文如下。')
})

it('edits a long-term memory inline as delete-old + add-new with the old version kept in the regret vault', async () => {
  let putBody: Record<string, unknown> | undefined
  const baseFetch = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('siyuan/notebooks')) {
      return new Response(JSON.stringify({ instances: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/memories/mem-edit-1') && init?.method === 'PUT') {
      putBody = JSON.parse(String(init.body)) as Record<string, unknown>
      return new Response(JSON.stringify({
        memory: { id: 'mem-edit-2', title: '汇报偏好', content: String(putBody.content), category: 'preference', tags: ['style'], pinned: true, source: 'user', createdAt: '2026-11-17T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z' },
        replacedId: 'mem-edit-1',
        memories: [{ id: 'mem-edit-2', title: '汇报偏好', content: String(putBody.content), category: 'preference', tags: ['style'], pinned: true, source: 'user', createdAt: '2026-11-17T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z' }],
        memoryBackups: [{ id: 'mem-bak-1', reason: 'edit-replace', deletedAt: '2026-11-17T00:00:00Z', expiresAt: '2026-12-17T00:00:00Z', filePath: '/tmp/mem-bak-1.json', count: 1, entries: [{ id: 'mem-edit-1', title: '汇报偏好', content: '旧版内容', category: 'preference', tags: ['style'], pinned: true, source: 'user', createdAt: '2026-11-16T00:00:00Z', updatedAt: '2026-11-16T00:00:00Z' }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/sessions') || url.includes('/sessions?')) {
      const res = await baseFetch(url, init)
      const payload = (await res.clone().json()) as Record<string, unknown>
      payload.memories = [{ id: 'mem-edit-1', title: '汇报偏好', content: '旧版内容', category: 'preference', tags: ['style'], pinned: true, scope: 'personal', extraction: { messageId: 'sample-msg' }, source: 'user', createdAt: '2026-11-16T00:00:00Z', updatedAt: '2026-11-16T00:00:00Z' }]
      payload.assistantMessages = [{ id: 'sample-msg', sender: 'operator', text: '以后请用中文汇报', at: '2026-11-16T00:00:00Z' }]
      payload.memoryBackups = []
      payload.plugins = []
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return baseFetch(url, init)
  }))

  await act(async () => root.render(<StandaloneRoot />))
  // Memory Library + SiYuan KB share ONE top-level tab bar (「记忆与知识库」): one top tab, sub-tabs inside
  const memoryTab = container.querySelector<HTMLButtonElement>('[data-testid="view-tab-knowledge"]')!
  expect(memoryTab.textContent).toContain('记忆与知识库')
  await act(async () => { memoryTab.click() })
  expect(container.querySelector('[data-testid="view-subtabs-knowledge"]')).not.toBeNull()
  expect(container.querySelector('[data-testid="view-subtab-memory-library"]')).not.toBeNull()
  expect(container.querySelector('[data-testid="view-subtab-siyuan-kb"]')).not.toBeNull()
  // 🎭 人设·表情·城市 maintenance lives as the third sub-tab of the same knowledge tab bar.
  expect(container.querySelector('[data-testid="view-subtab-persona-ambient"]')).not.toBeNull()
  expect(container.textContent).toContain('旧版内容')
  expect(container.textContent).toContain('从你的消息自动提取')
  expect(container.textContent).toContain('以后请用中文汇报')
  // Plugin Center is its own separate top-level tab now (no longer mixed into the memory view)
  expect(container.querySelector('[data-testid="view-tab-plugin-center"]')).not.toBeNull()
  expect(container.textContent).not.toContain('一等公民插件中心')

  const editBtn = container.querySelector<HTMLButtonElement>('[data-testid="memory-edit-btn-mem-edit-1"]')!
  await act(async () => { editBtn.click() })
  const visibility = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('谁能读取'))!.querySelector('select')!
  await act(async () => { visibility.value = 'worker'; visibility.dispatchEvent(new Event('change', { bubbles: true })) })
  const contentBox = container.querySelector<HTMLTextAreaElement>('[data-testid="memory-edit-content-mem-edit-1"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(contentBox, '编辑后的新内容')
    contentBox.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const saveBtn = container.querySelector<HTMLButtonElement>('[data-testid="memory-edit-save-mem-edit-1"]')!
  await act(async () => { saveBtn.click() })
  await act(async () => { await new Promise(r => setTimeout(r, 30)) })

  expect(putBody?.content).toBe('编辑后的新内容')
  expect(putBody).toMatchObject({ scope: 'role', role: 'worker' })
  expect(container.textContent).toContain('编辑后的新内容')
  expect(container.textContent).toContain('旧版本')
  expect(container.textContent).toContain('编辑替换的前版本')
})
