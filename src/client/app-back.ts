import { useEffect, useRef } from 'react'

type Layer = { priority: number; close: () => void }
const layers = new Set<Layer>()

export function applicationBack() {
  let active: Layer | undefined
  for (const layer of layers) if (!active || layer.priority >= active.priority) active = layer
  active?.close()
  return !!active
}

export function useBackAction(enabled: boolean, priority: number, close: () => void) {
  const current = useRef(close)
  current.current = close
  useEffect(() => {
    if (!enabled) return
    const layer = { priority, close: () => current.current() }
    layers.add(layer)
    return () => { layers.delete(layer) }
  }, [enabled, priority])
}

export function clientSettingsLink() {
  return typeof navigator !== 'undefined' && /\bCordisAndroid\/[123]\b/.test(navigator.userAgent)
    ? '/__cordis_client__/settings' : undefined
}

export function useAppNavigation() {
  useEffect(() => {
    const shell = window as Window & { appBack?: typeof applicationBack }
    shell.appBack = applicationBack
    let start: { x: number; y: number } | undefined
    const down = (event: TouchEvent) => {
      start = undefined
      const point = event.touches[0]
      if (event.touches.length !== 1 || !point || point.clientX > 24 || event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable], [role=slider], video, pre, iframe')) return
      start = { x: point.clientX, y: point.clientY }
    }
    const cancel = () => { start = undefined }
    const up = (event: TouchEvent) => {
      const point = event.changedTouches[0]
      const origin = start
      cancel()
      if (!origin || !point || event.defaultPrevented || event.touches.length || window.getSelection()?.isCollapsed === false) return
      const distance = point.clientX - origin.x
      if (distance > 72 && distance > 2 * Math.abs(point.clientY - origin.y)) applicationBack()
    }
    window.addEventListener('touchstart', down, { passive: true })
    window.addEventListener('touchcancel', cancel)
    window.addEventListener('touchend', up, { passive: true })
    return () => {
      delete shell.appBack
      window.removeEventListener('touchstart', down)
      window.removeEventListener('touchcancel', cancel)
      window.removeEventListener('touchend', up)
    }
  }, [])
}
