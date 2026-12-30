// @vitest-environment jsdom
import { historyPage } from '../src/app/federation-history.ts'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NativeIndex, NativeView } from '../src/app/federation-types.ts'
import { applicationBack, useAppNavigation } from '../src/client/app-back.ts'
import { GlobalContextMenu } from '../src/client/context-menu.tsx'
import { FederationView } from '../src/client/federation.tsx'
import { buildSessionGroups } from '../src/client/federation-groups.tsx'
import { MarkdownText } from '../src/client/markdown-view.tsx'
import { VideoThumbnail, formatVideoTime, readVideoPrefs, VIDEO_PREFS_STORAGE_KEY } from '../src/client/video-player.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }

const server = '/orchestrator/standalone/federation/'
const first = { id: 'a & b', title: 'Implementation', cwd: '/work/a', running: false }
const second = { id: 'review', title: 'Reviewer', cwd: '/work/b', running: false }
const view = (id = first.id): NativeView => ({ ...(id === first.id ? first : second), id, live: '', pending: [], cursor: 1,
  messages: [{ seq: 1, role: 'user', text: `**Message** for ${id}`, at: 1000, turn: 1 }] })
let host: HTMLDivElement, root: Root, index: NativeIndex
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!
const click = (text: string) => act(async () => { button(text).click() })
const openGroup = () => act(async () => { host.querySelector<HTMLButtonElement>('.rf-folder-title')!.click() })
const selectSession = (name: string) => act(async () => {
  const row = [...host.querySelectorAll<HTMLButtonElement>('.rf-session')].find(el => el.textContent?.includes(name))!
  row.click()
})
const fill = (selector: string, value: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)!
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
})
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const mount = (lang: 'zh' | 'en' = 'zh') => act(async () => { root.render(<FederationView lang={lang} />) })
const reply = () => host.querySelector<HTMLTextAreaElement>('.rf-compose textarea')!
const transport = vi.fn<(url: string, request: RequestInit) => Promise<Response>>()
const bodies = (path: string) => transport.mock.calls.filter(([url]) => url === server + path).map(([, req]) => JSON.parse(String(req.body)))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  window.localStorage.clear()
  window.history.replaceState(null, '', '/')
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  index = { url: 'http://localhost:3080', sessions: [first, second], bindings: [] }
  transport.mockReset().mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url === server + 'models') return Response.json({ models: [{ provider: 'local', id: 'm', name: 'Model M', efforts: ['high'] }] })
    if (url === server + 'create') return Response.json({ id: 'new' })
    if (url.startsWith(server + 'view?')) return Response.json(view(new URL(url, location.href).searchParams.get('id')!))
    if (req.method === 'POST') return Response.json({ ok: true })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', transport)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove(); vi.useRealTimers(); vi.unstubAllGlobals()
})

it.each([true,false])('uses native Grok controls, preserving stop even when the desktop draft blocks sending (%s)', async blocked => {
  const chat: NativeView = {...view(), runtime:'cursor', running:true, grokDesktop:true,
    capabilities:{list:true, history:true, streaming:false, send:!blocked, queue:!blocked,
      cancel:true, steer:false, create:false, nativeOpen:false, concurrentControl:false}}
  index.sessions = [chat]
  transport.mockImplementation(async (url,req) => {
    if (url === server+'index') return Response.json(index)
    if (url.startsWith(server+'view?')) return Response.json(chat)
    if (req.method === 'POST') return Response.json({ok:true})
    return Response.json({models:[]})
  })
  await mount()
  await selectSession(first.title)
  expect(Boolean(host.querySelector('.rf-compose textarea'))).toBe(!blocked)
  expect(host.querySelector('.rf-compose-controls')).toBeNull()
  expect(host.querySelector('.rf-compose')?.textContent).not.toContain('即时引导')
  await click('停止')
  expect(bodies('cancel')).toEqual([{id:first.id}])
})

it('suspends background reads, resumes once after duplicate foreground events and never submits the draft', async () => {
  await mount()
  await selectSession(first.title)
  await fill('.rf-compose textarea', 'draft during app switch')
  const hidden = vi.spyOn(document, 'hidden', 'get')
  try {
    const signal = transport.mock.calls.find(([path]) => path.startsWith(server + 'view?'))![1].signal!
    hidden.mockReturnValue(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(signal.aborted).toBe(true)
    transport.mockClear()
    await tick(15000)
    expect(transport).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('cordis-resume'))
      window.dispatchEvent(new Event('online'))
    })
    transport.mockRejectedValueOnce(new Error('network waking up'))
    await tick(200)
    expect(host.querySelector('.rf-banner')).toBeNull()
    expect(transport.mock.calls.filter(([url]) => url.startsWith(server + 'view?'))).toHaveLength(1)
    await tick(950)
    expect(transport.mock.calls.every(([,req]) => req.method === 'GET')).toBe(true)
    expect(reply().value).toBe('draft during app switch')
    expect(host.querySelector('.rf-history article')?.textContent).toContain('Message')
  } finally { hidden.mockRestore() }
})

it('preserves native selection on touch and desktop context actions on mouse', async () => {
  await act(async () => root.render(<><GlobalContextMenu lang="zh" /><MarkdownText text="Choose **this**" /><textarea /></>))
  const menu = (pointerType:string) => Object.assign(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}),{pointerType})
  const text = host.querySelector('.dt-md strong')!
  const touch = menu('touch')
  await act(async () => { text.dispatchEvent(touch); host.querySelector('textarea')!.dispatchEvent(menu('touch')) })
  expect(touch.defaultPrevented).toBe(false)
  expect(document.querySelector('.dt-ctx-menu')).toBeNull()
  const mouse = menu('mouse')
  await act(async () => { text.dispatchEvent(mouse) })
  expect(mouse.defaultPrevented).toBe(true)
  expect(document.querySelector('.dt-ctx-menu')).toBeTruthy()
})

it('renders historical RHarness screenshot blocks as zoomable media from the source node', async () => {
  const path = 'D:\\repo name\\federation-uploads\\2026-12-27\\c25ed9a0-image.png'
  const block = '[参考资源附件]\n- ![image.png](<' + path + '>)（节点：Studio，路径：`' + path + '`）'
  const text = '看这里\n\n' + block + '\n- [备注](</docs/readme.md>)（路径：`/docs/readme.md`）\n\n其他正文'
  await act(async () => root.render(<MarkdownText text={text} sourceNode="hub" />))
  const img = host.querySelector<HTMLImageElement>('.dt-md-img')!
  const url = new URL(img.src)
  expect(url.searchParams.get('node')).toBe('Studio')
  expect(url.searchParams.get('path')).toBe(path.replaceAll('\\', '/'))
  expect(host.textContent).toBe('看这里备注其他正文')
  await act(async () => img.click())
  expect(document.querySelector<HTMLImageElement>('.dt-md-lightbox img')?.src).toBe(img.src)
  await act(async () => document.querySelector<HTMLElement>('.dt-md-lightbox')!.click())
  await act(async () => root.render(<MarkdownText text={block} images={[path]} />))
  expect(host.querySelectorAll('.dt-md-img')).toHaveLength(1)
  await act(async () => root.render(<MarkdownText text={'```\n' + block + '\n```'} />))
  expect(host.querySelector('pre')?.textContent).toContain('[参考资源附件]')
  expect(host.querySelector('.dt-md-img')).toBeNull()
})

it('renders nested GFM safely in chats including non-one ordinals, emphasis and tables', async () => {
  const text = ['### 标题 **加粗和 `代码`**', '', '3. *保留*', '   - [x] 已完成', '4. ~~结束~~', '',
    '项目 | 值','--- | ---:','x | y\\|z','', '[**参考**](https://example.org/test_(2))', '',
    '[拒绝](javascript:alert(1))','<script>bad()</script>'].join('\n')
  await act(async () => root.render(<MarkdownText text={text} />))
  expect(host.querySelector('h3 strong code')?.textContent).toBe('代码')
  expect(host.querySelector('ol')?.start).toBe(3)
  expect(host.querySelector('ol em')?.textContent).toBe('保留')
  expect(host.querySelector('ol ul input:disabled:checked')).toBeTruthy()
  expect(host.querySelector('ol li del')?.textContent).toBe('结束')
  expect(host.querySelector('tbody td:last-child')?.textContent).toBe('y|z')
  expect(host.querySelector('a strong')?.textContent).toBe('参考')
  expect(host.querySelector('a')?.href).toBe('https://example.org/test_(2)')
  expect(host.querySelector('script, a[href^="javascript"]')).toBeNull()
})

it('keeps the list after Back and reload, preserves drafts and respects an explicit chat link', async () => {
  await mount()
  await selectSession(first.title)
  await fill('.rf-compose textarea', 'unfinished')
  expect(window.location.hash).toBe('#federation?session=' + encodeURIComponent(first.id))
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="返回列表"]')!.click() })
  expect(window.location.hash).toBe('#federation')
  expect(host.querySelector('.rf-grid')?.getAttribute('data-pane')).toBe('sessions')
  expect(JSON.parse(localStorage.getItem('rharness:federation:nav-v2')!)).toMatchObject({id:'', pane:'sessions'})
  await act(async () => root.unmount())
  root = createRoot(host)
  transport.mockClear()
  await mount()
  expect(host.querySelector('.rf-grid')?.getAttribute('data-pane')).toBe('sessions')
  expect(transport.mock.calls.some(([url]) => url.startsWith(server + 'view?'))).toBe(false)
  await act(async () => {
    window.history.replaceState(null, '', '#federation?session=' + encodeURIComponent(first.id))
    window.dispatchEvent(new Event('hashchange'))
  })
  expect(reply().value).toBe('unfinished')
  await act(async () => {
    window.history.replaceState(null, '', '#federation')
    window.dispatchEvent(new Event('hashchange'))
  })
  expect(host.querySelector('.rf-grid')?.getAttribute('data-pane')).toBe('sessions')
  expect(reply()).toBeNull()
})

const chooseSessionOrder = async (label:string) => {
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-session-sort .rf-select-trigger')!.click() })
  const option = [...host.querySelectorAll<HTMLButtonElement>('.rf-session-sort [role=option]')].find(e => e.textContent?.includes(label))!
  await act(async () => { option.click() })
}

it('sorts the sidebar locally, including search results, and restores the order after reopening', async () => {
  index.sessions = [
    {...first,title:'Task 10',cwd:'D:\\work\\Alpha',model:'model'},
    {...second,title:'Task 2',cwd:'/Users/dev/beta'},
    {id:'misc',title:'Other',running:true},
  ]
  const names = () => [...host.querySelectorAll('.rf-list .rf-session > span')].filter(el => !el.classList.contains('rf-running')).map(el=>el.textContent)
  await mount()
  const reads = transport.mock.calls.length
  const sort = host.querySelector<HTMLButtonElement>('.rf-session-sort button')!
  const key = (key:string) => act(async () => { sort.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true})) })
  await act(async () => { sort.click() })
  await key('ArrowDown')
  await key('ArrowRight')
  expect(document.getElementById(sort.getAttribute('aria-activedescendant')!)?.textContent).toContain('名称 Z')
  await key('ArrowLeft')
  await key('Enter')
  expect(names()).toEqual(['Other','Task 2','Task 10'])
  await fill('.rf-session-search input','task')
  await chooseSessionOrder('项目 A')
  expect(names()).toEqual(['Task 10','Task 2'])
  expect(host.querySelector('.rf-list .rf-session small')?.textContent).toContain('Alpha')
  expect(transport.mock.calls.length).toBe(reads)
  await fill('.rf-session-search input','')
  await act(async () => { root.render(null) })
  await mount()
  expect(host.querySelector('.rf-session-sort button')?.getAttribute('data-value')).toBe('projectAsc')
  expect(names()).toEqual(['Task 10','Task 2','Other'])
  await chooseSessionOrder('运行中优先')
  expect(names()).toEqual(['Other','Task 2','Task 10'])
  await chooseSessionOrder('默认顺序')
  expect(names()).toEqual(['Task 10','Task 2','Other'])
})

it('honors a list URL over stale saved chat or space selections, restores filters and lets users clear all', async () => {
  window.history.replaceState(null, '', '#federation')
  localStorage.setItem('rharness:federation:nav-v2', JSON.stringify({
    section:'spaces', id:first.id, pane:'chat', sessionsOpen:false, runtimeFilter:'codex', query:'old',
  }))
  await mount()
  expect(host.querySelector('.rf-grid')?.getAttribute('data-sessions-open')).toBe('true')
  expect(host.querySelector('.rf-grid')?.getAttribute('data-pane')).toBe('sessions')
  expect(host.querySelectorAll('.rf-list .rf-session')).toHaveLength(0)
  await click('清除筛选')
  expect(host.querySelectorAll('.rf-list .rf-session')).toHaveLength(2)
})

it('does not present incomplete indexes as zero matches and exposes every @ reference', async () => {
  index.indexPending = true
  index.sessions = []
  await mount()
  expect(host.textContent).toContain('正在加载会话列表')
  expect(host.textContent).not.toContain('还没有主会话')
  index.indexPending = false
  index.sessions = [first, ...Array.from({length:35}, (_, i) => ({...second, id:'ref-'+i, title:'Reviewer '+i}))]
  await tick(1200)
  await selectSession(first.title)
  await fill('.rf-compose textarea', '@rev')
  expect(host.querySelectorAll('.rf-mention-item')).toHaveLength(35)
  await act(async () => { reply().dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp', bubbles:true})) })
  expect(host.querySelector('.rf-mention-item[data-active]')?.textContent).toContain('Reviewer 34')
})

it('filters projects and searches message content only on submission, with a snippet and an in-chat jump', async () => {
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => url === server + 'search'
    ? Response.json({ hits: [{ id: second.id, snippet: 'Message for review' }], skipped: 0 }) : prior(url, req))
  await mount()
  await click('项目')
  await fill('.rf-session-search input', 'work/b')
  expect(host.querySelector('.rf-list')?.textContent).not.toContain(first.title)
  expect(host.querySelector('.rf-list')?.textContent).toContain(second.title)
  await click('内容')
  await fill('.rf-session-search input', 'message')
  expect(bodies('search')).toEqual([])
  await click('搜索')
  expect(bodies('search')).toEqual([{ids: [first.id, second.id], query: 'message'}])
  expect(host.querySelector('.rf-hit-snippet')?.textContent).toBe('Message for review')
  await selectSession(second.title)
  expect(host.querySelector('article[data-match=active]')).toBeTruthy()
  await fill('.rf-session-search input', '')
  expect(host.querySelector('.rf-hit-snippet')).toBeNull()
  expect(host.querySelectorAll('.rf-list .rf-session')).toHaveLength(2)
})

it.each([false,true])('pins shared controls to the displayed turn and leaves queues unbound (native socket %s)', async (codexNativeSocket) => {
  const codexSharedTurnId = '22222222-2222-4222-8222-222222222222'
  const previous = transport.getMockImplementation()!
  let rejectSteer = true
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server+'view?')) return Response.json({...view(),runtime:'codex',running:true,codexSharedTurnId,codexNativeSocket,
      capabilities:{steer:true,cancel:true}})
    if (url === server+'send' && rejectSteer) return Response.json({error:'当前轮次已结束'}, {status:400})
    return previous(url,req)
  })
  await mount()
  await selectSession(first.title)
  expect(host.querySelector('.rf-owner-mode')?.textContent).toContain(codexNativeSocket ? '原生服务已连接' : '桌面已连接')
  await fill('.rf-compose textarea','revise now')
  await click('发送')
  expect(bodies('send')).toMatchObject([{id:first.id,mode:'steer',codexSharedTurnId,text:'revise now'}])
  expect(reply().value).toBe('revise now')
  await tick(6000)
  expect(bodies('send')).toHaveLength(1)
  await click('停止')
  expect(bodies('cancel')).toEqual([{id:first.id,codexSharedTurnId}])
  rejectSteer = false
  await click('排队')
  await click('发送')
  expect(bodies('send')[1].mode).toBe('queue')
  expect(bodies('send')[1]).not.toHaveProperty('codexSharedTurnId')
})

