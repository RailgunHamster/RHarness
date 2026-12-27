import { ClientSettings, useLightPalette } from './client-settings.tsx'
import { GlobalContextMenu } from './context-menu.tsx'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FederationView } from './federation.tsx'
import { Modal } from './controls.tsx'
import { useGlobalInputDrafts } from './panel-draft.ts'
import { useAppNavigation } from './app-back.ts'
import { HtmlPreview } from './html-preview.tsx'
import { MarkdownText, type OpenMarkdownEventDetail } from './markdown-view.tsx'
import { standaloneFetch } from './node-api.ts'
import controls from './shared-controls.css?raw'
import styles from './rteam.css?raw'

function DocumentReader() {
  const [target, select] = useState<OpenMarkdownEventDetail>()
  const [doc, update] = useState<{ content: string; resolvedPath: string; sourceNode?: string }>()
  const [failure, fail] = useState('')
  const [raw, toggle] = useState(false)
  useEffect(() => {
    const open = (e: Event) => {
      select((e as CustomEvent<OpenMarkdownEventDetail>).detail)
      update(undefined)
      fail('')
      toggle(false)
    }
    window.addEventListener('rharness:open-markdown', open)
    return () => window.removeEventListener('rharness:open-markdown', open)
  }, [])
  useEffect(() => {
    if (!target) return
    const cancel = new AbortController()
    const params = new URLSearchParams({ path: target.path, base: target.basePath ?? '', node: target.sourceNode ?? '' })
    standaloneFetch<NonNullable<typeof doc>>('markdown/read?' + params, 'GET', undefined, cancel.signal)
      .then(value => { if (!cancel.signal.aborted) update(value) })
      .catch(error => { if (!cancel.signal.aborted) fail(String(error)) })
    return () => cancel.abort()
  }, [target])
  return <Modal open={!!target} className="team-reader" title={target?.path ?? ''} closeLabel="关闭" onClose={() => select(undefined)}>
    {doc ? <>
      <button className="dt-btn dt-btn-outline" onClick={() => toggle(!raw)}>{raw ? '预览' : '源码'}</button>
      {raw || !/\.(md|markdown|html?)$/i.test(doc.resolvedPath) ? <pre>{doc.content}</pre> :
        /\.html?$/i.test(doc.resolvedPath) ? <HtmlPreview source={doc.content} /> :
        <MarkdownText text={doc.content} basePath={doc.resolvedPath} sourceNode={doc.sourceNode} />}
    </> : failure || '读取中…'}
  </Modal>
}

export function RTeam() {
  useGlobalInputDrafts()
  useAppNavigation()
  const [settings, setSettings] = useState(false)
  const palette = useLightPalette('jade')
  return <main className="team">
    <span hidden className="dt-palette" data-palette={palette.selected} />
    <style>{controls + '\n' + styles}</style>
    <ClientSettings palette={palette} product="RTeam" zh open={settings} close={() => setSettings(false)} />
    <FederationView lang="zh" onClientSettings={() => setSettings(true)} />
    <DocumentReader />
    <GlobalContextMenu lang="zh" />
  </main>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<RTeam />)
