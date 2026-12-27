import { useEffect, useRef, useState } from 'react'
import type { HistoryPage, HistoryRequest } from '../app/federation-history.ts'
import type { NativeView } from '../app/federation-types.ts'
import { collectResources, resourceKey as keyOf, type ConversationResource as Item, type ResourceKind } from '../app/federation-resources.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { HtmlPreview } from './html-preview.tsx'
import { buildAssetUrl } from './markdown-view.tsx'
import { standaloneFetch } from './node-api.ts'
import { CustomVideoPlayer, VideoThumbnail } from './video-player.tsx'

const categories = {
  all: ['全部', 'All'], image: ['图片', 'Images'], video: ['视频', 'Videos'], audio: ['音频', 'Audio'],
  html: ['网页', 'HTML'], document: ['文档', 'Documents'], file: ['文件', 'Files'],
}
type Filter = 'all' | ResourceKind
type Props = { view: NativeView; zh: boolean; close: () => void; jump: (seq: number) => void }
const remote = (item: Item) => /^https?:\/\//i.test(item.path)
const typeLabel = (item: Item) => item.kind === 'html' ? (item.label === 'SVG' ? 'SVG' : 'HTML')
  : item.path.split(/[?#]/)[0]?.match(/\.([\w]{1,8})(?::\d+)?$/)?.[1]?.toUpperCase() ?? item.kind.toUpperCase()

async function history(id: string, page: HistoryRequest, signal: AbortSignal) {
  const result = await standaloneFetch<{ history: HistoryPage }>('federation/history', 'POST', { id, page },
    AbortSignal.any([signal, AbortSignal.timeout(35000)]))
  return result.history
}

function Preview({ item, view, zh, thumb = false }: Pick<Props,'view'|'zh'> & { item: Item; thumb?: boolean }) {
  const holder = useRef<HTMLSpanElement>(null)
  const [content, setContent] = useState<string>()
  const [failed, setFailed] = useState(false)
  const unavailable = zh ? '预览不可用' : 'Preview unavailable'
  const embedded = item.inline !== undefined
  const needsText = !thumb && !remote(item) && (item.kind === 'html' || item.kind === 'document')
  const fetchSource = embedded ? !thumb || item.kind === 'image' : needsText
  useEffect(() => {
    if (!fetchSource) return
    const cancel = new AbortController()
    const { signal } = cancel
    async function read() {
      try {
        const params = new URLSearchParams({path: item.path, base: view.cwd ?? '', node: item.node ?? view.deviceName ?? ''})
        const value = item.inline !== undefined
          ? (await history(view.id, {mode: 'resource', seq: item.seq, index: item.inline}, signal)).source
          : (await standaloneFetch<{content: string}>('markdown/read?' + params, 'GET', undefined,
              AbortSignal.any([signal, AbortSignal.timeout(25000)]))).content
        if (value === undefined) throw Error(unavailable)
        if (!signal.aborted) setContent(value)
      } catch { if (!signal.aborted) setFailed(true) }
    }
    let observer: IntersectionObserver | undefined
    if (thumb && holder.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) { observer?.disconnect(); void read() }
      })
      observer.observe(holder.current)
    } else void read()
    return () => { cancel.abort(); observer?.disconnect() }
  }, [view.id, view.cwd, view.deviceName, item.node, item.path, item.seq, item.inline, fetchSource, thumb, unavailable])
  if (failed) return <span className="rf-resource-placeholder">{unavailable}</span>
  if (fetchSource && content === undefined) return <span ref={holder} className="rf-resource-placeholder">{zh ? '加载中…' : 'Loading…'}</span>
  const src = embedded ? content : buildAssetUrl(item.path, view.cwd, item.node ?? view.deviceName)
  if (thumb && (remote(item) || !['image', 'video'].includes(item.kind))) {
    return <span className="rf-resource-placeholder" data-kind={item.kind}>{typeLabel(item)}{remote(item) && ' ↗'}</span>
  }
  if (item.kind === 'image') return <img alt="" loading={thumb ? 'lazy' : 'eager'} src={src} referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  if (item.kind === 'video' && src) return thumb ? <span className="rf-video-still"><VideoThumbnail src={src} /><Icon name="play" size={20} /></span> : <CustomVideoPlayer src={src} title={item.label} />
  if (item.kind === 'audio') return <audio controls src={src} preload="metadata" onError={() => setFailed(true)} />
  if (content !== undefined) return item.kind === 'html' ? <HtmlPreview source={content} /> : <pre>{content}</pre>
  return <a href={src} target="_blank" rel="noopener noreferrer">{zh ? '打开文件' : 'Open file'} ↗</a>
}