it('sends into a busy desktop queue, refreshes the receipt and only offers withdrawal on web entries', async () => {
  const item = {id:'web',preview:'next question',canWithdraw:true}
  let pending = false
  transport.mockImplementation(async (url, req) => {
    if (url === server+'index') return Response.json(index)
    if (url.startsWith(server+'view?')) return Response.json({...view(),runtime:'codex',running:true,codexExternal:true,
      capabilities:{steer:false,cancel:false}, codexQueue:[
        {id:'a',preview:'from desktop',canWithdraw:false}, ...(pending ? [item] : []),
      ]})
    if (url === server+'send') {
      pending = true
      return Response.json({ok:true,codexQueued:{id:item.id,clientUserMessageId:JSON.parse(String(req.body)).requestId}})
    }
    if (url === server+'codex-withdraw') pending = false
    return Response.json({ok:true})
  })
  await mount()
  await selectSession(first.title)
  expect(host.querySelector('.rf-owner-mode')?.textContent).toContain('本轮结束后')
  expect(button('即时引导')).toBeFalsy()
  expect(button('停止')).toBeFalsy()
  await fill('.rf-compose textarea',item.preview)
  await click('发送')
  expect(reply().value).toBe('')
  expect(bodies('send')).toMatchObject([{id:first.id,text:item.preview,mode:'queue'}])
  expect(host.querySelector('.rf-native-queue')?.textContent).toContain('next question')
  expect(host.querySelectorAll('.rf-native-queue button')).toHaveLength(1)
  await click('撤回')
  expect(bodies('codex-withdraw')).toEqual([{id:first.id,queuedSubmissionId:item.id}])
  expect(host.querySelector('.rf-native-queue')?.textContent).not.toContain('next question')
  expect(host.querySelector('.rf-native-queue')?.textContent).toContain('from desktop')
  await tick(6000)
  expect(bodies('send')).toHaveLength(1)
  expect(bodies('codex-fork')).toHaveLength(0)
})

it('retains the same request after an uncertain reply and binds native-settings confirmation to the draft', async () => {
  let attempts = 0
  transport.mockImplementation(async (url,req) => {
    if (url === server+'index') return Response.json(index)
    if (url.startsWith(server+'view?')) return Response.json({...view(),runtime:'codex',codexQueue:[]})
    if (url === server+'send') {
      if (++attempts === 1) throw new Error('network timeout')
      if (!JSON.parse(String(req.body)).allowNativeSettings) {
        return Response.json({error:'Codex 原生队列会沿用原对话的模型和权限，消息未发送。'},{status:400})
      }
    }
    return Response.json({ok:true})
  })
  await mount()
  await selectSession(first.title)
  await fill('.rf-compose textarea','question')
  await click('发送')
  expect(reply().value).toBe('question')
  await click('发送')
  expect(bodies('send')[0]).toEqual(bodies('send')[1])
  expect(button('按原对话设置发送')).toBeTruthy()
  await fill('.rf-compose textarea','new question')
  expect(button('按原对话设置发送')).toBeFalsy()
  await click('发送')
  expect(bodies('send')[2].requestId).not.toBe(bodies('send')[1].requestId)
  await click('按原对话设置发送')
  expect(bodies('send')[3]).toEqual({...bodies('send')[2],allowNativeSettings:true})
  expect(reply().value).toBe('')
})

it('automatically retries an idle native writer refusal with the same request ID, stopping on edit', async () => {
  transport.mockImplementation(async url => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) return Response.json({...view(),runtime:'codex'})
    if (url === server + 'send') return Response.json({error:'Codex 暂未释放原对话的写入权（active writer），消息未发送。'}, {status:400})
    return Response.json({ok:true})
  })
  await mount()
  await selectSession(first.title)
  await fill('.rf-compose textarea','draft')
  await click('发送')
  expect(button('取消等待')).toBeTruthy()
  await tick(5100)
  expect(bodies('send')).toHaveLength(2)
  expect(bodies('send')[0]).toEqual(bodies('send')[1])
  await fill('.rf-compose textarea','edit')
  await tick(6000)
  expect(bodies('send')).toHaveLength(2)
  expect(bodies('codex-fork')).toHaveLength(0)
})

it('uses configured shortcuts, including modified newline, IME and repeat protection', async () => {
  await mount()
  await selectSession(first.title)
  const key = async (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true, ...init})
    await act(async () => { reply().dispatchEvent(event) })
    return event.defaultPrevented
  }
  await fill('.rf-compose textarea', 'abc')
  expect(await key({ isComposing: true })).toBe(false)
  expect(await key({ repeat: true })).toBe(true)
  expect(bodies('send')).toHaveLength(0)
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="发送快捷键"]')!.click() })
  for (const [name, action] of [['Enter','换行'],['Shift+Enter','发送'],['Ctrl+Enter','换行']]) {
    const tabs = document.querySelectorAll<HTMLButtonElement>(`[role=dialog] [aria-label="${name}"] [role=tab]`)
    await act(async () => { [...tabs].find(b => b.textContent === action)!.click() })
  }
  await click('完成')
  expect(await key({})).toBe(false)
  reply().setSelectionRange(1, 2)
  expect(await key({ctrlKey:true})).toBe(true)
  expect(reply().value).toBe('a\nc')
  expect(await key({shiftKey:true})).toBe(true)
  expect(bodies('send')).toMatchObject([{ text: 'a\nc' }])
})

it('preserves the reading position after media loads above it and stops following on a small upward wheel', async () => {
  window.sessionStorage.clear()
  await mount()
  await selectSession(first.title)
  const el = host.querySelector<HTMLElement>('.rf-history')!
  const article = el.querySelector('article')!
  Object.defineProperties(el, {scrollHeight:{value:2400}, clientHeight:{value:600}})
  let y = 1790
  article.getBoundingClientRect = () => ({top:y-el.scrollTop, bottom:y+100-el.scrollTop} as DOMRect)
  el.scrollTop = 1790
  await act(async () => { el.dispatchEvent(new WheelEvent('wheel', {deltaY:-10,bubbles:true})); el.dispatchEvent(new Event('scroll')) })
  expect(host.querySelector('.rf-latest')).toBeTruthy()
  y += 264
  await act(async () => { article.dispatchEvent(new Event('load')) })
  expect(el.scrollTop).toBe(2054)
  await act(async () => { article.dispatchEvent(new Event('loadedmetadata')) })
  expect(el.scrollTop).toBe(2054)
  el.scrollTop = 900
  y += 50
  await act(async () => { article.dispatchEvent(new Event('load')) })
  expect(el.scrollTop).toBe(900)
})

it('shows current Codex values even with a pending next-turn override and an unavailable model catalog', async () => {
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => url.startsWith(server + 'view?')
    ? Response.json({...view(), runtime: 'codex', model: 'test-native', effort: 'xhigh',
        permissions: {runtime:'codex', approvalPolicy:'on-request', sandbox:'workspace-write', approvalsReviewer:'auto_review'},
        nextPermissions: {runtime:'codex', approvalPolicy:'never', sandbox:'read-only'}}) : prior(url, req))
  await mount()
  await selectSession(first.title)
  const label = host.querySelector('.rf-compose-controls')?.textContent
  expect(label).toContain('工作区写入 · 按需确认 · 自动审查')
  expect(label).toContain('下轮 · 只读')
  expect(label).toContain('test-native')
  expect(label).toContain('xhigh')
})

it('groups selected chats with a name only, without sending a message or rebuilding bindings', async () => {
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => url === server + 'space-create'
    ? Response.json({ space: { id: 'group-1' } }) : prior(url, req))
  await mount()
  await click('多选')
  await selectSession('Implementation')
  await selectSession('Reviewer')
  await click('加入或创建空间 (2)')
  await fill('input[aria-label="空间名称"]', 'DemoEngine')
  await click('创建空间')
  expect(bodies('space-create')).toEqual([{ name: 'DemoEngine', sessionRefs: [first.id, second.id] }])
  expect(bodies('send')).toHaveLength(0)
  expect(bodies('bind')).toHaveLength(0)
  expect(window.location.hash).toBe('#spaces?space=group-1')
})

function ordinaryGroup(refs:string[]) {
  const tracks=refs.map(ref=>({
    id:ref, name:ref, native:true, goal:'', executor:{sessionRef:ref,name:ref,runtime:'dsh' as const,
      role:'executor' as const,deviceName:'local',deviceId:'local',nativeSessionId:ref},
    auditors:[],criteria:[],phase:'waiting' as const,round:0,createdAt:1,updatedAt:1,
    rules:{autoReview:false,maxReworks:2,syncRequirements:false,askOnConflict:true},
  }))
  index.spaces=[{...tracks[0]!,id:'g',name:'Team',tracks,participants:[],events:[]}]
  index.sessions=[first,second]
}

it.each([true,false])('confirms both roles from an ordinary conversation, as auditor = %s',async asAuditor=>{
  ordinaryGroup([first.id,second.id])
  await mount()
  await openGroup()
  await act(async()=>{host.querySelector<HTMLButtonElement>('.rf-native-card [aria-label="对话操作"]')!.click()})
  await click(asAuditor?'作为审计员 · 添加执行者':'作为执行者 · 添加审计员')
  const choices=document.querySelectorAll<HTMLButtonElement>('.rf-sp-modal .rf-sp-item')
  expect(choices).toHaveLength(1)
  await act(async()=>{choices[0]!.click()})
  expect(bodies('space-action')).toEqual([])
  await click('建立并启用审计')
  expect(bodies('space-action')).toEqual([{spaceId:'g',action:'pair_sessions',trackId:first.id,
    sessionRefs:asAuditor?[second.id,first.id]:[first.id,second.id]}])
})

it('drags a chat into a group and removes only the member dropped on the exit target',async()=>{
  ordinaryGroup([first.id])
  await mount()
  const point=(target:string,type:string,y:number)=>act(async()=>{
    const event=new MouseEvent('pointer'+type,{bubbles:true,cancelable:true,clientX:24,clientY:y,button:0})
    Object.defineProperties(event,{pointerId:{value:1},pointerType:{value:'mouse'}})
    host.querySelector(target)!.dispatchEvent(event)
  })
  const member='.rf-folder-children .rf-move-row .rf-session'
  await point('.rf-list > .rf-move-row .rf-session','down',155)
  await point('.rf-folder-head','move',60)
  await point('.rf-folder-head','up',60)
  await point(member,'down',80)
  await point('.rf-folder-head','move',60)
  await point('.rf-folder-head','up',60)
  await point(member,'down',80)
  await point('.rf-folder-head','move',61)
  await point('.rf-drop-out','up',240)
  expect(bodies('space-action')).toEqual([
    {action:'add_sessions',spaceId:'g',sessionRefs:[second.id]},
    {action:'remove_track',spaceId:'g',trackId:first.id,sessionRef:first.id},
  ])
  expect(bodies('send')).toHaveLength(0)
})

it('keeps live aliases, shared chats and offline members in the tree, nesting attached auditors once', async () => {
  const member = (ref: string) => ({ sessionRef: ref, name: ref, runtime: 'dsh' as const,
    deviceName: 'local', deviceId: 'local', nativeSessionId: ref })
  const track = (ref: string) => ({
    id: ref, name: ref, native: true, goal: '', executor: { ...member(ref), role: 'executor' as const },
    auditors: [member(second.id)], criteria: [], phase: 'waiting' as const, round: 0, createdAt: 1, updatedAt: 1,
    rules: { autoReview: true, maxReworks: 2, syncRequirements: false, askOnConflict: true },
  })
  const base = { ...track('draft'), participants: [], events: [], leadRef: 'draft' }
  index.spaces = [{ ...base, id: 'g', name: 'Engine', tracks: [track('draft'), track(first.id), track('offline')] },
    { ...base, id: 'h', name: 'Other', tracks: [track(first.id)] }]
  index.sessions = [{ ...first, aliases: ['draft'] }, second, { id: 'free', title: 'Free chat', running: false }]
  const tree = buildSessionGroups(index.spaces, index.sessions)
  expect(tree.groups[0]?.rows).toMatchObject([
    { session: { title: first.title }, lead: true, auditors: [{ id: second.id }] },
    { session: { id: 'offline' } },
  ])
  expect(tree.groups[1]?.rows[0]?.session.id).toBe(first.id)
  expect(tree.ungrouped.map(s => s.id)).toEqual(['free'])
  await mount()
  await chooseSessionOrder('名称 Z')
  expect([...host.querySelectorAll('.rf-folder-title > span')].map(el=>el.textContent)).toEqual(['Other','Engine'])
  const engine = host.querySelectorAll('.rf-folder')[1]!
  expect(engine.querySelector('.rf-folder-children > div:first-child')?.textContent).toContain('offline')
  expect(engine.querySelector('.rf-folder-children > div:last-child .rf-folder-audits')?.textContent).toContain(second.title)
  await chooseSessionOrder('项目 A')
  await click('项目')
  await fill('.rf-session-search input', 'Engine')
  expect(host.querySelector('.rf-list')?.textContent).toContain(second.title)
  expect(host.querySelector('.rf-list')?.textContent).not.toContain('Free chat')
  await fill('.rf-session-search input', '')
  await openGroup()
  expect(host.querySelector('.rf-folder-children')?.textContent).toContain('总负责人')
  const menu = () => act(async () => { host.querySelector<HTMLButtonElement>('.rf-native-card [aria-label="对话操作"]')!.click() })
  await menu()
  await click('取消总负责人')
  await menu()
  await click('移出空间')
  expect(bodies('space-action')).toEqual([
    { spaceId: 'g', action: 'set_lead' }, { spaceId: 'g', action: 'remove_track', trackId: 'draft' },
  ])
  expect(bodies('send')).toHaveLength(0)
  await selectSession(first.title)
  expect(reply()).toBeTruthy()
  expect(host.querySelector('.rf-folder-title')).toBeTruthy()
})

it('opens a dedicated DSH pairing view before there is permission to see any chat',async()=>{
  transport.mockResolvedValueOnce(Response.json({url:index.url,pairing:true,sessions:[],bindings:[]}))
  await mount()
  expect(host.querySelector('.rf-session')).toBeNull()
  expect(host.querySelector('a')?.getAttribute('href')).toBe(index.url+'/api/rharness/code')
  expect(button('配对并查看会话').disabled).toBe(true)
  await fill('.rf-pair input','123456789abcdef0')
  await click('配对并查看会话')
  expect(bodies('pair')).toEqual([{code:'123456789abcdef0'}])
  expect(host.querySelectorAll('.rf-session')).toHaveLength(2)
})

it('keeps the draft when Codex is occupied, retries only after an explicit wait, and supports HTTP clients', async () => {
  const original = crypto
  vi.stubGlobal('crypto', {getRandomValues:original.getRandomValues.bind(original)})
  index.sessions = [{ ...first, runtime:'codex' }]
  let locked = true
  transport.mockImplementation(async url => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) return Response.json({...view(),runtime:'codex'})
    if (url === server + 'send' && locked) return Response.json({error:'Codex 原对话正由其他客户端占用，消息未发送。'}, {status:400})
    return Response.json({ok:true})
  })
  await mount()
  await selectSession('Implementation')
  await fill('.rf-compose textarea','draft')
  await click('发送')
  expect(reply().value).toBe('draft')
  expect(bodies('send')[0]?.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(bodies('codex-fork')).toHaveLength(0)
  await click('等待原对话可写后发送')
  await tick(5100)
  expect(reply().value).toBe('draft')
  locked = false
  await tick(5100)
  expect(bodies('send')).toHaveLength(3)
  expect(bodies('send')[1]).toEqual(bodies('send')[2])
  expect(reply().value).toBe('')
  vi.stubGlobal('crypto',original)
})

it('opens a native fork only on request and keeps both drafts without implicitly sending again', async () => {
  index.sessions = [{ ...first, runtime:'codex' },{...second,runtime:'codex'}]
  transport.mockImplementation(async url => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) return Response.json({...view(url.endsWith(second.id) ? second.id : first.id),runtime:'codex'})
    if (url === server + 'send') return Response.json({error:'Codex 原对话正由其他客户端占用，消息未发送。'}, {status:400})
    if (url === server + 'codex-fork') return Response.json({id:second.id})
    return Response.json({ok:true})
  })
  await mount()
  await selectSession(first.title)
  await fill('.rf-compose textarea','kept')
  await click('发送')
  await click('分支续聊（复制草稿）')
  expect(bodies('codex-fork')).toEqual([{id:first.id}])
  expect(reply().value).toBe('kept')
  await fill('.rf-compose textarea','fork-only')
  await selectSession(first.title)
  expect(reply().value).toBe('kept')
  await tick(5500)
  expect(bodies('send')).toHaveLength(1)
})

