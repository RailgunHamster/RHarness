// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canSwitchClient, watchClient } from '../src/client/client-updates.ts'

const old = '0'.repeat(64), next = 'a'.repeat(64)
const current = (hash = next) => new Response('/* bundle */', {
  headers: { 'x-client-revision': hash, 'content-type': 'text/javascript' },
})
let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  sessionStorage.clear()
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
