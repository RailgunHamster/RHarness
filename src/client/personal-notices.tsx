import { useEffect, useState } from 'react'
import type { PersonalNotice } from '../app/personal-notices.ts'
import type { AssistantEvent } from '../app/assistant-events.ts'
import { Icon, Modal } from './controls.tsx'
import { formatSmartTimestamp, standaloneFetch, type Lang } from './standalone-api.ts'

const labels = {
  brief: { zh: '生活简报', en: 'Daily brief' },
  todo: { zh: '今日待办', en: 'Daily to-dos' },
  progress: { zh: 'K 线进度', en: 'K-line progress' },
  fit: { zh: 'K 线契合度', en: 'K-line fit report' },
}

// Resolve the exact occurrence on demand. Events and shared notifications remain text only.
function DiscoveryNoticeFrame({ notice, lang }: { notice: AssistantEvent; lang: Lang }) {
  type Pick = { id:string; firstSeenAt:string; frameId?:string; frameKind?:string; second:number }
  const [frame,setFrame] = useState<{src:string; pick:Pick}>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      const { candidates } = await standaloneFetch<{ candidates:Pick[] }>('discovery','GET',undefined,signal)
      const pick = candidates.find(x => x.id === notice.id && Date.parse(x.firstSeenAt) === Date.parse(notice.at))
      if (!pick?.frameId) return
      const data = await standaloneFetch<{id:string; image:string}>('discovery/frame','POST',{id:pick.frameId},signal)
      if (!signal.aborted && data.id === pick.frameId && data.image.startsWith('/9j/') && data.image.length <= 160000)
        setFrame({src:'data:image/jpeg;base64,' + data.image,pick})
    }
    void load().catch(() => {}) // The original text remains usable offline or after eviction.
    return () => controller.abort()
  }, [notice.id, notice.at])
  if (!frame) return null
  const { second, frameKind } = frame.pick
  const label = frameKind === 'recovered' ? (lang === 'zh' ? '按时间补取' : 'Recaptured') : (lang === 'zh' ? '命中画面' : 'Matched frame')
  return <figure style={{margin:'0 0 12px'}}>
    <img src={frame.src} alt={label} style={{display:'block',width:'100%',maxHeight:'50dvh',objectFit:'contain',borderRadius:8}} />
    <figcaption>{label} · {Math.floor(second / 60)}:{String(second % 60).padStart(2,'0')}</figcaption>
  </figure>
}