it('only polls the index until selection and replaces live text with the final Markdown reply', async () => {
  await mount(); await tick(6000)
  expect(transport.mock.calls.map(([url]) => url)).toEqual([server + 'index', server + 'index'])
  await fill('input[type=search]', 'WORK/A')
  expect(host.querySelectorAll('.rf-session')).toHaveLength(1)
  transport.mockResolvedValueOnce(Response.json({ ...view(), running: true, live: 'Writing…', pending: ['question'], hasMore: true }))
  await selectSession('Implementation')
  expect(transport.mock.calls.at(-1)?.[0]).toBe(server + 'view?id=a%20%26%20b')
  expect(host.querySelector('.rf-live')?.textContent).toContain('Writing…')
  expect(host.querySelector('.rf-history')?.textContent).toContain('仅显示近期消息')
  expect(host.querySelector('.rf-compose')?.textContent).toContain('待办 1')
  expect(host.querySelector('.rf-chat a')?.getAttribute('href')).toBe(index.url)
  transport.mockResolvedValueOnce(Response.json({ ...view(), cursor: 2, messages: [...view().messages,
    { role: 'assistant', text: '**Completed**', seq: 2, at: 1500, turn: 1 }] }))
  await tick(900)
  expect(host.querySelector('.rf-live')).toBeNull()
  expect(host.querySelectorAll('.rf-history article')).toHaveLength(2)
  expect(host.querySelector('article[data-role=assistant] .dt-md strong')?.textContent).toBe('Completed')
  await fill('.rf-compose textarea', 'follow up')
  await click('排队'); await click('发送')
  expect(bodies('send')).toEqual([{ id: first.id, text: 'follow up', mode: 'queue', requestId: expect.stringMatching(/^[a-f\d-]{36}$/) }])
  expect(reply().value).toBe('')
  expect(transport.mock.calls.every(([, req]) => new Headers(req.headers).get('x-orchestrator-request') === '1')).toBe(true)
})

it('discards late snapshots, isolates drafts, and lets the user stop a running session', async () => {
  await mount('en')
  const late = Promise.withResolvers<Response>()
  transport.mockReturnValueOnce(late.promise)
  await selectSession('Implementation')
  const request = transport.mock.calls.at(-1)![1]
  await fill('.rf-compose textarea', 'first draft')
  transport.mockResolvedValueOnce(Response.json({ ...view(second.id), running: true }))
  await selectSession('Reviewer')
  expect(request.signal?.aborted).toBe(true)
  await act(async () => late.resolve(Response.json(view())))
  expect(host.querySelector('.rf-history')?.textContent).toContain('Message for review')
  expect(reply().value).toBe('')
  await click('Stop')
  expect(bodies('cancel')).toEqual([{ id: second.id }])
  await selectSession('Implementation')
  expect(reply().value).toBe('first draft')
  transport.mockResolvedValueOnce(Response.json({ error: 'Not sent' }, { status: 409 }))
  await click('Send')
  expect(bodies('send')[0]).toMatchObject({ id: first.id, mode: 'steer' })
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Not sent')
  expect(reply().value).toBe('first draft')
})

it('explains bridge setup, preserves unsent input during failure, and suspends polling while disconnected', async () => {
  transport.mockResolvedValueOnce(Response.json({ error: 'offline' }, { status: 503 }))
  await mount()
  expect(host.querySelector('[role=alert]')?.textContent).toContain('RHarness 原生会话桥')
  expect(button('新建会话').disabled).toBe(true)
  await click('重连'); await selectSession('Implementation'); await fill('.rf-compose textarea', 'still here')
  transport.mockRejectedValueOnce(new Error('unreachable'))
  await tick(2000)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('unreachable')
  expect(button('发送').disabled).toBe(true)
  await tick(2000)
  expect(button('发送').disabled).toBe(false)
  await click('断开')
  const count = transport.mock.calls.length
  await tick(12000)
  expect(transport).toHaveBeenCalledTimes(count)
  await click('重连')
  expect(reply().value).toBe('still here')
})

it('loads models on demand and creates the selected model without a required working directory', async () => {
  await mount(); await click('新建会话')
  await fill('[role=dialog] input', '  Plan  ')
  const dlg = document.querySelector('[role=dialog]')!
  const modelTrig = dlg.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="模型"]')!
  await act(async () => { modelTrig.click() })
  const modelOpt = [...dlg.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="模型"] [role="option"]')].find(o => o.textContent?.includes('local'))!
  await act(async () => { modelOpt.click() })
  const effortTrig = dlg.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="推理强度"]')!
  await act(async () => { effortTrig.click() })
  const highOpt = [...dlg.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="推理强度"] [role="option"]')].find(o => o.textContent?.includes('high'))!
  await act(async () => { highOpt.click() })
  await click('创建会话')
  expect(bodies('create')).toEqual([{ title: 'Plan', provider: 'local', model: 'm', effort: 'high' }])
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(host.querySelector('.rf-history')?.textContent).toContain('Message for new')
})

it('allows manual resubmission of unmarked rework only once the executor is idle', async () => {
  index.bindings.push({ executor: first.id, auditor: second.id, auto: true, prompt: '', maxReworks: 1, phase: 'reworking', round: 1, log: [] })
  await mount('en')
  transport.mockResolvedValueOnce(Response.json({ ...view(), running: true }))
  await selectSession('Implementation')
  expect(button('Submit for review').disabled).toBe(true)
  transport.mockResolvedValueOnce(Response.json({ ...view(), pending: ['approval'] }))
  await tick(900)
  expect(button('Submit for review').disabled).toBe(true)
  await tick(2000)
  await click('Submit for review')
  expect(bodies('action')).toEqual([{ executor: first.id, action: 'submit' }])
})

it('pairs distinct free main sessions, switches to the auditor and back, answers decisions and updates the same pair', async () => {
  const config = { executor: first.id, auditor: second.id, auto: true, prompt: 'Check tests', maxReworks: 3, checkpointEveryRounds: 5 }
  index.sessions.push({ ...second, id: 'used' })
  index.bindings.push({ ...config, executor: 'used', auditor: 'other', phase: 'paused', round: 0, log: [] })
  await mount(); await selectSession('Implementation')
  const auditorField = host.querySelector<HTMLButtonElement>('.rf-audit button[aria-label="auditor-session"]')!
  await act(async () => { auditorField.click() })
  const pickerItems = [...document.querySelectorAll<HTMLButtonElement>('.rf-sp-modal .rf-sp-item')]
  expect(pickerItems).toHaveLength(1)
  expect(pickerItems[0]!.textContent).toContain('Reviewer')
  await act(async () => { pickerItems[0]!.click() })
  await fill('.rf-audit textarea', 'Check tests')
  await act(async () => host.querySelector<HTMLButtonElement>('[role=switch]')!.click())
  await fill('.rf-audit input[aria-label="max-reworks"]', '3')
  const review = host.querySelector('.rf-audit')!
  expect(review.textContent).toContain('耗时检查')
  expect(review.textContent).toContain('默认 30')
  expect(review.textContent).toContain('建议只记入审计记录')
  expect(review.textContent).toContain('带证据申请复议')
  await click('严格 3')
  expect(review.querySelector<HTMLInputElement>('[aria-label="巡检工作量"]')?.value).toBe('3')
  await click('均衡 5')
  expect(host.querySelector('.rf-audit')?.textContent).toContain('[RH:DELIVER]')
  index.bindings.push({ ...config, phase: 'waiting', round: 0, openIssues: [{ id:'f', subject:'C15', kind:'criteria', at:1000, text:'Check threshold change' }], log: [{ at: 1000, text: 'Review linked',basis:'reported' }] })
  await click('绑定审计员')
  expect(bodies('bind')).toEqual([config])
  expect(host.textContent).toContain('Check threshold change')
  expect(host.textContent).toContain('C15')
  expect(host.textContent).toContain('仅核对材料')
  expect(host.textContent).toContain('Review linked')
  await click('与审计员交流'); await fill('.rf-compose textarea', 'private question'); await click('发送')
  expect(bodies('send')[0]).toMatchObject({ id: second.id, text: 'private question' })
  await click('返回执行会话')
  Object.assign(index.bindings[1]!, { phase: 'asked', question: 'Which branch?' })
  await click('提交验收')
  expect(host.querySelector('.rf-decision')?.textContent).toContain('Which branch?')
  expect(host.querySelector('.rf-review-notice')?.textContent).toContain('需要你决定')
  await act(async () => host.querySelector<HTMLButtonElement>('.rf-review-notice button')!.click())
  expect(host.querySelector('.rf-decision')?.textContent).toContain('Which branch?')
  await fill('.rf-decision textarea', 'main'); await click('提交决定')
  await click('修改审计设置')
  expect(host.querySelector('.rf-audit')?.textContent).toContain('作废')
  await fill('.rf-audit textarea', 'New criteria')
  for (const label of ['require-evidence', 'ask-on-conflict']) {
    await act(async () => host.querySelector<HTMLButtonElement>(`.rf-audit [aria-label="${label}"]`)!.click())
  }
  await fill('.rf-audit [aria-label="review-timeout"]', '7')
  await click('保存设置')
  expect(bodies('bind')[1]).toEqual({ ...config, prompt: 'New criteria', requireEvidence:true, askOnConflict:true, reviewTimeoutMinutes:7 })
  index.bindings[1]!.phase = 'paused'; await click('暂停审计'); await click('恢复审计')
  await click('解除绑定'); await click('确认解除')
  expect(bodies('action')).toEqual(['submit', 'answer', 'pause', 'resume', 'unbind'].map(action => ({
    executor: first.id, action, ...(action === 'unbind' ? { auditor: second.id } : {}), ...(action === 'answer' ? { text: 'main' } : {}),
  })))
})

it('deduplicates repeated session IDs so switching filters clears all non-matching rows cleanly', async () => {
  const dupCodex = {
    id: 'dev1:codex:10000000-0000-7000-8000-000000000004',
    nativeSessionId: '10000000-0000-7000-8000-000000000004',
    runtime: 'codex' as const,
    deviceId: 'dev1',
    deviceName: 'Desktop-A',
    title: 'Demo Workspace',
    cwd: 'D:\example\RHarness',
    model: 'gpt-6.3-astra',
    running: false,
  }
  index = {
    url: 'http://localhost:3080',
    devices: [
      { deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true },
      { deviceId: 'dev2', deviceName: 'hub', online: true, local: false },
    ],
    runtimes: [{
      runtime: 'codex',
      label: 'Codex',
      available: true,
      deviceId: 'dev1',
      deviceName: 'Desktop-A',
      sessionCount: 1,
      capabilities: {
        list: true, history: true, streaming: true, send: true, steer: true,
        queue: false, cancel: true, create: true, nativeOpen: true, concurrentControl: true,
      },
    }],
    sessions: [dupCodex, { ...dupCodex }, { ...second, runtime: 'dsh', deviceId: 'dev2', deviceName: 'hub' }],
    bindings: [],
  }
  await mount()
  expect(host.querySelectorAll('.rf-session')).toHaveLength(2)
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="runtime"]')!.click() })
  await act(async () => {
    const opt = [...host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="runtime"] [role="option"]')]
      .find(o => o.textContent?.includes('DSH'))!
    opt.click()
  })
  expect(host.querySelectorAll('.rf-session')).toHaveLength(1)
  expect(host.querySelector('.rf-list')?.textContent).not.toContain('Demo Workspace')
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="device"]')!.click() })
  await act(async () => {
    const opt = [...host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="device"] [role="option"]')]
      .find(o => o.textContent?.includes('Desktop-A'))!
    opt.click()
  })
  expect(host.querySelectorAll('.rf-session')).toHaveLength(0)
  expect(host.querySelector('.rf-list')?.textContent).toContain('没有匹配的会话')
})

it('intercepts right-click globally for session ID / deep-link copy and yields to Shift+Right-click', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const codexSession = {
    id: 'dev1:codex:thread-abc',
    nativeSessionId: 'thread-abc',
    runtime: 'codex' as const,
    deviceId: 'dev1',
    deviceName: 'Desktop-A',
    title: 'Codex Session',
    cwd: 'D:\example\RHarness',
    running: false,
  }
  index = { url: 'http://localhost:3080', sessions: [codexSession], bindings: [] }
  await act(async () => {
    root.render(<>
      <FederationView lang="zh" />
      <GlobalContextMenu lang="zh" />
    </>)
  })
  const row = host.querySelector<HTMLButtonElement>('.rf-session')!
  const shiftEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true, clientX: 20, clientY: 20 })
  await act(async () => { row.dispatchEvent(shiftEv) })
  expect(shiftEv.defaultPrevented).toBe(false)
  expect(document.querySelector('.dt-ctx-menu')).toBeNull()

  const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
  await act(async () => { row.dispatchEvent(ctxEv) })
  expect(ctxEv.defaultPrevented).toBe(true)
  const menuText = document.querySelector('.dt-ctx-menu')?.textContent ?? ''
  expect(menuText).toContain('复制对话 ID')
  expect(menuText).toContain('加入或创建协作空间')
  expect(menuText).toContain('复制官方深度链接')
  expect(menuText).toContain('复制 RHarness 直达链接')
  expect(menuText).toContain('复制工作目录')

  const copyLinkBtn = [...document.querySelectorAll<HTMLButtonElement>('.dt-ctx-item')]
    .find(b => b.textContent?.includes('复制官方深度链接'))!
  await act(async () => { copyLinkBtn.click() })
  expect(writeText).toHaveBeenCalledWith('codex://threads/thread-abc')

  await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
  const add = [...document.querySelectorAll<HTMLButtonElement>('.dt-ctx-item')]
    .find(b => b.textContent?.includes('加入或创建协作空间'))!
  await act(async () => add.click())
  expect(document.querySelector('.rf-group-chip')?.textContent).toContain(codexSession.title)
  expect(bodies('space-create')).toHaveLength(0)
  expect(bodies('send')).toHaveLength(0)
})

it('renders angle-bracketed paths with spaces, inline images, videos, and PDF links cleanly in chat markdown', async () => {
  await mount()
  const richMsg = [
    '文档：[p0-report.md](<C:/Users/demo/Documents/Unreal Projects/DemoProject/rh/output/ecs/p0-report.md>)',
    '图片：![架构图](<C:/Users/demo/Documents/Unreal Projects/DemoProject/diagram.png>)',
    '视频：![演示](demo.mp4)',
    '规格：[spec.pdf](docs/spec.pdf)',
  ].join('\n\n')
  transport.mockResolvedValueOnce(Response.json({
    ...view(),
    cwd: 'C:/Users/demo/Documents/Unreal Projects/DemoProject',
    deviceName: 'Desktop-A',
    messages: [{ seq: 1, role: 'assistant', text: richMsg, at: 1000, turn: 1 }],
  }))
  await selectSession('Implementation')
  const md = host.querySelector('.rf-history .dt-md')!
  const docBtn = md.querySelector<HTMLButtonElement>('button.dt-textlink')!
  expect(docBtn.textContent).toContain('p0-report.md')
  expect(docBtn.getAttribute('data-ctx-file-path')).toBe('C:/Users/demo/Documents/Unreal Projects/DemoProject/rh/output/ecs/p0-report.md')
  expect(md.textContent).not.toContain('Unreal 📄 Projects')

  const img = md.querySelector<HTMLImageElement>('img.dt-md-img')!
  expect(img.getAttribute('src')).toContain('/orchestrator/standalone/markdown/asset?')
  expect(img.getAttribute('src')).toContain('diagram.png')

  const video = md.querySelector<HTMLVideoElement>('video.dt-vp-video')!
  expect(video.getAttribute('src')).toContain('/orchestrator/standalone/markdown/asset?')
  expect(video.getAttribute('src')).toContain('demo.mp4')

  const pdfLink = [...md.querySelectorAll<HTMLAnchorElement>('a.dt-inline-link')]
    .find(a => a.textContent?.includes('spec.pdf'))!
  expect(pdfLink.getAttribute('href')).toContain('/orchestrator/standalone/markdown/asset?')
  expect(pdfLink.getAttribute('href')).toContain('spec.pdf')
})

