import { createElement, useEffect, useRef, useState } from 'react'
import '../../native/plugins/Assistant/UI/discovery.js'
import discoveryStyle from '../../native/plugins/Assistant/UI/discovery.css?raw'
import type { Lang } from './standalone-api.ts'
import { useBackAction } from './app-back.ts'

type DiscoveryElement = HTMLElement & { dismissPreview?: () => boolean }

export function DiscoveryView({ lang, active, onDraft, onBack }: {
  lang: Lang
  active: boolean
  onDraft: (text: string) => void
  onBack: () => void
}) {
  // Mount on first visit. Leaving the page suspends it without discarding edits.
  const [visited, setVisited] = useState(active)
  const ref = useRef<DiscoveryElement>(null)
  useBackAction(active, 15, () => {
    if (!ref.current?.dismissPreview?.()) onBack()
  })
  useEffect(() => {
    const host = ref.current
    if (!active || !host) return
    setVisited(true)
    function insert(event: Event) {
      const text = (event as CustomEvent<unknown>).detail
      if (event.target === host && typeof text === 'string' && text) onDraft(text)
    }
    host.addEventListener('rh-discovery-draft', insert)
    return () => host.removeEventListener('rh-discovery-draft', insert)
  }, [active, lang, onDraft])
  if (!active && !visited) return null
  return <>
    <style>{discoveryStyle}</style>
    {createElement('rh-discovery', { key: lang, ref, lang, hidden: active ? undefined : '', 'data-assistant': '' })}
  </>
}
