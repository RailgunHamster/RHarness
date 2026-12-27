import { useEffect, useRef, useState } from 'react'

const revisions = /^[0-9a-f]{64}$/
const events = ['pointerdown', 'pointerup', 'keydown', 'input', 'wheel', 'touchmove', 'submit', 'paste', 'drop', 'compositionstart', 'compositionend', 'focusin']

export function canSwitchClient(manual = false) {
  if (document.hidden || navigator.onLine === false || document.fullscreenElement ||
    window.getSelection()?.isCollapsed === false ||
    document.querySelector(manual ? '[role="dialog"]:not(.dt-client-settings)' : '[role="dialog"]') ||
    document.querySelector('dialog[open], [data-update-busy="true"]')) return false
  const active = document.activeElement
  if (active?.matches('textarea, input, [contenteditable="true"]')) return false
  if (Array.from(document.querySelectorAll('video, audio')).some(media => !(media as HTMLMediaElement).paused)) return false
  return !Array.from(document.querySelectorAll('input[type="file"]')).some(el => (el as HTMLInputElement).files?.length)
}

async function latestRevision(path: string, current: string, signal: AbortSignal) {
  const head = await fetch(path, { method: 'HEAD', cache: 'no-store', redirect: 'error', mode: 'same-origin', signal })
  const revision = head.headers.get('x-client-revision')
  if (!head.ok || !revision || !revisions.test(revision)) throw Error('Missing web revision')
  return revision === current ? '' : revision
}

async function preload(path: string, revision: string, signal: AbortSignal) {
  const asset = await fetch(path + '?v=' + revision, { redirect: 'error', mode: 'same-origin', signal })
  if (!asset.ok || asset.headers.get('x-client-revision') !== revision ||
    !asset.headers.get('content-type')?.includes('javascript') || !(await asset.arrayBuffer()).byteLength) {
    throw Error('Web bundle unavailable')
  }
}

// Probe the actual entry file, including its bundled styles, independently of backend build IDs.
// A failed check, login page, or interrupted deployment must leave the running screen alone.
export function watchClient(path: string, current: string, busy: () => boolean, apply: () => void) {
  let lastAction = Date.now(), checking = false, stopped = false, composing = false
  let pending = ''
  let controller: AbortController | undefined
  const activity = (event: Event) => {
    lastAction = Date.now()
    if (event.type === 'compositionstart') composing = true
    if (event.type === 'compositionend' || event.type === 'focusin') composing = false
  }
  const idle = () => !composing && Date.now() - lastAction >= 8000 && !busy() && canSwitchClient()
  const check = async () => {
    if (checking || stopped || document.hidden || navigator.onLine === false) return
    checking = true
    controller = new AbortController()
    const timer = setTimeout(() => controller?.abort(), 20000)
    try {
      pending = await latestRevision(path, current, controller.signal)
      if (!pending || stopped || !idle()) return
      await preload(path, pending, controller.signal)
      if (stopped || controller.signal.aborted || !idle()) return
      // Avoid reload loops behind temporarily inconsistent reverse proxies.
      try {
        const key = 'cordis-updated:' + path + ':' + pending
        if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 120000) return
        sessionStorage.setItem(key, String(Date.now()))
      } catch { /* private browsing */ }
      stopped = true
      apply()
    } catch { /* next foreground check retries */ }
    finally {
      clearTimeout(timer)
      checking = false
    }
  }
  const attempt = () => { if (pending && idle()) void check() }
  for (const event of events) document.addEventListener(event, activity, { capture: true, passive: true })
  for (const event of ['online', 'cordis-resume', 'pageshow']) window.addEventListener(event, check)
  document.addEventListener('visibilitychange', check)
  const poll = setInterval(check, 45000)
  const retry = setInterval(attempt, 3000)
  void check()
  return () => {
    stopped = true
    controller?.abort()
    clearInterval(poll)
    clearInterval(retry)
    for (const event of events) document.removeEventListener(event, activity, true)
    for (const event of ['online', 'cordis-resume', 'pageshow']) window.removeEventListener(event, check)
    document.removeEventListener('visibilitychange', check)
  }
}

type UpdateState = 'idle' | 'checking' | 'current' | 'available' | 'loading' | 'busy' | 'error'

function readAutomatic(key: string) {
  // Keep the existing automatic behavior until the user explicitly opts out.
  try { return localStorage.getItem(key) !== 'off' } catch { return true }
}

export function useClientUpdates(product: 'RHarness' | 'RTeam', open: boolean, busy = false) {
  const key = 'cordis:auto-web-update:' + product
  const path = product === 'RTeam' ? '/rteam-web.js' : '/standalone-web.js'
  const [current] = useState(() => {
    if (typeof document === 'undefined') return null
    const entry = document.querySelector<HTMLScriptElement>('script[src^="' + path + '?v="]')
    return entry && new URL(entry.src).searchParams.get('v')
  })
  const [automatic, setAutomatic] = useState(() => readAutomatic(key))
  const [temporary, setTemporary] = useState(false)
  const [state, setState] = useState<UpdateState>('idle')
  const manual = useRef<AbortController | null>(null)
  const blocked = useRef(busy)
  blocked.current = busy
  const [bootstrap, setBootstrap] = useState<string>()

  const toggle = (enabled: boolean) => {
    setAutomatic(enabled)
    try {
      localStorage.setItem(key, enabled ? 'on' : 'off')
      setTemporary(false)
    } catch { setTemporary(true) }
  }

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return
      setAutomatic(readAutomatic(key))
      setTemporary(false)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])

  useEffect(() => {
    if (!automatic || open || !current || !revisions.test(current)) return
    return watchClient(path, current, () => blocked.current, () => window.location.reload())
  }, [automatic, open, path, current])

  useEffect(() => {
    if (!open) return
    setState('idle')
    const controller = new AbortController()
    // Legacy shells hand APK downloads off to the browser. New shells handle this natively.
    if (/\bCordisAndroid\/1\b/.test(navigator.userAgent)) {
      const link = '/client-updates/' + product + '.apk'
      void fetch(link, { method: 'HEAD', redirect: 'error', signal: controller.signal }).then(response => {
        if (response.ok && response.headers.get('content-type')?.includes('package-archive')) setBootstrap(link)
      }).catch(() => {})
    }
    return () => {
      controller.abort()
      manual.current?.abort()
      manual.current = null
    }
  }, [open, product])

  const check = async () => {
    if (manual.current || !open) return
    const apply = state === 'available' || state === 'busy'
    setState(apply ? 'loading' : 'checking')
    const controller = manual.current = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20000)
    try {
      if (!current || !revisions.test(current)) throw Error('Missing current version')
      const revision = await latestRevision(path, current, controller.signal)
      if (controller.signal.aborted) throw Error('Check cancelled')
      if (!revision) return setState('current')
      if (!apply) return setState('available')
      await preload(path, revision, controller.signal)
      if (controller.signal.aborted) throw Error('Download cancelled')
      if (blocked.current || !canSwitchClient(true)) return setState('busy')
      window.location.reload()
    } catch {
      if (manual.current === controller) setState('error')
    } finally {
      clearTimeout(timer)
      if (manual.current === controller) manual.current = null
    }
  }
  return { automatic, toggle, temporary, bootstrap, state, check }
}