it('opens the cross-machine Web GUI directory browser in New Session and populates working directory', async () => {
  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev1',
    devices: [
      { deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true },
      { deviceId: 'dev2', deviceName: 'worker-linux', online: true, local: false },
    ],
    sessions: [first],
    bindings: [],
  }
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'models')) return Response.json({ models: [] })
    if (url.startsWith(server + 'fs/list')) {
      const qs = new URL(url, location.href).searchParams
      const dev = qs.get('deviceId') || 'dev1'
      const p = qs.get('path') || (dev === 'dev2' ? '/home/ubuntu' : 'D:\\git')
      return Response.json({
        deviceId: dev,
        deviceName: dev === 'dev2' ? 'worker-linux' : 'Desktop-A',
        platform: dev === 'dev2' ? 'linux' : 'win32',
        path: p,
        parent: dev === 'dev2' ? '/home' : 'D:\\',
        roots: dev === 'dev2' ? ['/'] : ['C:\\', 'D:\\'],
        quickPaths: [{ label: 'Repo', path: dev === 'dev2' ? '/home/ubuntu/repo' : 'D:\example\RHarness' }],
        entries: [{ name: 'RHarness', path: dev === 'dev2' ? '/home/ubuntu/RHarness' : 'D:\example\RHarness', isGitRepo: true }],
      })
    }
    if (req.method === 'POST') return Response.json({ id: 'new' })
    throw new Error(url)
  })
  await mount()
  await click('新建会话')
  const browseBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('浏览'))!
  await act(async () => { browseBtn.click() })
  expect(document.querySelector('.rf-dir-list')?.textContent).toContain('RHarness')
  const folderRow = document.querySelector<HTMLButtonElement>('.rf-dir-row')!
  await act(async () => { folderRow.click() })
  await click('选择此目录')
  const inputs = [...document.querySelectorAll<HTMLInputElement>('[role=dialog] input')]
  expect(inputs.some(i => i.value === 'D:\example\RHarness')).toBe(true)
})

it('supports flexible rework budgets (>5, unlimited, time limit, stop condition) and one-click role consult in Spaces', async () => {
  index = {
    url: 'http://localhost:3080',
    sessions: [first, second],
    bindings: [],
    spaces: [{
      id: 'space-1',
      name: '架构协作',
      goal: '重构 UI',
      participants: [
        { sessionRef: first.id, deviceId: 'local', deviceName: '本机', runtime: 'dsh', nativeSessionId: first.id, name: 'Exec', role: 'executor' },
        { sessionRef: second.id, deviceId: 'local', deviceName: '本机', runtime: 'codex', nativeSessionId: second.id, name: 'Designer', role: 'designer' },
      ],
      criteria: [{ id: 'c1', text: '测试通过', status: 'pending', source: '用户', updatedAt: 1000 }],
      rules: { autoReview: true, maxReworks: 12, maxDurationMinutes: 45, maxNoProgressRounds: 2, stopCondition: '涉及删库则询问我', syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    }],
  }
  await mount()
  await openGroup()
  // Right sidebar defaults to collapsed for a clean content-first layout; expand to inspect rules.
  expect(host.querySelector('.rf-grid')?.getAttribute('data-audit-open')).toBe('false')
  await act(async () => { button('侧栏').click() })
  expect(host.textContent).toContain('最多 12 次')
  expect(host.textContent).toContain('限 45 分钟')
  expect(host.textContent).toContain('同错 2 轮熔断')

  const consultBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('审方案'))!
  await act(async () => { consultBtn.click() })
  expect(bodies('space-action')).toEqual([{ spaceId: 'space-1', action: 'consult_role', sessionRef: second.id }])
})

it('shows exact per-Harness creation details (Codex approval/sandbox/instructions) and supports inline session creation in New Space', async () => {
  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev1',
    devices: [{ deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true }],
    runtimes: [
      {
        runtime: 'dsh', label: 'DSH', available: true, deviceId: 'dev1', deviceName: 'Desktop-A', sessionCount: 1,
        capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
      },
      {
        runtime: 'codex', label: 'Codex', available: true, deviceId: 'dev1', deviceName: 'Desktop-A', sessionCount: 1,
        capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
      },
    ],
    sessions: [first],
    bindings: [],
    spaces: [],
  }
  await mount()
  await click('新建协作空间')
  await click('高级创建 · 自举与任务线')

  // By default CreateSpaceModal starts with 0 track drafts; user can optionally pre-add a track
  expect(document.querySelectorAll('[role=dialog] .rf-track-draft')).toHaveLength(0)
  await click('＋ 预添加任务线')
  expect(document.querySelectorAll('[role=dialog] .rf-track-draft')).toHaveLength(1)
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain('默认自动审计与返工控制')

  // Click inline "+ 新建" beside Executor inside CreateSpaceModal
  const inlineNewBtn = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find(b => b.textContent?.includes('＋ 新建'))!
  await act(async () => { inlineNewBtn.click() })

  const dialogs = [...document.querySelectorAll('[role=dialog]')]
  const createDialog = dialogs.at(-1)!
  const runtimeTrigger = createDialog.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="智能体平台 (Harness)"]')!
  await act(async () => { runtimeTrigger.click() })
  const codexOpt = [...createDialog.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="智能体平台 (Harness)"] [role="option"]')].find(o => o.textContent?.includes('Codex'))!
  await act(async () => { codexOpt.click() })
  expect(createDialog.textContent).toContain('codex app-server JSON-RPC (thread/start)')
  expect(createDialog.textContent).toContain('创建参数透明确认')

  const pickMenu = async (ariaLabel: string, value: string) => {
    const trig = createDialog.querySelector<HTMLButtonElement>(`button[role="combobox"][aria-label="${ariaLabel}"]`)!
    await act(async () => { trig.click() })
    const opt = [...createDialog.querySelectorAll<HTMLButtonElement>(`[role="listbox"][aria-label="${ariaLabel}"] [role="option"]`)].find(o => o.textContent?.includes(value))!
    await act(async () => { opt.click() })
  }
  await pickMenu('智能体平台 (Harness)', 'Antigravity')
  await pickMenu('antigravity-mode', 'Turbo')
  expect(createDialog.textContent).toContain('--dangerously-skip-permissions')
  await pickMenu('智能体平台 (Harness)', 'Codex')
  await pickMenu('codex-approval-policy', 'on-request')
  await pickMenu('codex-sandbox', 'workspace-write')
  await fill('textarea[aria-label="session-system-prompt"]', '只修改前端组件')
  await click('创建会话')

  expect(bodies('create').at(-1)).not.toHaveProperty('agyMode')
  expect(bodies('create').at(-1)).toMatchObject({
    runtime: 'codex',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    systemPrompt: '只修改前端组件',
  })
})

it('collapses the right collaboration panel by default, supports in-chat search & prompt navigator, and persists active session across F5 reload', async () => {
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) {
      return Response.json({
        ...view(first.id),
        messages: [
          { seq: 1, role: 'user', text: '第一个问题：修复滚动条', at: 1000, turn: 1 },
          { seq: 2, role: 'assistant', text: '滚动条宽度已调大', at: 1100, turn: 1 },
          { seq: 3, role: 'user', text: '第二个问题：支持搜索和导航', at: 2000, turn: 2 },
          { seq: 4, role: 'assistant', text: '已加入搜索框与提问导航条', at: 2100, turn: 2 },
        ],
      })
    }
    if (req.method === 'POST') return Response.json({ ok: true })
    throw new Error(url)
  })
  await mount()
  expect(host.querySelector('.rf-grid')?.getAttribute('data-audit-open')).toBe('false')
  await selectSession('Implementation')

  // Toggle right panel open & verify search bar stays hidden until 🔍 is clicked
  expect(host.querySelector('.rf-history-search-bar')).toBeNull()
  const toggleBtn = host.querySelector<HTMLButtonElement>('button[aria-label="展开或收起协作面板"]')!
  await act(async () => { toggleBtn.click() })
  expect(host.querySelector('.rf-grid')?.getAttribute('data-audit-open')).toBe('true')

  // Inner sessions toggle collapses session list cleanly
  const sessionsToggle = host.querySelector<HTMLButtonElement>('button[aria-label="展开或收起会话列表"]')!
  expect(host.querySelector('button[aria-label="返回列表"]')).toBeTruthy()
  await act(async () => { sessionsToggle.click() })
  expect(host.querySelector('.rf-grid')?.getAttribute('data-sessions-open')).toBe('false')
  await act(async () => { sessionsToggle.click() })
  expect(host.querySelector('.rf-grid')?.getAttribute('data-sessions-open')).toBe('true')

  // In-chat search opens from header button, highlights hits and shows count
  const searchBtn = host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话内容"]')!
  await act(async () => { searchBtn.click() })
  await fill('input[aria-label="搜索对话内容"]', '导航')
  expect(host.querySelector('.rf-history-search')?.textContent).toContain('1/2')
  expect(host.querySelector('article[data-match="active"]')?.getAttribute('data-seq')).toBe('3')

  // Prompt navigator in header lists both user turns
  const navBtn = host.querySelector<HTMLButtonElement>('.rf-chat > header button[aria-label="提问导航"]')!
  await act(async () => { navBtn.click() })
  expect(host.querySelectorAll('.rf-turn-item')).toHaveLength(2)
  await act(async () => { host.querySelectorAll<HTMLButtonElement>('.rf-turn-item')[0]!.click() })
  expect(host.querySelector('.rf-turn-popover')).toBeNull()

  // Simulate F5 full page reload (unmount + remount fresh FederationView with no memory prop)
  await act(async () => { root.unmount() })
  root = createRoot(host)
  await mount()
  expect(host.querySelector('.rf-grid')?.getAttribute('data-audit-open')).toBe('true')
  expect(host.querySelector('.rf-history')?.textContent).toContain('第一个问题：修复滚动条')
})

it('does not yank scroll back to an earlier search match after the user clicks Jump to latest', async () => {
  let messages = [
    { seq: 1, role: 'user' as const, text: '历史问题 alpha', at: 1000, turn: 1 },
    { seq: 2, role: 'assistant' as const, text: '历史回复 alpha', at: 1100, turn: 1 },
  ]
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) {
      return Response.json({ ...view(first.id), cursor: messages.length, messages })
    }
    if (req.method === 'POST') return Response.json({ ok: true })
    throw new Error(url)
  })
  const scrollToSpy = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: scrollToSpy, configurable: true, writable: true })

  await mount()
  await selectSession('Implementation')

  // Search triggers one explicit instant jump to match #1 and pauses follow
  const searchBtn = host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话内容"]')!
  await act(async () => { searchBtn.click() })
  scrollToSpy.mockClear()
  await fill('input[aria-label="搜索对话内容"]', 'alpha')
  expect(scrollToSpy).toHaveBeenCalledTimes(1)
  expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }))
  expect(button('回到最新')).toBeTruthy()

  // User clicks Jump to latest -> immediately resumes follow & hides button
  scrollToSpy.mockClear()
  await click('回到最新')
  expect(host.querySelector('.rf-latest')).toBeNull()

  // New message arrives matching the old search word -> must stay pinned to bottom and NOT revert to middle search match!
  scrollToSpy.mockClear()
  messages = [...messages, { seq: 3, role: 'assistant' as const, text: '最新回复 alpha', at: 2000, turn: 1 }]
  await tick(2100)
  expect(host.querySelector('.rf-latest')).toBeNull()
  const saved = JSON.parse(window.sessionStorage.getItem('rharness:federation:scroll-v1') || '{}') as Record<string, { follow: boolean }>
  expect(saved[first.id]?.follow).toBe(true)
})

it('renders 1:N auditors in native chat panel and multi-track project spaces in Spaces view', async () => {
  const third = { id: 'perf-auditor', title: 'Perf Auditor', cwd: '/work/c', running: false }
  index.sessions.push(third)
  index.bindings.push(
    { executor: first.id, auditor: second.id, auto: true, prompt: 'Logic', focus: '功能测试', maxReworks: 2, phase: 'approved', round: 0, log: [] },
    { executor: first.id, auditor: third.id, auto: true, prompt: 'Perf', focus: '性能审计', maxReworks: 2, phase: 'reviewing', round: 1, log: [] },
  )
  index.spaces = [{
    id: 'sp-demoengine',
    name: 'demoengine',
    goal: '并行推进引擎模块',
    cwd: 'D:\example\demoengine',
    participants: [{
      sessionRef: 'arch-1', deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: 'arch-1', name: '总架构师', role: 'designer',
    }],
    tracks: [
      {
        id: 'tr-ecs', name: 'ECS 核心', goal: '查询优化',
        executor: { sessionRef: first.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: first.id, name: 'Implementation', role: 'executor' },
        auditors: [
          { sessionRef: second.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: second.id, name: 'Reviewer', focus: '功能测试' },
          { sessionRef: third.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: third.id, name: 'Perf Auditor', focus: '性能审计' },
        ],
        criteria: [{ id: 'c1', text: '单测全绿', status: 'pending', source: '用户', updatedAt: 1000 }],
        rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
        phase: 'reviewing', round: 1, createdAt: 1000, updatedAt: 1000,
      },
    ],
    criteria: [{ id: 'g1', text: 'ABI 兼容', status: 'pending', source: '用户', updatedAt: 1000 }],
    rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
    phase: 'reviewing', round: 1, createdAt: 1000, updatedAt: 1000, events: [],
  }]

  await mount()
  await selectSession('Implementation')
  // 1:N audit panel displays both auditors and submit-all button
  expect(host.querySelector('.rf-audit')?.textContent).toContain('1 对 2 独立审计')
  expect(host.querySelector('.rf-audit')?.textContent).toContain('功能测试')
  expect(host.querySelector('.rf-audit')?.textContent).toContain('性能审计')
  expect(button('全部提交验收')).toBeTruthy()
  expect(button('＋ 追加审计员（1 对 N）')).toBeTruthy()

  // Switch to Spaces view and verify project-level multi-track command center
  await openGroup()
  expect(host.querySelectorAll('.rf-track-card')).toHaveLength(1)
  expect(host.querySelector('.rf-track-card')?.textContent).toContain('ECS 核心')
  expect(host.querySelector('.rf-track-card')?.textContent).toContain('1 对 2')
  expect(host.querySelector('.rf-track-card')?.textContent).toContain('功能测试')
  expect(host.querySelector('.rf-track-card')?.textContent).toContain('性能审计')
  const targetBtn = host.querySelector<HTMLButtonElement>('.rf-compose button[aria-label="target"]')!
  // Single-track space defaults directly to its executor (never @全空间所有成员 / auditors!)
  expect(targetBtn.textContent).toContain('执行 Implementation')
  await act(async () => { targetBtn.click() })
  const targetOpts = [...host.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="target"] [role="option"]')].map(o => o.textContent ?? '')
  expect(targetOpts[0]).toContain('执行 Implementation')
  expect(targetOpts.at(-1)).toContain('@全空间所有成员（共 4 人，含执行与审计）')
  expect(targetOpts.some(t => t.includes('@仅全部执行者'))).toBe(true)
  expect(targetOpts.some(t => t.includes('@任务线：ECS 核心'))).toBe(true)
  // Clicking the already-open target button closes the list instead of reopening it
  await act(async () => { targetBtn.click() })
  expect(host.querySelector('[role="listbox"][aria-label="target"]')).toBeNull()
  expect([...host.querySelectorAll<HTMLButtonElement>('.rf-track-card button')].some(b => b.textContent?.includes('合入并发布'))).toBe(true)
  await act(async () => {
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.rf-track-auditors button')]
    buttons.filter(b => b.textContent === '解除审计')[1]!.click()
  })
  await click('确认解除')
  expect(bodies('space-action').at(-1)).toEqual({spaceId:'sp-demoengine', trackId:'tr-ecs', action:'detach_auditor',
    auditor:third.id, sessionRefs:[first.id, third.id]})
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="任务线操作"]')!.click() })
  await click('拆散任务线')
  expect(document.body.textContent).toContain('原生对话、聊天记录')
  await click('确认拆散')
  expect(bodies('space-action').at(-1)).toEqual({spaceId:'sp-demoengine', trackId:'tr-ecs', action:'dissolve_track',
    sessionRefs:[first.id,second.id,third.id]})
})

it('pauses only on complete exit without losing position or restarting on re-entry', async () => {
  let report: (ratio: number) => void = () => {}
  const disconnect = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void,
      private options: IntersectionObserverInit) {}
    observe() {
      const send = (ratio: number) => this.cb([{ isIntersecting: ratio >= 0, intersectionRatio: ratio }])
      if (this.options.rootMargin) send(1)
      else report = send
    }
    disconnect() { if (!this.options.rootMargin) disconnect() }
  })
  await act(async () => root.render(<MarkdownText text="![clip](movie.mp4)" />))
  const video = host.querySelector('video')!
  const pause = vi.fn()
  const play = vi.fn()
  Object.defineProperties(video, { pause: { value: pause }, play: { value: play }, paused: { value: false }, currentTime: { value: 23 } })
  report(0.001)
  expect(pause).not.toHaveBeenCalled()
  report(0)
  expect(pause).toHaveBeenCalledTimes(1)
  report(1)
  expect(play).not.toHaveBeenCalled()
  expect(video.currentTime).toBe(23)
  expect(video.src).toContain('movie.mp4')
  await act(async () => root.render(null))
  expect(disconnect).toHaveBeenCalledTimes(1)
})

