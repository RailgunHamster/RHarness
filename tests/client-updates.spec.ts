// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { canSwitchClient, watchClient } from '../src/client/client-updates.ts'
import { TraceBuffer } from '../src/client/diagnostics.ts'
import { traceCount, traceWindowMs } from '../src/app/diagnostic-report.ts'
import { ClientSettings } from '../src/client/client-settings.tsx'

const old = '0'.repeat(64), next = 'a'.repeat(64)
const current = (hash = next) => new Response('/* bundle */', {
  headers: { 'x-client-revision': hash, 'content-type': 'text/javascript' },
})
let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  sessionStorage.clear()
  localStorage.clear()
})

function settingsFixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const name of ['standalone', 'rteam']) {
    const entry = document.createElement('script')
    entry.src = '/' + name + '-web.js?v=' + old
    document.body.appendChild(entry)
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  cleanup = () => act(() => root.unmount())
  return {
    show: (open: boolean, product: 'RHarness' | 'RTeam' = 'RHarness', busy = false) => act(() => {
      root.render(createElement(ClientSettings, { key: product, product, zh: true, open, busy, close: () => {} }))
    }),
    toggle: () => document.querySelector<HTMLButtonElement>('button[role="switch"]')!,
    check: () => document.querySelector<HTMLButtonElement>('.dt-client-setting .dt-btn')!,
  }
}

it('only offers direct APK links in capable shells and remembers explicit tracing opt-outs', async () => {
  const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('CordisAndroid/2')
  const { show } = settingsFixture()
  await show(true)
  const link = () => document.querySelector('a[href="/__cordis_client__/update"]')
  expect(link()).toBeNull()
  ua.mockReturnValue('CordisAndroid/3')
  await show(true)
  expect(link()).toBeTruthy()
  const switches = () => document.querySelectorAll<HTMLButtonElement>('.dt-trace-settings [role=switch]')
  expect(Array.from(switches(), el => el.getAttribute('aria-checked'))).toEqual(['true', 'true'])
  await act(() => switches()[1]!.click())
  expect(localStorage.getItem('RHarness.diagnostics.level')).toBe('activity')
  await act(() => switches()[0]!.click())
  expect(localStorage.getItem('RHarness.diagnostics.level')).toBe('off')
  await show(true, 'RTeam')
  expect(Array.from(switches(), el => el.getAttribute('aria-checked'))).toEqual(['true', 'true'])
  await show(true)
  expect(switches()).toHaveLength(1)
  expect(switches()[0]!.getAttribute('aria-checked')).toBe('false')
  await act(() => switches()[0]!.click())
  expect(switches()[1]!.getAttribute('aria-checked')).toBe('false')
  await act(() => switches()[1]!.click())
  expect(localStorage.getItem('RHarness.diagnostics.level')).toBe('text')
})

it('recovers the last sanitized draft without a pagehide event and isolates products', () => {
  const failed = vi.fn()
  const first = new TraceBuffer()
  first.open('RHarness', 'text', failed, 100)
  first.record('input', { target: 'chat', text: 'original' }, 101)
  first.record('input', { target: 'chat', text: 'edited token=SECRET' }, 102)
  expect(JSON.stringify(localStorage)).not.toMatch(/original|SECRET/)
  const second = new TraceBuffer()
  second.open('RTeam', 'text', failed, 103)
  expect(second.snapshot(103)).toEqual([])
  second.record('input', { target: 'space', text: 'team text' }, 104)
  first.detach()
  first.open('RHarness', 'text', failed, 105)
  expect(first.snapshot(105).map(e => e.data.text)).toEqual(['edited [redacted]'])
  first.record('error', { line: 123 }, 106)
  const restarted = new TraceBuffer()
  restarted.open('RHarness', 'text', failed, 107)
  expect(restarted.snapshot(107)).toEqual(first.snapshot(107))
  restarted.setLevel('activity')
  expect(JSON.stringify(localStorage)).not.toContain('edited')
  expect(JSON.stringify(localStorage)).toContain('team text')
  restarted.record('input', { text: 'do not store', length: 12 }, 108)
  expect(JSON.stringify(localStorage)).not.toContain('do not store')
  restarted.setLevel('off')
  expect(JSON.stringify(localStorage)).not.toContain('RHarness.diagnostics.history')
  expect(failed).not.toHaveBeenCalled()
})

