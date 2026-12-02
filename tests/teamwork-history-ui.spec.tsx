// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BridgeTeamView, linkedTeamId } from '../src/client/bridge-team.tsx'

it('browses node folders, keeps the draft on cancel and starts a conversation using the chosen Git root', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const parent = '/projects', path = '/projects/团队 #1', page = { node: 'Claw', parent: '/', hasGitMarker: false }
  const model = { provider: 'test', model: 'test' }
  const created = { id: '12121212-1234-4123-8123-123412341234', root: path, head: 'abc', branch: 'main', title: 'Review', active: [], jobs: [] }
  const transport = vi.fn(async (input: string, request: RequestInit) => {
    const url = new URL(input, 'http://localhost')
    if (url.pathname.endsWith('/directories')) {
      if (url.searchParams.get('path') === path) return Response.json({ ...page, path, parent, repository: path, hasGitMarker: true, folders: [] })
      return Response.json({ ...page, path: parent, repository: null, folders: [{ name: '团队 #1', path }] })
    }
    if (request.method === 'POST') return Response.json(created)
    if (url.pathname.endsWith('/bridge')) return Response.json({ threads: [], models: { bridge: model, worker: model, auditor: model } })
    return Response.json({ thread: created, events: [] })
  })
  vi.stubGlobal('fetch', transport)
  const el = document.createElement('div'), root = createRoot(el)
  document.body.append(el)
  const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name)!
  const setInput = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  try {
    await act(async () => root.render(<BridgeTeamView lang="zh" />))
    const input = el.querySelector<HTMLInputElement>('.tw-project-path input')!
    await act(async () => { setInput(input, parent); setInput(el.querySelector('textarea')!, 'Review') })
    await act(async () => button('选择文件夹').click())
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('Claw')
    expect(button('选择此仓库').disabled).toBe(true)
    await act(async () => button('团队 #1').click())
    await act(async () => button('取消').click())
    expect(input.value).toBe(parent)
    expect(el.querySelector('textarea')!.value).toBe('Review')
    await act(async () => button('选择文件夹').click())
    await act(async () => button('团队 #1').click())
    await act(async () => button('选择此仓库').click())
    expect(input.value).toBe(path)
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(transport.mock.calls.some(([, req]) => req.method === 'POST')).toBe(false)
    await act(async () => button('开始协作').click())
    const send = transport.mock.calls.find(([, req]) => req.method === 'POST')
    expect(JSON.parse(String(send?.[1].body))).toMatchObject({ path, text: 'Review' })
  } finally {
    await act(async () => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  }
})

it('sends and inspects roles in place, then preserves an unsent draft across offline recovery', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers()
  const id = '12121212-1234-4123-8123-123412341234'
  const origin = { deviceId: 'a'.repeat(64), name: 'Source', url: 'http://source:4318' }
  const team = { id, title: 'Release review', root: '/project', head: 'abc', branch: 'main', paused: true, jobs: [], active: [] }
  const event = { seq: 5, role: 'user', kind: 'message', job: '', text: 'Review assignment', at: '2026-12-01T12:00:00Z' }
  const model = { provider: 'test', model: 'test' }
  const models = { bridge: model, worker: model, auditor: model }
  let received = false, online = true
  const routed = '/bridge/replicas/' + origin.deviceId + '/' + id
  const transport = vi.fn(async (path: string, req: RequestInit) => {
    if (path.endsWith('/bridge')) return Response.json({ threads: received ? [{ ...team, origin }] : [], models })
    expect(path).toContain(routed)
    if (path.includes('/activity?')) return Response.json({ events: [{ ...event, kind: 'progress', text: '正在核对文件' }], older: null })
    if (req.method === 'POST') return Response.json({ id })
    return Response.json({ thread: team, events: path.endsWith('after=0') ? [event] : [], origin, live: online })
  })
  vi.stubGlobal('fetch', transport)
  const el = document.createElement('div'), root = createRoot(el)
  document.body.append(el)
  const enter = (value: string) => {
    const box = el.querySelector('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  }
  try {
    await act(async () => root.render(<BridgeTeamView lang="zh" />))
    expect(el.querySelector('textarea')).toBeTruthy()
    received = true
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    const select = el.querySelector('select')!
    const target = select.options[1]!
    expect(target.textContent).toContain('Release review · Source')
    expect(select.value).toBe('')
    await act(async () => { select.value = target.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(el.textContent).toContain('Review assignment')
    expect(el.textContent).toContain('对话已暂停')
    expect(el.querySelector('a[href*="#teamwork/"]')).toBeNull()
    await act(async () => enter('继续核对'))
    await act(async () => el.querySelector<HTMLButtonElement>('.tw-compose button[type=submit]')!.click())
    expect(transport.mock.calls.find(([p]) => p.endsWith(routed + '/messages'))?.[1].body).toContain('继续核对')
    expect(el.querySelector('textarea')?.value).toBe('')
    await act(async () => el.querySelector<HTMLButtonElement>('.tw-role-nav button')!.click())
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('正在核对文件')
    online = false
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(el.textContent).toContain('节点未连接')
    await act(async () => enter('等重连'))
    expect(el.querySelector<HTMLButtonElement>('.tw-compose button[type=submit]')?.disabled).toBe(true)
    online = true
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(el.querySelector('textarea')?.value).toBe('等重连')
    expect(el.querySelector<HTMLButtonElement>('.tw-compose button[type=submit]')?.disabled).toBe(false)
    window.location.hash = '#teamwork/' + id
    expect(linkedTeamId()).toBe(id)
  } finally {
    await act(async () => root.unmount())
    el.remove()
    window.location.hash = ''
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