it('opens local HTML links and renders only isolated static content on request', async () => {
  const open = vi.fn()
  window.addEventListener('rharness:open-markdown', open, { once: true })
  const text = '[Report](./report.htm)\n\n```html\n<h1>Hello</h1><meta http-equiv="refresh" content="0;url=https://example.org"><img src="https://example.org" onload="run()"><script>run()</script><iframe></iframe><a href="https://example.org">link</a>\n```'
  await act(async () => root.render(<MarkdownText text={text} />))
  host.querySelector<HTMLButtonElement>('[data-ctx-file-path]')!.click()
  expect(open).toHaveBeenCalledOnce()
  expect(host.querySelector('iframe')).toBeNull()
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-expanded]')!.click())
  const frame = host.querySelector('iframe')!
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.srcdoc).toContain("default-src 'none'")
  expect(frame.srcdoc).toContain('<h1>Hello</h1>')
  expect(frame.srcdoc).not.toMatch(/https:|onload|run\(|<script|<iframe|refresh/)
})

it('routes native back and edge swipes through the visible layers once', async () => {
  function Shell() {
    useAppNavigation()
    return <FederationView lang="zh" />
  }
  await act(async () => root.render(<Shell />))
  await selectSession(first.title)
  expect(window.location.hash).toContain('session=')
  const swipe = (x: number, y: number) => {
    const send = (type: string, data: object) => window.dispatchEvent(Object.assign(new Event(type), data))
    send('touchstart', { touches: [{ clientX: 10, clientY: 100 }] })
    send('touchend', { touches: [], changedTouches: [{ clientX: x, clientY: y }] })
  }
  await act(async () => swipe(88, 300))
  expect(window.location.hash).toContain('session=')
  await act(async () => swipe(130, 105))
  expect(window.location.hash).toBe('#federation')
  expect(applicationBack()).toBe(false)
  await selectSession(first.title)
  await act(async () => { expect(applicationBack()).toBe(true) })
  expect(window.location.hash).toBe('#federation')
})

it('defers offscreen video metadata and commits just one seek per drag, including pointer cancellation', async () => {
  const reveal = new Map<Element, () => void>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (entries: {isIntersecting:boolean}[]) => void) {}
    observe(el: Element) { reveal.set(el, () => this.cb([{isIntersecting:true}])) }
    disconnect() {}
  })
  await act(async () => { root.render(<>
    <MarkdownText text="![clip](C:/videos/sample.mp4)" />
    <VideoThumbnail src="/movie.mp4" />
  </>) })
  const video = host.querySelector<HTMLVideoElement>('.dt-vp-video')!
  const thumbnail = host.querySelector<HTMLVideoElement>('video:not(.dt-vp-video)')!
  expect(video.preload).toBe('none')
  expect(thumbnail.hasAttribute('src')).toBe(false)
  await act(async () => { reveal.get(video)!() })
  expect(video.preload).toBe('metadata')
  expect(thumbnail.hasAttribute('src')).toBe(false)
  await act(async () => { reveal.get(thumbnail)!() })
  expect(thumbnail.getAttribute('src')).toBe('/movie.mp4')
  const seek = vi.fn()
  Object.defineProperties(video, {duration:{value:100},currentTime:{get:() => 0,set:seek}})
  await act(async () => { video.dispatchEvent(new Event('loadedmetadata')) })
  const bar = host.querySelector<HTMLElement>('.dt-vp-scrub')!
  bar.getBoundingClientRect = () => ({left:0,width:100} as DOMRect)
  const pointer = (type:string,x:number) => act(async () => {
    const event = new MouseEvent(type, {clientX:x,bubbles:true})
    Object.defineProperty(event, 'pointerId', {value:1})
    bar.dispatchEvent(event)
  })
  await pointer('pointerdown',10)
  for (const x of [15,30,45,60]) await pointer('pointermove',x)
  expect(seek).not.toHaveBeenCalled()
  expect(bar.getAttribute('aria-valuenow')).toBe('60')
  await pointer('pointerup',75)
  expect(seek).toHaveBeenCalledExactlyOnceWith(75)
  await pointer('pointerdown',12)
  await pointer('pointercancel',0)
  expect(seek).toHaveBeenCalledTimes(1)
})

it('renders themed custom video player with global persisted volume, speed, loop, and direct download instead of native controls', async () => {
  expect(formatVideoTime(0)).toBe('0:00')
  expect(formatVideoTime(75)).toBe('1:15')
  expect(formatVideoTime(3661)).toBe('1:01:01')

  await act(async () => {
    root.render(
      <div>
        <MarkdownText text={'![physics-demo](C:/videos/demo.mp4)\n\n![second-clip](C:/videos/clip2.mp4)'} />
      </div>,
    )
  })
  const players = host.querySelectorAll<HTMLElement>('.dt-vp')
  expect(players).toHaveLength(2)
  const videos = host.querySelectorAll<HTMLVideoElement>('.dt-vp-video')
  expect(videos[0]!.hasAttribute('controls')).toBe(false)
  expect(videos[1]!.hasAttribute('controls')).toBe(false)

  // Direct download link and speed button are immediately accessible without a three-dots menu
  const dl = players[0]!.querySelector<HTMLAnchorElement>('.dt-vp-download')
  expect(dl?.getAttribute('download')).toBe('demo.mp4')

  // Adjust global volume on player 1 -> persists in localStorage and syncs immediately to player 2
  const volSlider = players[0]!.querySelector<HTMLInputElement>('.dt-vp-vol-slider')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(volSlider), 'value')!.set!.call(volSlider, '0.2')
    volSlider.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(readVideoPrefs().volume).toBeCloseTo(0.2, 2)
  expect(window.localStorage.getItem(VIDEO_PREFS_STORAGE_KEY)).toContain('"volume":0.2')
  expect(players[1]!.querySelector('.dt-vp-vol-pct')?.textContent).toBe('20%')

  // Change speed directly via speed popover and verify global persistence + sync
  await act(async () => { players[0]!.querySelector<HTMLButtonElement>('.dt-vp-pill')!.click() })
  const speed2x = [...players[0]!.querySelectorAll<HTMLButtonElement>('.dt-vp-speed-item')].find(b => b.textContent === '2×')!
  await act(async () => { speed2x.click() })
  expect(readVideoPrefs().playbackRate).toBe(2)
  expect(players[1]!.querySelector('.dt-vp-pill')?.textContent).toBe('2×')
})

it('uses instant scroll teleport and clears saved middle reading progress when clicking Jump to latest', async () => {
  window.sessionStorage.clear()
  const scrollToSpy = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: scrollToSpy, configurable: true, writable: true })
  await mount()
  await selectSession('Implementation')
  // Verify initial pin uses instant behavior (never smooth)
  const behaviors = scrollToSpy.mock.calls.map(c => (c[0] as ScrollToOptions | undefined)?.behavior).filter(Boolean)
  expect(behaviors.every(b => b === 'instant')).toBe(true)

  // Simulate saved middle scroll state, then click Jump to latest
  const historyEl = host.querySelector<HTMLDivElement>('.rf-history')!
  Object.defineProperty(historyEl, 'scrollHeight', { value: 2400, configurable: true })
  Object.defineProperty(historyEl, 'clientHeight', { value: 600, configurable: true })
  historyEl.scrollTop = 400
  await tick(150)
  await act(async () => { historyEl.dispatchEvent(new Event('scroll')) })
  const latestBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('回到最新'))!
  expect(latestBtn).toBeTruthy()
  scrollToSpy.mockClear()
  await act(async () => { latestBtn.click() })
  expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }))
  const saved = JSON.parse(window.sessionStorage.getItem('rharness:federation:scroll-v1') || '{}') as Record<string, { follow: boolean }>
  expect(saved[first.id]?.follow).toBe(true)
})

it('declutters Spaces workspace: collapses right drawer by default, ignores legacy v1 drawer flag, hides inactive bootstrap card, and groups secondary actions under overflow menus', async () => {
  window.localStorage.setItem('rharness:federation:nav-v1', JSON.stringify({
    section: 'spaces',
    spaceId: 'sp-clean',
    spaceSidebarOpen: true,
  }))
  index.spaces = [{
    id: 'sp-clean',
    name: 'CleanSpace',
    goal: 'Focus on content',
    cwd: 'D:\example\RHarness',
    participants: [],
    tracks: [{
      id: 'tr-1',
      name: 'Track One',
      goal: 'Ship clean UI',
      executor: { sessionRef: first.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: first.id, name: 'Exec', role: 'executor' },
      auditors: [{ sessionRef: second.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: second.id, name: 'Audit' }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
    }],
    criteria: [{ id: 'c1', text: 'Zero clutter', status: 'pending', source: '用户', updatedAt: 1000 }],
    rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
    phase: 'waiting',
    round: 0,
    createdAt: 1000,
    updatedAt: 1000,
    events: [],
  }]
  await mount()
  expect(host.querySelector('.rf-grid')?.getAttribute('data-audit-open')).toBe('false')
  expect(host.querySelector('.rf-bootstrap-box')).toBeNull()
  expect(host.querySelector('.rf-chat > header button[aria-label="返回列表"]')).toBeTruthy()

  // Space overflow menu exposes secondary actions and reveals backlog on demand
  const spaceMenuBtn = host.querySelector<HTMLButtonElement>('button[aria-label="空间操作"]')!
  await act(async () => { spaceMenuBtn.click() })
  const menuItems = [...host.querySelectorAll<HTMLButtonElement>('.rf-menu-item')].map(b => b.textContent)
  expect(menuItems).toContain('迭代待办')
  expect(menuItems).toContain('删除空间')
  const bootstrapItem = [...host.querySelectorAll<HTMLButtonElement>('.rf-menu-item')].find(b => b.textContent === '迭代待办')!
  await act(async () => { bootstrapItem.click() })
  expect(host.querySelector('.rf-bootstrap-box')).toBeTruthy()

  // Track card overflow menu holds secondary track actions
  const trackMenuBtn = host.querySelector<HTMLButtonElement>('button[aria-label="任务线操作"]')!
  await act(async () => { trackMenuBtn.click() })
  const trackItems = [...host.querySelectorAll<HTMLButtonElement>('.rf-menu-item')].map(b => b.textContent)
  expect(trackItems).toContain('暂停自动审计')
  expect(trackItems).toContain('⏹ 停止执行者')
  expect(trackItems).toContain('编辑任务线')
  expect(trackItems).toContain('拆散任务线')
  // Re-clicking an open ActionMenu button closes it cleanly
  await act(async () => { trackMenuBtn.click() })
  expect(host.querySelector('.rf-menu-popover')).toBeNull()
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="返回列表"]')!.click() })
  expect(window.location.hash).toBe('#federation')
  expect(host.querySelector('.rf-grid')?.getAttribute('data-pane')).toBe('sessions')
})

it('supports renaming sessions via header and context menu, @ conversation references, open-list toggle closing, and refresh persistence', async () => {
  await act(async () => {
    root.render(<>
      <FederationView lang="zh" />
      <GlobalContextMenu lang="zh" />
    </>)
  })
  await selectSession('Implementation')

  // 1. Rename via Chat header edit button
  const renameBtn = host.querySelector<HTMLButtonElement>('button[aria-label="重命名对话"]')!
  await act(async () => { renameBtn.click() })
  await fill('input[aria-label="新对话名称"]', '重构实现会话')
  await click('保存名称')
  expect(bodies('rename')).toEqual([{ id: first.id, title: '重构实现会话' }])

  // 1b. Rename via right-click context menu on session row
  const row = [...host.querySelectorAll<HTMLButtonElement>('.rf-session')].find(el => el.textContent?.includes('Reviewer'))!
  await act(async () => {
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }))
  })
  const ctxRename = [...document.querySelectorAll<HTMLButtonElement>('.dt-ctx-item')].find(b => b.textContent?.includes('重命名对话'))!
  expect(ctxRename).toBeTruthy()
  await act(async () => { ctxRename.click() })
  expect(document.querySelector<HTMLInputElement>('input[aria-label="新对话名称"]')?.value).toBe('Reviewer')
  await click('取消')

  // 2. Search toggle closes even when query text is non-empty
  const searchToggle = host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话内容"]')!
  await act(async () => { searchToggle.click() })
  await fill('input[aria-label="搜索对话内容"]', 'Message')
  expect(host.querySelector('.rf-history-search-bar')).toBeTruthy()
  await act(async () => { searchToggle.click() })
  expect(host.querySelector('.rf-history-search-bar')).toBeNull()

  // 3. Inline @ mention attaches reference chip, strips @query, and persists draft + mode + refs across reload
  await fill('.rf-compose textarea', '参考一下 @rev')
  expect(host.querySelector('.rf-mention-popover')).toBeTruthy()
  const refOpt = [...host.querySelectorAll<HTMLButtonElement>('.rf-mention-item')].find(b => b.textContent?.includes('Reviewer'))!
  await act(async () => { refOpt.click() })
  expect(host.querySelector('.rf-mention-popover')).toBeNull()
  expect(host.querySelector('.rf-ref-chip')?.textContent).toContain('Reviewer')
  expect(reply().value.trim()).toBe('参考一下')
  await click('排队')

  // 3b. @ 引用 button opens dedicated SessionPickerModal (multi-select with timestamps, search, sort) and closes cleanly
  const mentionBtn = host.querySelector<HTMLButtonElement>('button[aria-label="引用其他对话"]')!
  await act(async () => { mentionBtn.click() })
  expect(document.querySelector('.rf-sp-modal')).toBeTruthy()
  expect(document.querySelector('.rf-sp-times')?.textContent).toContain('创建：')
  expect(document.querySelector('.rf-sp-times')?.textContent).toContain('最近修改：')
  await act(async () => { mentionBtn.click() })
  expect(document.querySelector('.rf-sp-modal')).toBeNull()

  // 4. Simulate F5 refresh (unmount + remount without shared memory) -> draft, mode, and @ refs survive
  await act(async () => { root.unmount() })
  root = createRoot(host)
  await mount('zh')
  expect(reply().value.trim()).toBe('参考一下')
  expect(host.querySelector('.rf-ref-chip')?.textContent).toContain('Reviewer')
  expect(button('排队').getAttribute('aria-selected')).toBe('true')

  // Send includes references and clears draft + chips
  await click('发送')
  expect(bodies('send')[0]).toMatchObject({
    id: first.id,
    text: '参考一下',
    mode: 'queue',
    references: [second.id],
  })
  expect(reply().value).toBe('')
  expect(host.querySelector('.rf-ref-chip')).toBeNull()
})

it('inserts only the selected working directory, without a reference or transcript request', async () => {
  const cwd = 'D:\\work tree\\商品 2'
  index.sessions = [first, {...second, cwd, deviceName:'Remote'}, {id:'missing',title:'No folder',running:false}]
  await mount()
  await selectSession(first.title)
  const calls = transport.mock.calls.length
  await fill('.rf-compose textarea','检查 @rev')
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-mention-popover .rf-path-only')!.click() })
  await tick(20)
  expect(reply().value).toBe('检查 '+cwd)
  expect(host.querySelector('.rf-ref-chip')).toBeNull()
  await fill('.rf-compose textarea','定位 HERE 后继续')
  reply().setSelectionRange(3,7)
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="引用其他对话"]')!.click() })
  expect(document.querySelector('.rf-sp-modal .rf-path-only:disabled')?.textContent).toBe('无路径')
  await act(async () => { document.querySelector<HTMLButtonElement>('.rf-sp-modal .rf-path-only[aria-label*="Remote"]')!.click() })
  await tick(20)
  expect(reply().value).toBe('定位 '+cwd+' 后继续')
  expect(reply().selectionStart).toBe(3+cwd.length)
  expect(transport.mock.calls.length).toBe(calls)
  await click('发送')
  const [sent] = bodies('send')
  expect(sent.text).toBe('定位 '+cwd+' 后继续')
  expect(sent).not.toHaveProperty('references')
  expect(sent).not.toHaveProperty('attachments')
})