export function ResourceLibrary({ view, zh, close, jump }: Props) {
  const [items, setItems] = useState(() => collectResources(view.messages))
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, select] = useState<Item>()
  const [request, setRequest] = useState({offset: 0})
  const [next, setNext] = useState<number>()
  const [state, update] = useState<'loading'|'ready'|'partial'|'error'>('loading')
  const grid = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const visible = filter === 'all' ? items : items.filter(item => item.kind === filter)
  const position = selected ? visible.findIndex(item => keyOf(item) === keyOf(selected)) : -1
  const prev = visible[position - 1], following = position < 0 ? undefined : visible[position + 1]
  const lang = zh ? 0 : 1
  const title = zh ? '对话资源' : 'Conversation resources'
  useEffect(() => {
    const cancel = new AbortController()
    update('loading')
    void history(view.id, {mode: 'resources', offset: request.offset}, cancel.signal).then(page => {
      if (cancel.signal.aborted) return
      if (!page.resources) throw Error()
      const resources = page.resources
      setItems(old => {
        if (!request.offset) return resources
        const keys = new Set(old.map(keyOf))
        return old.concat(resources.filter(item => !keys.has(keyOf(item))))
      })
      setNext(page.nextOffset)
      update(page.incomplete ? 'partial' : 'ready')
    }).catch(() => { if (!cancel.signal.aborted) update('error') })
    return () => cancel.abort()
  }, [view.id, request])
  useEffect(() => {
    if (!selected) return
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest('input, video, audio, [role=slider]')) return
      if (e.key === 'ArrowLeft' && prev) select(prev)
      if (e.key === 'ArrowRight' && following) select(following)
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [selected, prev, following])
  function back() {
    if (!selected) return close()
    select(undefined)
    requestAnimationFrame(() => opener.current?.focus({preventScroll:true}))
  }
  const original = zh ? '原消息' : 'Message'
  return <Modal open title={selected?.label || title} className="rf-dialog rf-library"
    closeLabel={selected ? (zh ? '返回资源' : 'Back to resources') : (zh ? '关闭' : 'Close')} onClose={back}>
    <div hidden={!!selected} className="rf-library-index">
      <div className="rf-resource-tabs">
        {(Object.keys(categories) as Filter[]).map(k => {
          const count = k === 'all' ? items.length : items.filter(item => item.kind === k).length
          return count || k === 'all' || filter === k ? <button type="button" key={k} aria-pressed={filter === k}
            onClick={() => { setFilter(k); if (grid.current) grid.current.scrollTop = 0 }}>
            {categories[k][lang]} <small>{count}</small>
          </button> : null
        })}
      </div>
      <div className="rf-library-scroll" ref={grid}>
        <div className="rf-resource-grid">
          {visible.map(item => <article key={keyOf(item)}>
            <button type="button" className="rf-resource-open" title={item.path || item.label} onClick={e => {
              opener.current = e.currentTarget
              select(item)
            }}>
              <Preview item={item} view={view} zh={zh} thumb />
              <strong>{item.label || categories[item.kind][lang]}</strong>
            </button>
            <div><small>{typeLabel(item)} · {new Date(item.at).toLocaleDateString(zh ? 'zh-CN' : 'en', {month:'numeric', day:'numeric'})}</small>
              <button type="button" onClick={() => jump(item.seq)}>{original} ↗</button></div>
          </article>)}
        </div>
        <div role="status">
          {state === 'loading' && (zh ? '正在查找对话资源…' : 'Finding resources…')}
          {state === 'ready' && !visible.length && (zh ? '没有找到资源' : 'No resources found')}
          {state === 'partial' && (zh ? '原生记录不完整' : 'Partial history')}
          {state === 'error' && <Button onClick={() => setRequest({...request})}>{zh ? '未能加载完整记录，重试' : 'Could not load all resources. Retry'}</Button>}
          {next !== undefined && state !== 'loading' && state !== 'error' && <Button onClick={() => setRequest({offset: next})}>{zh ? '加载更早的资源' : 'Load older resources'}</Button>}
        </div>
      </div>
    </div>
    {selected && <>
      <div className="rf-resource-preview"><Preview key={keyOf(selected)} item={selected} view={view} zh={zh} /></div>
      <div className="rf-resource-nav">
        <Button onClick={back}>{zh ? '返回' : 'Back'}</Button>
        <Button disabled={!prev} aria-label={zh ? '上一个' : 'Previous'} onClick={() => select(prev)}>←</Button>
        {position >= 0 && <span>{position + 1} / {visible.length}</span>}
        <Button disabled={!following} aria-label={zh ? '下一个' : 'Next'} onClick={() => select(following)}>→</Button>
        <Button onClick={() => jump(selected.seq)}>{original} ↗</Button>
      </div>
    </>}
  </Modal>
}
