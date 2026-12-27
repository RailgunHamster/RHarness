import { useEffect, useRef, useState } from 'react'

const revisions = /^[0-9a-f]{64}$/
const events = ['pointerdown', 'pointerup', 'keydown', 'input', 'wheel', 'touchmove', 'submit', 'paste', 'drop', 'compositionstart', 'compositionend', 'focusin']

export function canSwitchClient() {
  if (document.hidden || navigator.onLine === false || document.fullscreenElement ||
    window.getSelection()?.isCollapsed === false ||
    document.querySelector('[role="dialog"], dialog[open], [data-update-busy="true"]')) return false
  const active = document.activeElement
  if (active?.matches('textarea, input, [contenteditable="true"]')) return false
  if (Array.from(document.querySelectorAll('video, audio')).some(media => !(media as HTMLMediaElement).paused)) return false
  return !Array.from(document.querySelectorAll('input[type="file"]')).some(el => (el as HTMLInputElement).files?.length)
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
    const options = { redirect: 'error', mode: 'same-origin', signal: controller.signal } as const
    try {
      const head = await fetch(path, { ...options, method: 'HEAD', cache: 'no-store' })
      const revision = head.headers.get('x-client-revision')
      pending = head.ok && revision && revisions.test(revision) && revision !== current ? revision : ''
      if (!pending || stopped || !idle()) return
      const asset = await fetch(path + '?v=' + pending, options)
      if (!asset.ok || asset.headers.get('x-client-revision') !== pending ||
        !asset.headers.get('content-type')?.includes('javascript')) return
      if (!(await asset.arrayBuffer()).byteLength || stopped || !idle()) return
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

export function useClientUpdates(product: 'RHarness' | 'RTeam', busy = false) {
  const blocked = useRef(busy)
  blocked.current = busy
  const [bootstrap, setBootstrap] = useState<string>()
  useEffect(() => {
    const path = product === 'RTeam' ? '/rteam-web.js' : '/standalone-web.js'
    const entry = document.querySelector<HTMLScriptElement>('script[src^="' + path + '?v="]')
    const current = entry && new URL(entry.src).searchParams.get('v')
    if (!current || !revisions.test(current)) return
    // Legacy shells hand APK downloads off to the browser. New shells handle this natively.
    if (/\bCordisAndroid\/1\b/.test(navigator.userAgent)) {
      const link = '/client-updates/' + product + '.apk'
      void fetch(link, { method: 'HEAD', redirect: 'error' }).then(response => {
        if (response.ok && response.headers.get('content-type')?.includes('package-archive')) setBootstrap(link)
      }).catch(() => {})
    }
    return watchClient(path, current, () => blocked.current, () => window.location.reload())
  }, [product])
  return bootstrap
}