it('can replace a full reference with a path and use the path shortcut even with five attached chats', async () => {
  index.sessions=[first, ...Array.from({length:6},(_,i)=>({...second,id:'q'+i,title:'Review'+i,cwd:'/repo/'+i}))]
  await mount()
  await selectSession(first.title)
  for(let i=0;i<5;i++) {
    await fill('.rf-compose textarea','@Review'+i)
    await act(async () => { host.querySelector<HTMLButtonElement>('.rf-mention-item')!.click() })
  }
  await fill('.rf-compose textarea','@Review5')
  expect(host.querySelector<HTMLButtonElement>('.rf-mention-item')!.disabled).toBe(true)
  await act(async () => { reply().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',altKey:true,bubbles:true,cancelable:true})) })
  await tick(20)
  expect(reply().value).toBe('/repo/5')
  await fill('.rf-compose textarea','/repo/5 ')
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-ref-chip .rf-path-only')!.click() })
  expect(reply().value).toBe('/repo/5 /repo/0')
  expect(bodies('send')).toHaveLength(0)
  await click('发送')
  expect(bodies('send')[0]?.references).toEqual(['q1','q2','q3','q4'])
})

it('opens dedicated SessionPickerModal with filtering, sorting by created/updated time, and multi-select confirmation', async () => {
  const older = {
    id: 'old-dsh', runtime: 'dsh' as const, deviceId: 'dev1', deviceName: 'Desktop-A',
    title: 'Alpha Old', cwd: 'D:\example\alpha', running: false,
    createdAt: Date.parse('2026-12-01T08:00:00Z'), updatedAt: Date.parse('2026-12-02T09:00:00Z'),
  }
  const newer = {
    id: 'new-codex', runtime: 'codex' as const, deviceId: 'dev2', deviceName: 'hub',
    title: 'Zeta New', cwd: 'C:\\example\\RHarness', running: false,
    createdAt: Date.parse('2026-12-20T10:00:00Z'), updatedAt: Date.parse('2026-12-25T12:00:00Z'),
  }
  index = {
    url: 'http://localhost:3080',
    devices: [
      { deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true },
      { deviceId: 'dev2', deviceName: 'hub', online: true, local: false },
    ],
    sessions: [first, older, newer],
    bindings: [],
  }
  await mount('zh')
  await selectSession('Implementation')
  const mentionBtn = host.querySelector<HTMLButtonElement>('button[aria-label="引用其他对话"]')!
  await act(async () => { mentionBtn.click() })

  const modal = document.querySelector('.rf-sp-modal')!
  expect(modal).toBeTruthy()
  // Sort oldest created first via custom SelectMenu
  const sortTrig = modal.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="排序方式"]')!
  await act(async () => { sortTrig.click() })
  const oldestOpt = [...modal.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="排序方式"] [role="option"]')].find(o => o.textContent?.includes('最早优先'))!
  await act(async () => { oldestOpt.click() })
  const orderedTitles = [...modal.querySelectorAll('.rf-sp-title')].map(el => el.textContent)
  expect(orderedTitles[0]).toBe('Alpha Old')

  await act(async () => { sortTrig.click() })
  const projectOpt = [...modal.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="排序方式"] [role="option"]')]
    .find(o => o.textContent?.includes('项目 Z'))!
  await act(async () => { projectOpt.click() })
  expect([...modal.querySelectorAll('.rf-sp-title')].map(el=>el.textContent)).toEqual(['Zeta New','Alpha Old'])

  // Filter by runtime pill (Codex)
  const codexPill = [...modal.querySelectorAll<HTMLButtonElement>('.rf-sp-pill')].find(b => b.textContent?.includes('Codex'))!
  await act(async () => { codexPill.click() })
  expect([...modal.querySelectorAll('.rf-sp-title')].map(el => el.textContent)).toEqual(['Zeta New'])
  expect(modal.querySelector('.rf-sp-times')?.textContent).toContain('2026/12/20')
  expect(modal.querySelector('.rf-sp-times')?.textContent).toContain('2026/12/25')

  // Select and confirm multi-select reference chip
  await act(async () => { modal.querySelector<HTMLButtonElement>('.rf-sp-item')!.click() })
  const confirmBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('确认引用 (1)'))!
  await act(async () => { confirmBtn.click() })
  expect(document.querySelector('.rf-sp-modal')).toBeNull()
  expect(host.querySelector('.rf-ref-chip')?.textContent).toContain('Zeta New')
})

it('scopes bootstrap badges and worktree enforcement to the selected track, keeping chat imports open', async () => {
  window.localStorage.setItem('rharness:federation:nav-v1', JSON.stringify({
    section: 'spaces',
    spaceId: 'sp-bs',
  }))
  index.spaces = [
    {
      id: 'sp-bs',
      name: 'RHarness',
      goal: 'Self-bootstrap C# migration',
      cwd: 'D:\example\RHarness',
      participants: [],
    tracks: [{
      id: 'tr-1',
      name: 'Track One',
      goal: 'Ship clean UI',
      executor: { sessionRef: first.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: first.id, name: 'Exec', role: 'executor' },
      auditors: [{ sessionRef: second.id, deviceId: 'local', deviceName: 'Local', runtime: 'dsh', nativeSessionId: second.id, name: 'Audit' }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      iterationConfig: {
        enabled: true,
        autoDispatchNext: true,
        maxIterations: 5,
        completedIterations: 0,
        previewPort: 4319,
        requireVisualQa: true,
      },
    }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    },
    {
      id: 'sp-normal',
      name: 'NormalSpace',
      goal: 'Regular work',
      cwd: 'D:\example\Other',
      participants: [],
      tracks: [],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    },
  ]
  await mount('zh')

  const normalRow = host.querySelector<HTMLElement>('.rf-session[data-ctx-space-id="sp-normal"]')!
  expect(host.querySelector('.rf-chat > header')?.textContent).not.toContain('自举')
  expect(host.querySelector('.rf-track-card [data-bootstrap]')?.textContent).toContain('自举')
  expect(host.querySelector('button[aria-label="添加对话到 RHarness"]')).toBeTruthy()
  const addBtn = [...host.querySelectorAll<HTMLButtonElement>('.rf-chat > header button')].find(b => b.textContent?.includes('新增任务线'))!
  await act(async () => { addBtn.click() })
  const bsModal = document.querySelector('.rf-dialog')!
  expect(bsModal.textContent).not.toContain('自举模式强制')
  await act(async () => { bsModal.querySelector<HTMLButtonElement>('[aria-label="bs-enabled"]')!.click() })
  expect(bsModal.textContent).toContain('🔒 隔离 Git Worktree（自举模式强制）')
  expect(bsModal.textContent).toContain('🌿 自动建 Worktree 并加入任务线')
  const closeBtn = bsModal.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!
  await act(async () => { closeBtn.click() })

  // Switch to normal space and verify Add Track keeps optional directory UX
  await act(async () => { normalRow.click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-chat > header .rf-menu-trigger')!.click() })
  await click('高级 · 新增任务线')
  const normalModal = document.querySelector('.rf-dialog')!
  expect(normalModal.textContent).not.toContain('自举模式强制')
  expect(normalModal.textContent).toContain('工作目录（可选')
})

it('toggles SelectMenu cleanly in CreateSession (target device) and surfaces cross-device worktree errors inline in TrackEditorModal', async () => {
  const localDev = { deviceId: 'dev-local', deviceName: 'Desktop-A', online: true, local: true }
  const clawDev = { deviceId: 'dev-claw', deviceName: 'hub', online: true, local: false }
  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev-local',
    devices: [localDev, clawDev],
    runtimes: [
      { deviceId: 'dev-local', deviceName: 'Desktop-A', runtime: 'dsh', label: 'DSH', available: true, sessionCount: 1, capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true } },
    ],
    sessions: [{ ...first, deviceId: 'dev-local', deviceName: 'Desktop-A' }],
    bindings: [],
    spaces: [{
      id: 'sp-err',
      name: 'RHarness',
      goal: 'Self-bootstrap',
      cwd: 'D:\example\RHarness',
      participants: [],
      tracks: [],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    }],
  }
  const spaceActionCalls: Array<Record<string, unknown>> = []
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'models')) return Response.json({ models: [] })
    if (url === server + 'space-action') {
      const payload = JSON.parse(String(req?.body ?? '{}')) as Record<string, unknown>
      spaceActionCalls.push(payload)
      if (payload.action === 'create_worktree') {
        return Response.json({ error: '设备「hub」上不存在目录：D:\example\RHarness' }, { status: 400 })
      }
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  })

  await mount('zh')
  // 1. Target device SelectMenu in CreateSession opens & closes cleanly on re-click / outside click
  await click('新建会话')
  const createDlg = document.querySelector('.rf-dialog')!
  expect(createDlg.querySelectorAll('select')).toHaveLength(0)
  const devTrig = createDlg.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="目标设备"]')!
  await act(async () => { devTrig.click() })
  expect(createDlg.querySelector('[role="listbox"][aria-label="目标设备"]')).toBeTruthy()
  await act(async () => { devTrig.click() })
  expect(createDlg.querySelector('[role="listbox"][aria-label="目标设备"]')).toBeNull()
  // Clicking the field label text does not re-open the dropdown
  const devLabel = createDlg.querySelector<HTMLElement>('.rf-field > span')!
  await act(async () => { devLabel.click() })
  expect(createDlg.querySelector('[role="listbox"][aria-label="目标设备"]')).toBeNull()
  // Outside click closes it too
  await act(async () => { devTrig.click() })
  expect(createDlg.querySelector('[role="listbox"][aria-label="目标设备"]')).toBeTruthy()
  await act(async () => { createDlg.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(createDlg.querySelector('[role="listbox"][aria-label="目标设备"]')).toBeNull()
  await act(async () => { createDlg.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click() })

  // 2. TrackEditorModal sends deviceId on create_worktree and renders error inline inside .rf-bootstrap-guard
  await openGroup()
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-chat > header .rf-menu-trigger')!.click() })
  await click('高级 · 新增任务线')
  const trackDlg = document.querySelector('.rf-dialog')!
  await act(async () => { trackDlg.querySelector<HTMLButtonElement>('[aria-label="bs-enabled"]')!.click() })
  const wtDevTrig = trackDlg.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Worktree 目标设备"]')!
  await act(async () => { wtDevTrig.click() })
  const clawOpt = [...trackDlg.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="Worktree 目标设备"] [role="option"]')].find(o => o.textContent?.includes('hub'))!
  await act(async () => { clawOpt.click() })
  const wtBtn = [...trackDlg.querySelectorAll<HTMLButtonElement>('.rf-bootstrap-guard button')].find(b => b.textContent?.includes('立即创建隔离 Worktree'))!
  await act(async () => { wtBtn.click() })
  expect(spaceActionCalls.at(-1)).toMatchObject({ action: 'create_worktree', deviceId: 'dev-claw', cwd: 'D:\example\RHarness' })
  const guardAlert = trackDlg.querySelector('.rf-bootstrap-guard [role="alert"]')
  expect(guardAlert?.textContent).toContain('设备「hub」上不存在目录')
})

it('shows delete-empty button and context menu item only for empty drafts/sessions and sends POST delete-empty', async () => {
  const emptySession = { id: 'empty-1', title: 'Empty Draft', running: false, empty: true, runtime: 'antigravity' as const }
  index = { url: 'http://localhost:3080', sessions: [first, emptySession], bindings: [] }
  const deletedIds: string[] = []
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url === server + 'view?id=' + encodeURIComponent(first.id)) return Response.json(view())
    if (url === server + 'view?id=' + encodeURIComponent(emptySession.id)) {
      return Response.json({ ...emptySession, cursor: 0, live: '', pending: [], messages: [] })
    }
    if (url === server + 'delete-empty') {
      const payload = JSON.parse(String(req?.body ?? '{}')) as { id: string }
      deletedIds.push(payload.id)
      index = { ...index, sessions: index.sessions.filter(s => s.id !== payload.id) }
      return Response.json({ ok: true, id: payload.id })
    }
    return Response.json({ ok: true })
  })

  await act(async () => {
    root.render(<>
      <FederationView lang="zh" />
      <GlobalContextMenu lang="zh" />
    </>)
  })

  // Non-empty opened session hides trash button and context menu item
  await selectSession('Implementation')
  expect(host.querySelector('button[aria-label="删除空草稿"]')).toBeNull()
  const nonEmptyRow = [...host.querySelectorAll<HTMLElement>('.rf-session')].find(el => el.textContent?.includes('Implementation'))!
  await act(async () => { nonEmptyRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })) })
  expect(document.body.textContent).not.toContain('删除空对话')
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })

  // Empty session shows context menu item and header trash button
  const emptyRow = [...host.querySelectorAll<HTMLElement>('.rf-session')].find(el => el.textContent?.includes('Empty Draft'))!
  await act(async () => { emptyRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 })) })
  expect(document.body.textContent).toContain('删除空对话')
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })

  await selectSession('Empty Draft')
  const delBtn = host.querySelector<HTMLButtonElement>('button[aria-label="删除空草稿"]')!
  expect(delBtn).toBeTruthy()
  await act(async () => { delBtn.click() })
  expect(deletedIds).toEqual(['empty-1'])
  expect(host.querySelector('.rf-chat > header')).toBeNull()
})

it('resolves promoted Antigravity draft aliases and live DSH titles in track cards and Edit Track modal', async () => {
  const execRef = 'dev1:dsh:session-10000000-0000-4000-8000-000000000005'
  const oldAgyRef = 'dev1:antigravity:agy-10000000-0000-4000-8000-000000000006'
  const newAgyRef = 'dev1:antigravity:10000000-0000-4000-8000-000000000007'
  window.localStorage.setItem('rharness:federation:nav-v2', JSON.stringify({
    section: 'spaces',
    spaceId: 'sp-alias',
  }))
  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev1',
    devices: [{ deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true }],
    sessions: [
      { id: execRef, runtime: 'dsh', deviceId: 'dev1', deviceName: 'Desktop-A', title: 'RHarness · 模块重构 · 执行者', running: false },
      { id: newAgyRef, aliases: [oldAgyRef], runtime: 'antigravity', deviceId: 'dev1', deviceName: 'Desktop-A', title: 'RHarness · 模块重构 · 审计员', running: false },
    ],
    bindings: [],
    spaces: [{
      id: 'sp-alias',
      name: 'RHarness',
      goal: 'Self-bootstrap',
      cwd: 'D:\example\RHarness',
      participants: [],
      tracks: [{
        id: 'tr-alias',
        name: '模块重构',
        goal: 'Refactor demo module',
        cwd: 'D:\example\RHarness\\.rharness-worktrees\\c',
        executor: {
          sessionRef: execRef,
          deviceId: 'dev1',
          deviceName: 'Desktop-A',
          runtime: 'dsh',
          nativeSessionId: 'session-10000000-0000-4000-8000-000000000005',
          name: 'DSH · session-',
          role: 'executor',
        },
        auditors: [{
          sessionRef: oldAgyRef,
          deviceId: 'dev1',
          deviceName: 'Desktop-A',
          runtime: 'antigravity',
          nativeSessionId: 'agy-10000000-0000-4000-8000-000000000006',
          name: 'RHarness · 模块重构 · 审计员',
        }],
        criteria: [],
        rules: { autoReview: true, maxReworks: 5, syncRequirements: true, askOnConflict: true },
        phase: 'waiting',
        round: 0,
        createdAt: 1000,
        updatedAt: 1000,
      }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 5, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    }],
  }

  await mount('zh')
  // Track card replaces truncated placeholder "DSH · session-" with live title
  const trackCard = host.querySelector('.rf-track-card')!
  expect(trackCard.textContent).toContain('RHarness · 模块重构 · 执行者')
  expect(trackCard.textContent).not.toContain('DSH · session-')

  // Edit Track modal resolves the old agy-* ref via alias to the friendly Antigravity name (never raw hex string)
  await act(async () => { trackCard.querySelector<HTMLButtonElement>('.rf-menu-trigger')!.click() })
  const editItem = [...host.querySelectorAll<HTMLButtonElement>('.rf-menu-item')].find(b => b.textContent?.includes('编辑任务线'))!
  await act(async () => { editItem.click() })
  const dlg = document.querySelector('.rf-dialog')!
  const audField = dlg.querySelector<HTMLButtonElement>('button[aria-label="auditor-session-0"]')!
  expect(dlg.textContent).toContain('自动审计与返工控制')
  expect(audField.textContent).toContain('Antigravity')
  expect(audField.textContent).toContain('RHarness · 模块重构 · 审计员')
  expect(audField.textContent).not.toContain('agy-60b38ad1')
})