it('trims persisted events across reloads and recovers around invalid or expired pages', () => {
  const failed = vi.fn()
  const recorder = new TraceBuffer()
  recorder.open('RHarness', 'text', failed, 10)
  for (let i = 0; i < traceCount + 15; i++) recorder.record('screen', { op: i }, 10 + i)
  localStorage.setItem('RHarness.diagnostics.history.v1.broken', 'bad json')
  localStorage.setItem('other', 'keep')
  const next = new TraceBuffer()
  next.open('RHarness', 'text', failed, 2000)
  expect(next.snapshot(2000)).toHaveLength(traceCount)
  expect(next.snapshot(2000)[0]?.data.op).toBe(15)
  expect(localStorage.getItem('RHarness.diagnostics.history.v1.broken')).toBeNull()
  for (let i = 0; i < 64; i++) next.record('send', { text: '界'.repeat(4096) }, 3000 + i)
  const current = next.snapshot(3200)
  expect(current.length).toBeLessThan(64)
  recorder.open('RHarness', 'text', failed, 3300)
  expect(recorder.snapshot(3300)).toEqual(current)
  recorder.open('RHarness', 'text', failed, 3300 + traceWindowMs)
  expect(recorder.snapshot(3300 + traceWindowMs)).toEqual([])
  expect(localStorage.length).toBe(1)
  expect(localStorage.getItem('other')).toBe('keep')
  expect(failed).not.toHaveBeenCalled()
})

it('keeps a usable in-memory report if local storage runs out of space', () => {
  const recorder = new TraceBuffer()
  const failed = vi.fn()
  recorder.open('RHarness', 'text', failed, 100)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  recorder.record('error', { line: 77 }, 102)
  expect(failed).toHaveBeenCalled()
  expect(recorder.snapshot(103)[0]?.data.line).toBe(77)
})

it('persists the web update switch by product and starts a single watcher when enabled', async () => {
  const fetcher = vi.fn(async () => current(old))
  vi.stubGlobal('fetch', fetcher)
  const { show, toggle } = settingsFixture()
  await show(true)
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  await act(() => toggle().click())
  await show(false)
  window.dispatchEvent(new Event('cordis-resume'))
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(95000)
  expect(fetcher).not.toHaveBeenCalled()
  await show(true, 'RTeam')
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  await show(true)
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await act(() => toggle().click())
  await show(false)
  await vi.advanceTimersByTimeAsync(46000)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('cancels an in-flight update when a different tab disables automatic updates', async () => {
  const late = Promise.withResolvers<Response>()
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(current()).mockResolvedValueOnce(current())
    .mockReturnValueOnce(late.promise)
  vi.stubGlobal('fetch', fetcher)
  const { show } = settingsFixture()
  await show(false)
  await vi.advanceTimersByTimeAsync(10000)
  const signal = fetcher.mock.calls[2]![1]!.signal!
  const key = 'cordis:auto-web-update:RHarness'
  localStorage.setItem(key, 'off')
  await act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'off' })) })
  expect(signal.aborted).toBe(true)
  late.resolve(current())
  await vi.advanceTimersByTimeAsync(90000)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(sessionStorage.length).toBe(0)
})

