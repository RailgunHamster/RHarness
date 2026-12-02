import { useCallback, useEffect, useRef, useState } from 'react'
import type { LinkReading, NetworkHealth, NetworkReport } from '../app/node-connectivity.ts'
import { Button } from './controls.tsx'
import { standaloneFetch, type Lang, type WorkerNodeInfo } from './standalone-api.ts'

export function useNodeHealth(enabled: boolean) {
  const [health, setHealth] = useState<NetworkHealth>()
  const [failed, setFailed] = useState(false)
  const observe = useCallback((next: NetworkHealth) => {
    setHealth(previous => previous && previous.at > next.at ? previous : next)
    setFailed(false)
  }, [])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let pending = false
    async function refresh() {
      if (pending || document.hidden) return
      pending = true
      try {
        const next = await standaloneFetch<NetworkHealth>('network/health', 'GET', undefined, controller.signal)
        if (!Array.isArray(next?.row?.links) || !Array.isArray(next?.nodes)) throw new Error('invalid response')
        if (!controller.signal.aborted) observe(next)
      } catch {
        if (!controller.signal.aborted) { setHealth(undefined); setFailed(true) }
      } finally { pending = false }
    }
    function onVisibility() {
      if (!document.hidden) { setHealth(undefined); void refresh() }
    }
    void refresh()
    const timer = window.setInterval(refresh, 20_000)
    document.addEventListener('visibilitychange', onVisibility)
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility) }
  }, [enabled, observe])
  return { health: enabled ? health : undefined, failed, observe }
}

function stateText(state: LinkReading['state'] | undefined, zh: boolean) {
  switch (state) {
    case 'online': return zh ? '在线' : 'Online'
    case 'unreachable': return zh ? '不可达' : 'Unreachable'
    case 'unverified': return zh ? '未验证' : 'Unverified'
    case 'no-route': return zh ? '无入站地址' : 'No inbound address'
    default: return zh ? '未测' : 'Untested'
  }
}

export function NodeBadge({ node, health, lang }: { node: WorkerNodeInfo; health?: NetworkHealth; lang: Lang }) {
  const state = node.id === 'local' && health ? 'online' : health?.row.links.find(l => l.target === (node.deviceId ?? 'manual:' + node.id))?.state
  return <span className="dt-network-badge" data-state={state}>{stateText(state, lang === 'zh')}</span>
}