export function PersonalNotices({ lang, onDiscovery }: { lang: Lang; onDiscovery: () => void }) {
  const zh = lang === 'zh'
  const title = zh ? '助理提示' : 'Assistant notices'
  type Notice = PersonalNotice | (AssistantEvent & { originName?:string })
  const label = (item: Notice) => item.kind === 'event' ? item.title : labels[item.kind][lang]
  const [items, setItems] = useState<Notice[]>()
  const [partial, setPartial] = useState(false)
  const [discoveryOffline, setDiscoveryOffline] = useState(false)
  const [more, setMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [selected, setSelected] = useState<Notice>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let pending = false
    let queued = false
    async function refresh() {
      if (controller.signal.aborted || document.visibilityState === 'hidden') return
      if (pending) { queued = true; return }
      pending = true
      try {
        const feed = await standaloneFetch<{ items: Notice[]; partial?: boolean; discoveryOffline?: boolean }>('personal-notices', 'GET', undefined, controller.signal)
        if (!controller.signal.aborted) {
          setItems(feed.items); setFailed(false); setPartial(!!feed.partial); setDiscoveryOffline(!!feed.discoveryOffline)
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      } finally {
        pending = false
        if (queued) { queued = false; void refresh() }
      }
    }
    document.addEventListener('visibilitychange', refresh)
    document.addEventListener('rh-discovery-updated', refresh)
    const interval = window.setInterval(refresh, 120_000)
    void refresh()
    return () => {
      controller.abort()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
      document.removeEventListener('rh-discovery-updated', refresh)
    }
  }, [attempt])

  return <aside className="dt-personal-notices" aria-label={title} data-collapsed={collapsed}>
    <h2>
      <button type="button" aria-expanded={!collapsed} aria-controls="personal-notice-list"
        title={collapsed ? title : zh ? '收起提示' : 'Hide notices'} onClick={() => setCollapsed(!collapsed)}>
        <Icon name="inbox" /><span>{title}</span><Icon name={collapsed ? 'chevron-left' : 'chevron-right'} />
      </button>
    </h2>
    <button type="button" className="dt-discovery-link" onClick={onDiscovery}>
      <Icon name="compass" size={16} />{zh ? '主动发现' : 'Discovery'}<Icon name="chevron-right" size={15} />
    </button>
    <button type="button" className="dt-notice-toggle" aria-expanded={expanded} aria-controls="personal-notice-list" onClick={() => setExpanded(!expanded)}>
      <Icon name="inbox" />{title}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
    </button>
    <div id="personal-notice-list" className="dt-notice-list" data-expanded={expanded}>
      <button className="dt-textlink" type="button" onClick={() => setAttempt(n => n + 1)}>{zh ? '刷新提示' : 'Refresh notices'}</button>
      {failed && <div role="status" className="dt-hint">
        {zh ? '暂时无法更新提示。' : 'Notices could not be refreshed. '}
        <button type="button" className="dt-textlink" onClick={() => setAttempt(n => n + 1)}>{zh ? '重试' : 'Retry'}</button>
      </div>}
      {!failed && !discoveryOffline && !items?.length && <span className="dt-hint">{items
        ? (zh ? '近期暂无提示' : 'No recent notices')
        : (zh ? '正在读取…' : 'Loading…')}</span>}
      {partial && <small className="dt-hint">{zh ? '飞书简报暂不可用' : 'Feishu briefs unavailable'}</small>}
      {discoveryOffline && <small className="dt-hint">{zh ? '暂时无法读取主动发现提示，请稍后刷新。' : 'Discovery notices unavailable. Refresh later.'}</small>}
      {items?.slice(0, more ? 50 : 12).map(item => {
        const preview = item.kind === 'event' ? item.text.split('\n')[0] : item.text.split(/\r?\n| \| /).slice(1).find(line => line.trim())
        return <button type="button" className="dt-notice-row" key={item.id} onClick={() => setSelected(item)}>
          <strong>{item.kind === 'event' && <span className="dt-event-level" data-level={item.severity}>{({info:'ⓘ',warning:'⚠',critical:'!',recovery:'✓'})[item.severity]} </span>}{label(item)}</strong>
          {preview && <span className="dt-notice-preview">{preview}</span>}
          <time dateTime={item.at}>{formatSmartTimestamp(item.at, lang)}</time>
        </button>
      })}
      {(items?.length ?? 0) > 12 && <button type="button" className="dt-textlink" onClick={() => setMore(!more)}>{more ? (zh ? '收起' : 'Show less') : (zh ? '更多提示' : 'More notices')}</button>}
    </div>
    <Modal open={Boolean(selected)} title={selected ? label(selected) : title}
      className="dt-notice-dialog" closeLabel={zh ? '关闭' : 'Close'} onClose={() => setSelected(undefined)}
      description={selected && `${selected.kind === 'event' ? [selected.originName,selected.source,selected.severity].filter(Boolean).join(' · ') : zh ? '飞书' : 'Feishu'} · ${formatSmartTimestamp(selected.at, lang)}`}>
      {selected?.kind === 'event' && selected.type === 'discovery.news' &&
        <DiscoveryNoticeFrame key={selected.id + selected.at} notice={selected} lang={lang} />}
      <div className="dt-notice-text">{selected?.text}</div>
      {selected?.kind === 'event' && selected.type === 'discovery.news' &&
        selected.text.split('\n').filter(line => /^https:\/\/[^\s]+$/.test(line)).map(href =>
          <a href={href} key={href} rel="noopener noreferrer" target="_blank">{zh ? '打开来源 ↗' : 'Open source ↗'}</a>)}
      {selected?.kind === 'event' && selected.data !== undefined && <details><summary>{zh ? '事件数据' : 'Event data'}</summary><pre>{JSON.stringify(selected.data,null,2)}</pre></details>}
    </Modal>
  </aside>
}
