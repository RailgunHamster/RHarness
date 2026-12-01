// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { BridgeTeamView, linkedTeamId } from '../src/client/bridge-team.tsx'

it('discovers incoming history while open and opens the exact source conversation from a read-only copy', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers()
  const id = '12121212-1234-4123-8123-123412341234'
  const origin = { deviceId: 'a'.repeat(64), name: 'Source', url: 'http://source:4318' }
  const team = { id, title: 'Release review', root: '/project', head: 'abc', branch: 'main', paused: true, jobs: [], active: [] }
  const event = { seq: 5, role: 'user', kind: 'message', job: '', text: 'Review assignment', at: '2026-12-01T12:00:00Z' }
  const model = { provider: 'test', model: 'test' }
  const models = { bridge: model, worker: model, auditor: model }
  let received = false
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(
    path.endsWith('/bridge') ? { threads: received ? [{ ...team, origin }] : [], models } : { thread: team, events: [event], origin },
  )))
  const el = document.createElement('div'), root = createRoot(el)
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
    expect(el.querySelector('textarea')).toBeNull()
    expect(el.querySelector('a')?.href).toBe(origin.url + '/#teamwork/' + id)
    window.location.hash = '#teamwork/' + id
    expect(linkedTeamId()).toBe(id)
  } finally {
    await act(async () => root.unmount())
    window.location.hash = ''
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