export function NodeConnectivityPanel({ lang, health, observe }: { lang: Lang; health?: NetworkHealth; observe: (next: NetworkHealth) => void }) {
  const zh = lang === 'zh'
  const [report, setReport] = useState<NetworkReport>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<{ source: string; target: string }>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function run() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true); setError(''); setSelected(undefined)
    try {
      const result = await standaloneFetch<NetworkReport>('network/test', 'POST', {}, controller.signal)
      if (!controller.signal.aborted) {
        setReport(result)
        observe({ self: result.self, nodes: result.nodes, row: result.row, at: result.row.links.map(l => l.at).sort().at(-1) ?? result.at })
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(String(e))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const name = (id: string) => report?.nodes.find(n => n.id === id)?.name ?? id
  const results = report?.rows.flatMap(row => row.links.filter(l => report.nodes.some(n => n.id === l.target)).map(link => ({ source: row.source, link }))) ?? []
  const slow = results.filter(r => r.link.median !== undefined).sort((a, b) => b.link.median! - a.link.median!)[0]
  const transfer = results.filter(r => r.link.downloadMbps !== undefined).sort((a, b) => a.link.downloadMbps! - b.link.downloadMbps!)[0]
  const detail = selected && results.find(r => r.source === selected.source && r.link.target === selected.target)?.link
  const problems = health?.row.links.filter(l => l.state !== 'online') ?? []
  return <section className="dt-form dt-block dt-network-panel" aria-label={zh ? '节点连接检测' : 'Node connectivity'}>
    <div className="dt-live-head"><div>
      <h3 className="dt-block-title">{zh ? '节点连接' : 'Node connectivity'}</h3>
      <p className="dt-hint">{zh ? '本机每 20 秒检查一次。点击检测可查看各节点之间的往返延迟和传输速度。' : 'This node checks every 20 seconds. Run a test for round-trip latency and transfer speed between nodes.'}</p>
    </div><Button variant="primary" size="sm" disabled={busy} onClick={() => void run()}>{busy ? (zh ? '检测中…' : 'Testing…') : (zh ? '检测' : 'Test connections')}</Button></div>
    {problems.length > 0 && <p role="status" className="dt-network-warning">{problems.map(l => (health?.nodes.find(n => n.id === l.target)?.name ?? l.target) + ' · ' + stateText(l.state, zh)).join(' / ')}</p>}
    {error && <p role="alert" className="dt-error">{error}</p>}
    {report && <>
      <p className="dt-hint">{zh ? '最近检测' : 'Last test'} · <time dateTime={report.at}>{new Date(report.at).toLocaleTimeString()}</time></p>
      {slow && <div>{zh ? '最高往返延迟' : 'Highest round-trip latency'} · {name(slow.source)} → {name(slow.link.target)} <strong>{slow.link.median} ms</strong></div>}
      {transfer && <div>{zh ? '最低下载速度' : 'Lowest download speed'} · {name(transfer.link.target)} → {name(transfer.source)} <strong>{transfer.link.downloadMbps} Mbps</strong></div>}
      {report.nodes.length < 2 ? <p className="dt-hint">{zh ? '当前仅有本机。添加节点后即可互测。' : 'Add a peer to test connections.'}</p> : <>
        <div className="dt-network-scroll"><table><caption>{zh ? '行是发起节点，列是目标节点。点击结果查看详情。' : 'Rows send, columns receive. Select a result for details.'}</caption>
          <thead><tr><th scope="col">{zh ? '发起节点' : 'From'}</th>{report.nodes.map(n => <th key={n.id} scope="col">{n.name}</th>)}</tr></thead>
          <tbody>{report.nodes.map(n => <tr key={n.id}><th scope="row">{n.name}</th>{report.nodes.map(target => {
            if (n.id === target.id) return <td key={target.id}>—</td>
            const link = results.find(r => r.source === n.id && r.link.target === target.id)?.link
            return <td key={target.id}>{link ? <button type="button" className="dt-network-badge" data-state={link.state}
              aria-label={n.name + ' → ' + target.name} aria-pressed={selected?.source === n.id && selected.target === target.id}
              onClick={() => setSelected({ source: n.id, target: target.id })}>{link.state === 'online' ? link.median + ' ms' : stateText(link.state, zh)}</button> : stateText(undefined, zh)}</td>
          })}</tr>)}</tbody></table></div>
        {report.missing.map(m => <small key={m.source} className="dt-hint">{name(m.source)} · {zh ? '未取得该节点的检测结果' : 'No report from this node'} ({m.reason})</small>)}
      </>}
      {selected && detail && <div className="dt-network-detail" aria-live="polite">
        <strong>{name(selected.source)} → {name(selected.target)} · {stateText(detail.state, zh)}</strong>
        {detail.endpoint && <code>{detail.endpoint}</code>}
        {detail.samples.length > 0 && <span>{zh ? 'HTTP 往返' : 'HTTP round trips'} · {detail.samples.join(' / ')} ms{detail.lost > 0 && ' · ' + (zh ? '失败次数 ' : 'Failed samples ') + detail.lost}</span>}
        {detail.downloadMbps !== undefined && <span>{zh ? '256 KiB 下载' : '256 KiB download'} · {detail.downloadMbps} Mbps</span>}
        {detail.queued !== undefined && <span>{zh ? '目标节点模型排队' : 'Queued model requests at target'} · {detail.queued}{!!detail.cooldownMs && ' · ' + (zh ? '冷却中 ' : 'Cooldown ') + Math.ceil(detail.cooldownMs / 1000) + ' s'}</span>}
        {detail.attempts.map((a, i) => <small key={i}>{a.url} · {a.error} ({a.ms} ms)</small>)}
        {detail.lastSuccess && <small>{zh ? '最近连通' : 'Last reached'} · {new Date(detail.lastSuccess).toLocaleString()}</small>}
      </div>}
    </>}
  </section>
}