it('supports cross-node ResourcePickerModal thumbnails/upload, RichGoalEditor toolbar/preview, and chat composer attachments', async () => {
  const shotPath = 'D:\\media\\shot.png'
  const clipPath = 'D:\\media\\clip.mp4'
  const sentPayloads: Array<Record<string, unknown>> = []
  let uploadedCount = 0

  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev1',
    devices: [
      { deviceId: 'dev1', deviceName: 'Desktop-A', online: true, local: true },
      { deviceId: 'dev2', deviceName: 'hub', online: true, local: false },
    ],
    sessions: [first, second],
    bindings: [],
    spaces: [{
      id: 'sp-rich',
      name: 'RichSpace',
      goal: 'Rich Markdown goal',
      cwd: 'D:\\media',
      participants: [],
      tracks: [{
        id: 'tr-rich',
        name: 'MediaTrack',
        goal: 'Check ![shot.png](<D:\\media\\shot.png>)',
        cwd: 'D:\\media',
        executor: {
          sessionRef: first.id,
          deviceId: 'dev1',
          deviceName: 'Desktop-A',
          runtime: 'dsh',
          nativeSessionId: first.id,
          name: first.title,
          role: 'executor',
        },
        auditors: [],
        criteria: [],
        rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
        phase: 'waiting',
        round: 0,
        createdAt: 1000,
        updatedAt: 1000,
      }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    }],
  }

  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?id=')) return Response.json(view())
    if (url.startsWith(server + 'fs/list')) {
      return Response.json({
        deviceId: 'dev1',
        deviceName: 'Desktop-A',
        platform: 'win32',
        path: 'D:\\media',
        parent: 'D:\\',
        roots: ['D:\\'],
        quickPaths: [],
        entries: [{ name: 'sub', path: 'D:\\media\\sub' }],
        files: [
          { name: 'shot.png', path: shotPath, kind: 'image', size: 2048, mtimeMs: Date.now(), ext: '.png' },
          { name: 'clip.mp4', path: clipPath, kind: 'video', size: 40960, mtimeMs: Date.now(), ext: '.mp4' },
        ],
      })
    }
    if (url.startsWith(server + 'fs/upload')) {
      uploadedCount++
      return Response.json({
        ok: true,
        path: 'D:\\uploads\\phone.jpg',
        name: 'phone.jpg',
        kind: 'image',
        size: 1024,
        deviceId: 'dev1',
        deviceName: 'Desktop-A',
      })
    }
    if (url === server + 'send') {
      sentPayloads.push(JSON.parse(String(req?.body ?? '{}')) as Record<string, unknown>)
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  })

  await mount('zh')
  // 1. Chat composer attaches image/video via ResourcePickerModal and sends with attachments
  await selectSession('Implementation')
  const filesBtn = host.querySelector<HTMLButtonElement>('button[aria-label="添加图片/视频/文件资源"]')!
  await act(async () => { filesBtn.click() })
  const resModal = document.querySelector('.rf-res-modal')!
  expect(resModal).toBeTruthy()
  expect(resModal.querySelectorAll('.rf-res-card')).toHaveLength(2)
  expect(resModal.querySelector('.rf-res-thumb img')?.getAttribute('src')).toContain('/orchestrator/standalone/markdown/asset')
  expect(resModal.querySelector('.rf-res-thumb video')).toBeTruthy()

  // Filter videos only
  const videoTab = [...resModal.querySelectorAll<HTMLButtonElement>('.rf-sp-pill')].find(b => b.textContent?.includes('视频'))!
  await act(async () => { videoTab.click() })
  expect(resModal.querySelectorAll('.rf-res-card')).toHaveLength(1)
  await act(async () => { resModal.querySelector<HTMLButtonElement>('.rf-res-card')!.click() })

  // Upload a simulated Android/mobile file
  const uploadInput = resModal.querySelector<HTMLInputElement>('input[type="file"]')!
  const mobileFile = new File([new Uint8Array([1, 2, 3])], 'phone.jpg', { type: 'image/jpeg' })
  await act(async () => {
    Object.defineProperty(uploadInput, 'files', { value: [mobileFile], configurable: true })
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(uploadedCount).toBe(1)

  // Confirm 2 selected attachments
  const attachBtn = [...resModal.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('确认添加 (2)'))!
  await act(async () => { attachBtn.click() })
  expect(host.querySelectorAll('.rf-attach-chip')).toHaveLength(2)

  // Send with attachments only (empty text allowed)
  const sendBtn = [...host.querySelectorAll<HTMLButtonElement>('.rf-compose button[type="submit"]')][0]!
  expect(sendBtn.disabled).toBe(false)
  await act(async () => { sendBtn.click() })
  expect(sentPayloads).toHaveLength(1)
  expect((sentPayloads[0]!.attachments as Array<{ name: string }>).map(a => a.name)).toEqual(['clip.mp4', 'phone.jpg'])

  // 2. Track card renders Markdown images inside sub-goal, and TrackEditorModal provides RichGoalEditor
  await openGroup()
  const trackCard = host.querySelector('.rf-track-card')!
  expect(trackCard.querySelector('.rf-goal-md img')).toBeTruthy()

  await act(async () => { trackCard.querySelector<HTMLButtonElement>('.rf-menu-trigger')!.click() })
  const editItem = [...host.querySelectorAll<HTMLButtonElement>('.rf-menu-item')].find(b => b.textContent?.includes('编辑任务线'))!
  await act(async () => { editItem.click() })
  const editDlg = document.querySelector('.rf-dialog')!
  expect(editDlg.querySelector('.rf-rich-toolbar')?.textContent).toContain('@ 引用对话')
  expect(editDlg.querySelector('.rf-rich-toolbar')?.textContent).toContain('节点资源')
  const previewBtn = [...editDlg.querySelectorAll<HTMLButtonElement>('.rf-rich-toolbar button')].find(b => b.textContent?.includes('预览'))!
  await act(async () => { previewBtn.click() })
  expect(editDlg.querySelector('.rf-rich-preview img')).toBeTruthy()
})

it('shows 删除空对话 for unopened idle sessions, renders NativeGoalBanner with round/steps, and shows 🔍 阶段抽检 when track executor is running', async () => {
  const runningExec = { id: 'exec-run', title: 'Running Exec', running: true, runtime: 'dsh' as const }
  const unopenedIdle = { id: 'idle-unknown', title: 'Unopened DSH', running: false, runtime: 'dsh' as const }
  index = {
    url: 'http://localhost:3080',
    sessions: [runningExec, unopenedIdle],
    bindings: [],
    spaces: [{
      id: 'sp-run',
      name: 'RunSpace',
      goal: 'Goal',
      cwd: 'D:\example\RHarness',
      participants: [],
      tracks: [{
        id: 'tr-run',
        name: 'ActiveTrack',
        goal: 'Migrate TS',
        executor: {
          sessionRef: runningExec.id,
          deviceId: 'dev1',
          deviceName: 'Local',
          runtime: 'dsh',
          nativeSessionId: runningExec.id,
          name: runningExec.title,
          role: 'executor',
        },
        auditors: [],
        criteria: [],
        rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
        phase: 'waiting',
        round: 0,
        createdAt: 1000,
        updatedAt: 1000,
      }],
      criteria: [],
      rules: { autoReview: true, maxReworks: 2, syncRequirements: true, askOnConflict: true },
      phase: 'waiting',
      round: 0,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
    }],
  }
  transport.mockImplementation(async url => {
    if (url === server + 'index') return Response.json(index)
    if (url === server + 'view?id=' + encodeURIComponent(runningExec.id)) {
      return Response.json({
        ...runningExec,
        cursor: 1,
        live: '',
        pending: [],
        messages: [{ seq: 1, role: 'user', text: 'Go', at: 1000, turn: 1 }],
        goal: {
          objective: '将全部 TS 迁移为 C#',
          phase: 'active',
          round: 6,
          maxRounds: 80,
          source: 'DSH',
          steps: [
            { label: '核心模型', status: 'done' },
            { label: '来源接口', status: 'in_progress' },
          ],
        },
      })
    }
    return Response.json({ ok: true })
  })

  await act(async () => {
    root.render(<>
      <FederationView lang="zh" />
      <GlobalContextMenu lang="zh" />
    </>)
  })

  // Unopened idle DSH session (empty === undefined) shows 删除空对话 in right-click menu
  const idleRow = [...host.querySelectorAll<HTMLElement>('.rf-session')].find(el => el.textContent?.includes('Unopened DSH'))!
  await act(async () => { idleRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })) })
  expect(document.body.textContent).toContain('删除空对话')
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })

  // Running session hides 删除空对话 and renders NativeGoalBanner
  const runRow = [...host.querySelectorAll<HTMLElement>('.rf-session')].find(el => el.textContent?.includes('Running Exec'))!
  await act(async () => { runRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })) })
  expect(document.body.textContent).not.toContain('删除空对话')
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })

  await selectSession('Running Exec')
  const banner = host.querySelector('.rf-goal-banner')!
  expect(banner).toBeTruthy()
  expect(banner.textContent).toContain('DSH 任务目标')
  expect(banner.textContent).toContain('第 6 / 80 轮')
  expect(banner.textContent).toContain('1/2')
  await act(async () => { banner.querySelector<HTMLButtonElement>('.rf-goal-banner-head')!.click() })
  expect(banner.querySelectorAll('.rf-goal-step')).toHaveLength(2)

  // Space track card shows 🔍 阶段抽检 when executor is running
  await openGroup()
  expect(host.querySelector('.rf-track-card')?.textContent).toContain('🔍 阶段抽检')
})

it('shows the native permission picker without a model list, requires Apply, and reloads the current chat', async () => {
  const chat = { ...first, runtime: 'antigravity' as const, id: 'dev:antigravity:one' }
  index.sessions = [chat]
  let permissions = { runtime: 'antigravity', agyMode: 'auto', agySandbox: true }
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) return Response.json({ ...view(), ...chat, permissions })
    if (url === server + 'set-permissions') permissions = JSON.parse(String(req.body)).permissions
    return Response.json({ ok: true })
  })
  await mount()
  await selectSession(chat.title)
  const control = () => host.querySelector<HTMLButtonElement>('.rf-compose-controls [aria-label="会话权限"]')!
  expect(control().textContent).toContain('auto')
  await act(async () => { control().click() })
  await act(async () => { document.querySelector<HTMLButtonElement>('[role=combobox][aria-label="antigravity-mode"]')!.click() })
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role=option]')].find(b => b.textContent?.includes('Turbo'))!.click() })
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('下一轮')
  expect(bodies('set-permissions')).toHaveLength(0)
  await click('应用权限')
  expect(bodies('set-permissions')).toEqual([{ id: chat.id, permissions: { runtime: 'antigravity', agyMode: 'turbo', agySandbox: true } }])
  expect(bodies('send')).toHaveLength(0)
  expect(control().textContent).toContain('Turbo')
})

it('clears search, displays attached images and original numbering, and edits a Codex goal directly', async () => {
  const s = {...first, runtime:'codex' as const, deviceName:'Peer', deviceId:'dev1'}
  index = {...index, sessions:[s]}
  transport.mockImplementation(async url => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'view?')) return Response.json({
      ...view(), ...s, goalEditSupported:true, goalControlSupported:true,
      goal:{id:'g',objective:'Old',phase:'blocked',autonomous:true,source:'Codex'},
      messages:[
        {seq:1,role:'user',text:'3. A\n4. B',images:['C:/Temp/shot.png'],at:1000,turn:1},
        {seq:2,role:'assistant',text:'Done',progress:'Visible summary',at:2000,turn:1},
      ],
    })
    if (url.startsWith(server + 'models')) return Response.json({models:[]})
    return Response.json({ok:true})
  })
  await mount()
  const clear = () => host.querySelector<HTMLButtonElement>('.rf-session-search button')
  expect(clear()).toBeNull()
  await fill('.rf-session-search input', 'zzz')
  await act(async () => { clear()!.click() })
  expect(clear()).toBeNull()
  expect(document.activeElement).toBe(host.querySelector('.rf-session-search input'))
  await selectSession('Implementation')
  expect(host.querySelector<HTMLOListElement>('article ol')?.start).toBe(3)
  expect(host.querySelector('article img')?.getAttribute('src')).toContain('node=Peer')
  expect(host.querySelector('article .rf-progress')?.textContent).toContain('Visible summary')
  expect(host.querySelector('.rf-goal-banner .rf-goal-edit')?.textContent).toBe('修改目标')
  await click('修改目标')
  await fill('.rf-dialog textarea', 'New')
  await click('保存目标')
  expect(bodies('set-goal')).toEqual([{id:s.id, edit:{objective:'New',expected:{id:'g',objective:'Old'}}}])
  expect(bodies('send')).toHaveLength(0)
})

it('renders model/effort SelectMenus, DSH 智能体团队协作 toggle with disable confirmation, and goal pause/resume controls', async () => {
  const s = { id: 'dsh-ctl', title: 'DSH Control', running: false, runtime: 'dsh' as const, deviceId: 'dev1', model: 'deepseek-flash' }
  index = {
    url: 'http://localhost:3080',
    localDeviceId: 'dev1',
    devices: [{ deviceId: 'dev1', deviceName: 'Local', online: true, local: true }],
    sessions: [s],
    bindings: [],
  }
  let teamMode = false
  let goalPhase: 'active' | 'paused' = 'active'
  const posted: Array<{ url: string; body: Record<string, unknown> }> = []
  transport.mockImplementation(async (url, req) => {
    if (url === server + 'index') return Response.json(index)
    if (url.startsWith(server + 'models')) {
      return Response.json({
        models: [
          { provider: 'deepseek-account', id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: ['low', 'high'] },
          { provider: 'deepseek-account', id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: ['medium', 'high', 'xhigh'] },
        ],
      })
    }
    if (url === server + 'view?id=' + encodeURIComponent(s.id)) {
      return Response.json({
        ...s,
        provider: 'deepseek-account',
        effort: 'low',
        teamMode,
        cursor: 1,
        live: '',
        pending: [],
        messages: [{ seq: 1, role: 'user', text: 'Go', at: 1000, turn: 1 }],
        goal: { id: 'g-1', objective: 'Long task', phase: goalPhase, round: 2, maxRounds: 10, source: 'DSH' },
      })
    }
    if (url === server + 'set-model' || url === server + 'set-team-mode' || url === server + 'goal-action') {
      const body = JSON.parse(String(req?.body ?? '{}')) as Record<string, unknown>
      posted.push({ url: url.slice(server.length), body })
      if (url === server + 'set-team-mode') teamMode = Boolean(body.enabled)
      if (url === server + 'goal-action') goalPhase = body.action === 'pause' ? 'paused' : 'active'
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  })

  await mount('zh')
  await selectSession('DSH Control')

  // 1. Pause goal directly from NativeGoalBanner
  const pauseGoalBtn = [...host.querySelectorAll<HTMLButtonElement>('.rf-goal-banner-actions button')].find(b => b.textContent?.includes('暂停目标'))!
  await act(async () => { pauseGoalBtn.click() })
  expect(posted.at(-1)).toEqual({ url: 'goal-action', body: { id: 'dsh-ctl', action: 'pause' } })

  // 2. Model & reasoning effort SelectMenus next to 智能体团队协作 button
  const controls = host.querySelector('.rf-compose-controls')!
  expect(controls.textContent).toContain('智能体团队协作')
  const modelTrig = controls.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="切换模型"]')!
  await act(async () => { modelTrig.click() })
  const proOpt = [...controls.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="切换模型"] [role="option"]')].find(o => o.textContent?.includes('V4 Pro'))!
  await act(async () => { proOpt.click() })
  expect(posted.at(-1)).toEqual({ url: 'set-model', body: { id: 'dsh-ctl', provider: 'deepseek-account', model: 'deepseek-v4-pro' } })

  const effortTrig = controls.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="推理等级"]')!
  await act(async () => { effortTrig.click() })
  const highOpt = [...controls.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="推理等级"] [role="option"]')].find(o => o.textContent?.includes('high'))!
  await act(async () => { highOpt.click() })
  expect(posted.at(-1)).toEqual({ url: 'set-model', body: { id: 'dsh-ctl', provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' } })

  // 3. Toggle 智能体团队协作 ON immediately, and OFF shows confirmation modal first
  const teamBtn = controls.querySelector<HTMLButtonElement>('.rf-team-toggle')!
  await act(async () => { teamBtn.click() })
  expect(posted.at(-1)).toEqual({ url: 'set-team-mode', body: { id: 'dsh-ctl', enabled: true } })

  await act(async () => { teamBtn.click() })
  const confirmDlg = document.querySelector('.rf-dialog')!
  expect(confirmDlg.textContent).toContain('确认关闭智能体团队协作？')
  const confirmOff = [...confirmDlg.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('确认关闭'))!
  await act(async () => { confirmOff.click() })
  expect(posted.at(-1)).toEqual({ url: 'set-team-mode', body: { id: 'dsh-ctl', enabled: false } })
})

it('opens the archive on demand, previews embedded HTML and jumps back to the original prompt', async () => {
  window.sessionStorage.clear()
  const all: NativeView = {...view(), messages:Array.from({length:80},(_, i) => ({
    role:'user', seq:i+1, at:1000+i, turn:i+1, text:i === 0 ? '```html\n<h1>Result</h1><script>bad()</script>\n```' : 'message '+i,
  }))}
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server+'view?')) return Response.json(historyPage(all,{mode:'latest'}))
    if (url === server+'history') return Response.json(historyPage(all, JSON.parse(String(req.body)).page))
    return prior(url,req)
  })
  await mount()
  await selectSession(first.title)
  expect(bodies('history')).toHaveLength(0)
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-media-open')!.click() })
  await act(async () => { document.querySelector<HTMLButtonElement>('.rf-resource-open')!.click() })
  const frame = document.querySelector<HTMLIFrameElement>('.rf-library iframe')!
  expect(frame.getAttribute('sandbox')).toBe('')
  expect(frame.srcdoc).toContain('Result')
  expect(frame.srcdoc).not.toContain('bad()')
  await act(async () => { document.querySelector<HTMLButtonElement>('.rf-resource-nav button:last-child')!.click() })
  expect(document.querySelector('.rf-library')).toBeNull()
  expect(host.querySelector<HTMLElement>('.rf-history article')?.dataset.seq).toBe('1')
  expect(bodies('history').map(r=>r.page.mode)).toEqual(['resources','resource','around'])
})