it('allows manual checks with automatic updates off and refuses to interrupt an active operation', async () => {
  const fetcher = vi.fn(async () => current()).mockResolvedValueOnce(current(old))
  vi.stubGlobal('fetch', fetcher)
  const { show, toggle, check } = settingsFixture()
  await show(true, 'RHarness', true)
  await act(() => toggle().click())
  await act(() => check().click())
  expect(document.body.textContent).toContain('页面已是最新版本')
  await act(() => check().click())
  expect(check().textContent).toContain('立即更新')
  await act(() => check().click())
  expect(document.body.textContent).toContain('当前操作结束后可重试')
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await show(false)
  await vi.advanceTimersByTimeAsync(50000)
  expect(fetcher).toHaveBeenCalledTimes(4)
})
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('only switches once after composition, busy operations and input focus end', async () => {
  const apply = vi.fn()
  let busy = true
  const request = vi.fn(async () => current())
  vi.stubGlobal('fetch', request)
  cleanup = watchClient('/standalone-web.js', old, () => busy, apply)
  await vi.advanceTimersByTimeAsync(12000)
  busy = false
  document.dispatchEvent(new Event('compositionstart'))
  await vi.advanceTimersByTimeAsync(12000)
  document.dispatchEvent(new Event('compositionend'))
  const input = document.body.appendChild(document.createElement('textarea'))
  input.value = '草稿'
  input.focus()
  await vi.advanceTimersByTimeAsync(12000)
  expect(apply).not.toHaveBeenCalled()
  input.blur()
  document.dispatchEvent(new Event('input'))
  await vi.advanceTimersByTimeAsync(7999)
  expect(apply).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60000)
  expect(apply).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenLastCalledWith('/standalone-web.js?v=' + next,
    expect.objectContaining({ redirect: 'error', mode: 'same-origin' }))
})

it('rechecks for edits during download and retries after a deployment race', async () => {
  const apply = vi.fn()
  const request = vi.fn(async () => current())
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(current(old))
    .mockResolvedValueOnce(current())
    .mockResolvedValueOnce(current(old))
    .mockResolvedValueOnce(current())
    .mockImplementationOnce(async () => {
      document.dispatchEvent(new Event('keydown'))
      return current()
    })
  vi.stubGlobal('fetch', request)
  cleanup = watchClient('/rteam-web.js', old, () => false, apply)
  await vi.advanceTimersByTimeAsync(90000)
  expect(apply).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(8000)
  expect(apply).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(12000)
  expect(apply).toHaveBeenCalledOnce()
})

it('defers playback, file uploads, dialogs and in-progress submissions', () => {
  const video = document.body.appendChild(document.createElement('video'))
  vi.spyOn(video, 'paused', 'get').mockReturnValue(false)
  expect(canSwitchClient()).toBe(false)
  video.remove()
  const file = document.body.appendChild(document.createElement('input'))
  file.type = 'file'
  Object.defineProperty(file, 'files', { value: [new File(['hi'], 'f')] })
  expect(canSwitchClient()).toBe(false)
  file.remove()
  const overlay = document.body.appendChild(document.createElement('div'))
  overlay.role = 'dialog'
  expect(canSwitchClient()).toBe(false)
  overlay.removeAttribute('role')
  overlay.dataset.updateBusy = 'true'
  expect(canSwitchClient()).toBe(false)
  overlay.remove()
  expect(canSwitchClient()).toBe(true)
})

it('ignores login pages, repeated revisions, hidden tabs and disposed watchers', async () => {
  const apply = vi.fn()
  const request = vi.fn(async () => current(old)).mockResolvedValueOnce(new Response('login'))
  vi.stubGlobal('fetch', request)
  cleanup = watchClient('/rteam-web.js', old, () => false, apply)
  await vi.advanceTimersByTimeAsync(46000)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await vi.advanceTimersByTimeAsync(46000)
  cleanup()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  window.dispatchEvent(new Event('cordis-resume'))
  await vi.advanceTimersByTimeAsync(46000)
  expect(request).toHaveBeenCalledTimes(2)
  expect(apply).not.toHaveBeenCalled()
})