it('allows recovery from an empty Cursor catalog and resolves native Auto by display name', async () => {
  window.sessionStorage.clear()
  const prior = transport.getMockImplementation()!
  let calls = 0
  const cursor = { ...view(),runtime: 'cursor',model: 'Auto',provider:'cursor', deviceId:'remote' }
  index.sessions[0] = {...first,runtime:'cursor',deviceId:'remote',model:'Auto'}
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server+'view?')) return Response.json(cursor)
    if (url.includes('runtime=cursor')) {
      calls++
      return Response.json({models: calls === 1 ? [] : ['Auto','Composer'].map(name => ({
        name,id:name.toLowerCase(),provider:'cursor',efforts:[],
      }))})
    }
    return prior(url,req)
  })
  await mount()
  await selectSession(first.title)
  const menu = () => host.querySelector<HTMLButtonElement>('.rf-model-select button')!
  await act(async () => { menu().click() })
  await click('重新读取模型')
  await act(async () => { menu().click() })
  expect(document.querySelector('.rf-model-select')?.textContent).toContain('Composer')
  expect(document.querySelectorAll('.rf-model-select [role="option"]')).toHaveLength(2)
  expect(calls).toBe(2)
})

it('starts the live stream without waiting for an initial preview and ignores a late preview', async () => {
  window.sessionStorage.clear()
  vi.stubGlobal('EventSource', class {})
  const prior = transport.getMockImplementation()!
  let finish!: (response: Response) => void
  const slow = new Promise<Response>(resolve => { finish = resolve })
  const page = (text: string) => ({...view(),messages:[{...view().messages[0],text}]})
  transport.mockImplementation(async (url, req) => {
    if (url.includes('preview=1')) return slow
    if (url.startsWith(server+'stream?')) return new Response('event: view\ndata: '+JSON.stringify(page('full view'))+'\n\n')
    return prior(url,req)
  })
  await mount()
  await selectSession(first.title)
  const feed = host.querySelector('.rf-history')!
  expect(feed.textContent).toContain('full view')
  await act(async () => { finish(Response.json(page('stale preview'))) })
  expect(feed.textContent).toContain('full view')
  expect(feed.textContent).not.toContain('stale preview')
})

it('reuses the prompt directory across resume, appends and chat switches, and only asks for missed prompts after a gap', async () => {
  const all: NativeView = {...view(), messages:[]}
  function append(n:number) {
    for (let i=0;i<n;i++) {
      const seq = all.messages.length + 1
      all.messages.push({seq,role:seq%2?'user':'assistant',text:'entry '+seq,at:1000+seq,turn:Math.ceil(seq/2)})
    }
  }
  append(59)
  const prior = transport.getMockImplementation()!
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  transport.mockImplementation(async (url,req) => {
    if (url.startsWith(server+'view?') && new URL(url,location.href).searchParams.get('id')===first.id)
      return Response.json(historyPage(all,{mode:'latest'}))
    if (url === server+'history') {
      await waiting
      return Response.json(historyPage(all, JSON.parse(String(req.body)).page))
    }
    return prior(url,req)
  })
  const toggle = () => act(async () => { host.querySelector<HTMLButtonElement>('.rf-prompt-list')!.click() })
  const count = () => host.querySelectorAll('.rf-turn-item').length
  const pages = () => bodies('history').map(r=>r.page)
  await mount()
  await selectSession(first.title)
  await toggle()
  expect(count()).toBe(6)
  await toggle()
  await toggle()
  await act(async () => { window.dispatchEvent(new Event('cordis-resume')) })
  await tick(200)
  expect(pages()).toEqual([{mode:'prompts'}])
  append(2) // Archive response has already seen the next prompt before the live page.
  await act(async () => { release() })
  expect(count()).toBe(31)
  await tick(2100)
  expect(count()).toBe(31)
  append(1)
  await tick(2100)
  expect(count()).toBe(31)
  append(1)
  await tick(2100)
  expect(count()).toBe(32)
  await selectSession(second.title)
  await toggle()
  expect(count()).toBe(1)
  await selectSession(first.title)
  await toggle()
  expect(count()).toBe(32)
  expect(pages()).toEqual([{mode:'prompts'}])
  append(20)
  await tick(2100)
  expect(count()).toBe(42)
  expect(pages()).toEqual([{mode:'prompts'},{mode:'prompts',after:63}])
})

it('keeps stale runtime details out of the session list and groups them on demand', async () => {
  index.runtimes = (['dsh', 'codex'] as const).map(runtime => ({
    runtime, label: runtime, deviceId: 'hub', deviceName: 'hub', indexState: 'cached',
    available: true, sessionCount: 2, capabilities: {
      list: true, history: true, streaming: true, send: true, queue: true, steer: true,
      cancel: true, create: true, nativeOpen: true, concurrentControl: true,
    },
  }))
  await mount()
  const list = host.querySelector('.rf-list')!
  expect(list.textContent).not.toContain('部分列表未更新')
  const status = host.querySelector<HTMLButtonElement>('.rf-index-notice')!
  expect(status.title).toContain('正在重试')
  await act(async () => { status.click() })
  const dialog = document.querySelector('.rf-index-status')!
  expect(dialog.querySelectorAll('strong')).toHaveLength(1)
  expect(dialog.textContent).toContain('hub')
  expect(dialog.textContent).toContain('dsh、codex')
  index.runtimes = []
  await tick(6500)
  expect(host.querySelector('.rf-index-notice')).toBeNull()
  expect(dialog.textContent).toContain('列表已更新')
})

it('opens at the visible question or its answer and re-reads the position after each close', async () => {
  window.sessionStorage.clear()
  const messages: NativeView['messages'] = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', seq: 10 + i * 3, text: 'message ' + i, turn: 1 + Math.floor(i / 2), at: i + 10,
  }))
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => url.startsWith(server + 'view?')
    ? Response.json({ ...view(), messages }) : prior(url, req))
  await mount()
  await selectSession(first.title)
  const feed = host.querySelector<HTMLElement>('.rf-history')!
  const rows = Array.from(feed.querySelectorAll<HTMLElement>('article'))
  Object.defineProperties(feed, { scrollHeight: { value: 8000 }, clientHeight: { value: 300 } })
  for (const [i, el] of rows.entries()) el.getBoundingClientRect = () =>
    ({ top: i * 100 - feed.scrollTop, bottom: (i + 1) * 100 - feed.scrollTop } as DOMRect)
  const toggle = () => act(async () => { host.querySelector<HTMLButtonElement>('.rf-prompt-list')!.click() })
  for (const [top, expected] of [[7700, 40], [7400, 38], [7540, 38], [1920, 10], [0, 1]] as const) {
    feed.scrollTop = top
    await toggle()
    const current = host.querySelectorAll<HTMLElement>('.rf-turn-item[aria-current="location"]')
    expect(current).toHaveLength(1)
    expect(current[0]!.dataset.index).toBe(String(expected - 1))
    expect(feed.scrollTop).toBe(top)
    await toggle()
  }
  expect(bodies('history')).toHaveLength(0)
})

it('preserves manual navigation while the complete prompt directory loads', async () => {
  window.sessionStorage.clear()
  const all: NativeView = { ...view(), messages: Array.from({length: 500}, (_,i) => ({
    seq: i + 1, role: 'user', text: 'entry ' + (i + 1), at: 1000 + i, turn: i + 1,
  })) }
  const prior = transport.getMockImplementation()!
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server + 'view?')) return Response.json(historyPage(all, { mode: 'latest' }))
    if (url === server + 'history') {
      await waiting
      return Response.json(historyPage(all, JSON.parse(String(req.body)).page))
    }
    return prior(url, req)
  })
  await mount()
  await selectSession(first.title)
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-prompt-list')!.click() })
  const list = host.querySelector<HTMLElement>('.rf-turn-list')!
  Object.defineProperty(list, 'clientHeight', { value: 160 })
  expect(list.querySelector('[aria-current]')?.textContent).toContain('entry 500')
  await act(async () => {
    list.scrollTop = 85
    list.dispatchEvent(new Event('scroll'))
    release()
  })
  expect(list.scrollTop).toBe((500 - 12) * 40 + 85)
  expect(list.querySelector('[data-index="490"]')?.textContent).toContain('entry 491')
  expect(bodies('history')).toHaveLength(1)
})

it('opens long virtual directories at the last prompt after the full index arrives', async () => {
  const all: NativeView = {...view(), messages:Array.from({length:1000},(_,i)=>({
    seq:i+1,role:'user',text:'Q'+i,turn:i+1,at:i+1,
  }))}
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server+'view?')) return Response.json(historyPage(all,{mode:'latest'}))
    if (url === server+'history') return Response.json(historyPage(all, JSON.parse(String(req.body)).page))
    return prior(url,req)
  })
  await mount()
  await selectSession(first.title)
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-prompt-list')!.click() })
  const list = host.querySelector<HTMLElement>('.rf-turn-list')!
  expect(list.querySelectorAll('button')).toHaveLength(24)
  expect(list.querySelector('[aria-current="location"]')?.getAttribute('data-index')).toBe('999')
  await act(async () => {
    list.scrollTop = 995 * 40
    list.dispatchEvent(new Event('scroll'))
  })
  const last = list.querySelector<HTMLButtonElement>('[data-index="999"]')!
  expect(last.textContent).toContain('#1000')
  await act(async () => { last.click() })
  expect(host.querySelector('.rf-turn-list')).toBeNull()
  expect(bodies('history')).toHaveLength(1)
})

it('pages backward without moving the visible anchor and jumps directly to unloaded prompts and search hits', async () => {
  window.sessionStorage.clear()
  const all: NativeView = {...view(),messages:Array.from({length:320},(_,i)=>({
    role:i%2?'assistant':'user', seq:i+1, at:1000+i, turn:1+Math.floor(i/2), text:i===4?'early needle':'entry '+i,
  }))}
  const prior = transport.getMockImplementation()!
  transport.mockImplementation(async (url, req) => {
    if (url.startsWith(server+'view?')) return Response.json(historyPage(all,{mode:'latest'}))
    if (url === server+'history') return Response.json(historyPage(all, JSON.parse(String(req.body)).page))
    return prior(url,req)
  })
  await mount()
  await selectSession(first.title)
  const feed = host.querySelector<HTMLElement>('.rf-history')!
  const rows = () => Array.from(feed.querySelectorAll<HTMLElement>('article'))
  expect(rows()).toHaveLength(12)
  expect(bodies('history')).toHaveLength(0)
  const anchor = rows()[0]!
  Object.defineProperties(feed,{scrollHeight:{get:()=>rows().length*120},clientHeight:{value:400}})
  anchor.getBoundingClientRect = () => ({top:rows().indexOf(anchor)*120-feed.scrollTop,bottom:rows().indexOf(anchor)*120+120-feed.scrollTop} as DOMRect)
  for (const el of rows().slice(1)) el.getBoundingClientRect = () => ({top:rows().indexOf(el)*120-feed.scrollTop,bottom:rows().indexOf(el)*120+120-feed.scrollTop} as DOMRect)
  feed.scrollTop = 16
  await act(async () => {
    feed.dispatchEvent(new WheelEvent('wheel',{deltaY:-12,bubbles:true}))
    feed.dispatchEvent(new WheelEvent('wheel',{deltaY:-12,bubbles:true}))
  })
  expect(bodies('history')).toHaveLength(1)
  expect(rows()).toHaveLength(44)
  expect(rows()[32]).toBe(anchor)
  expect(feed.scrollTop).toBe(16+32*120)
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="提问导航"]')!.click() })
  expect(host.querySelectorAll('.rf-turn-item')).toHaveLength(160)
  expect(host.querySelector('.rf-turn-item[aria-current]')?.textContent).toContain('entry 308')
  await act(async () => { host.querySelector<HTMLButtonElement>('.rf-turn-item')!.click() })
  expect(rows()[0]?.dataset.seq).toBe('1')
  expect(rows()).toHaveLength(32)
  await click('回到最新')
  expect(rows().at(-1)?.dataset.seq).toBe('320')
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话内容"]')!.click() })
  await fill('input[aria-label="搜索对话内容"]','needle')
  await tick(220)
  expect(host.querySelector<HTMLElement>('.rf-history article[data-match=active]')?.dataset.seq).toBe('5')
  expect(bodies('history').map(r=>r.page.mode)).toEqual(['before','prompts','around','matches','around'])
  all.messages.push({seq:321,role:'user',text:'new live prompt',at:2000,turn:161})
  await tick(2000)
  expect(rows()[0]?.dataset.seq).toBe('1')
  expect(feed.textContent).not.toContain('new live prompt')
  await click('回到最新')
  expect(rows().at(-1)?.dataset.seq).toBe('321')
})

it('ignores a slow stale search and prevents a pending page from undoing Jump to latest', async () => {
  window.sessionStorage.clear()
  const prior = transport.getMockImplementation()!
  const {promise,resolve} = Promise.withResolvers<Response>()
  const old = Promise.withResolvers<Response>()
  const latest = {...view(), messages:[{...view().messages[0]!,seq:100,text:'last entry'}],hasMore:true,history:{newer:false}}
  transport.mockImplementation(async (url,req)=>{
    if (url.startsWith(server+'view?')) return Response.json(latest)
    if (url !== server+'history') return prior(url,req)
    const page = JSON.parse(String(req.body)).page
    if (page.mode==='around') return old.promise
    if (page.query==='slow') return promise
    return Response.json({...latest,history:{newer:false,matches:[7]}})
  })
  await mount()
  await selectSession(first.title)
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="搜索对话内容"]')!.click() })
  await fill('input[aria-label="搜索对话内容"]','slow')
  await tick(220)
  await fill('input[aria-label="搜索对话内容"]','fast')
  await tick(220)
  await act(async () => { resolve(Response.json({...latest,history:{newer:false,matches:[1,2]}})) })
  expect(host.querySelector('.rf-history-search')?.textContent).toContain('1/1')
  await click('回到最新')
  await act(async () => { old.resolve(Response.json({...latest,messages:[{...latest.messages[0],seq:7,text:'unwanted jump'}]})) })
  expect(host.querySelector<HTMLElement>('.rf-history article')?.dataset.seq).toBe('100')
})
