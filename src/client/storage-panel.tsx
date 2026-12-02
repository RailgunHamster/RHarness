import { useEffect, useRef, useState } from 'react'
import type { Disk, Snapshot } from '../app/storage-health.ts'
import { Button } from './controls.tsx'
import { standaloneFetch, type Lang } from './standalone-api.ts'

type Node = {id:string; name:string; snapshot?:Snapshot; history?:Snapshot[]; error?:string}
const date = (at: string) => new Date(at).toLocaleString()
const gib = (n: number) => (n / (1024 ** 3)).toFixed(1) + ' GiB'
const attrs: Record<string,string> = {'5':'05','196':'C4','197':'C5','198':'C6','199':'C7'}
function testStatus(d: Disk, zh: boolean) {
  if (d.remaining !== undefined) return (zh ? '自检中，剩余 ' : 'Remaining ') + d.remaining + '%'
  return [d.test, d.testHours !== undefined && (zh ? '通电小时 ' : 'Power-on hours ') + d.testHours].filter(Boolean).join(' · ') || (zh ? '无自检记录' : 'No self-test recorded')
}

export function StoragePanel({lang, target, device}: {lang:Lang;target?:string;device?:string}) {
  const zh = lang === 'zh'
  const [open,setOpen] = useState(!!target)
  const [nodes,setNodes] = useState<Node[]>([])
  const [selected,setSelected] = useState(target ?? '')
  const [detail,setDetail] = useState<Node>()
  const [busy,setBusy] = useState(false), [error,setError] = useState('')
  const request = useRef<AbortController | null>(null)
  async function read(id: string, refresh: boolean) {
    request.current?.abort()
    const c = new AbortController()
    request.current = c
    setBusy(true); setError('')
    try {
      const path = 'storage/' + (refresh ? 'refresh' : 'health') + '?node=' + encodeURIComponent(id)
      const result = await standaloneFetch<Node>(path,refresh ? 'POST' : 'GET',undefined,c.signal)
      if (!c.signal.aborted) { setDetail(result); setError(result.error ?? '') }
    } catch(e) { if (!c.signal.aborted) setError(String(e)) }
    finally { if (!c.signal.aborted) setBusy(false) }
  }
  useEffect(() => {
    if (!open) return
    const c = new AbortController()
    standaloneFetch<{nodes:Node[]}>('storage/health','GET',undefined,c.signal).then(result => {
      if (c.signal.aborted) return
      setNodes(result.nodes); const n = result.nodes.find(n => n.id === target) ?? result.nodes[0]
      if (n) { setSelected(n.id); setDetail(n); void read(n.id,false) }
    }).catch(e => { if (!c.signal.aborted) setError(String(e)) })
    return () => { c.abort(); request.current?.abort() }
  },[open,target])
  const s = detail?.snapshot
  return <section className="dt-form dt-block dt-storage">
    <button type="button" className="dt-storage-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{zh ? '存储健康' : 'Storage health'} <span aria-hidden>{open ? '▴' : '▾'}</span></button>
    {open && <>
      <div className="dt-row-buttons">{!target && <select aria-label={zh ? '存储节点' : 'Storage node'} value={selected} onChange={e => {
        const id=e.target.value; setSelected(id); setDetail(nodes.find(n=>n.id===id)); void read(id,false)
      }}>{nodes.map(n=><option key={n.id} value={n.id}>{n.name}</option>)}</select>}
        <Button disabled={busy || !selected} size="sm" variant="outline" onClick={() => void read(selected,true)}>{busy ? (zh ? '读取中…' : 'Reading…') : (zh ? '刷新存储数据' : 'Refresh storage')}</Button>
      </div>
      {error && <p role="status" className="dt-network-warning">{error}{s && (zh ? ' · 显示上次快照' : ' · Showing cached data')}</p>}
      {!s && !busy && <small>{zh ? '尚无观测。点击刷新存储数据。' : 'No snapshot yet. Refresh to collect one.'}</small>}
      {s && <><small>{zh ? '上次采集' : 'Last collected'} · {date(s.at)}</small>
        {s.pools.map(p=><div key={p.layout+p.name}><strong>{p.name}</strong> · {p.layout} · {p.status}</div>)}
        {s.volumes.map(v=><span key={v.name}>{v.name} · {gib(v.free)} / {gib(v.total)} {zh ? '可用 / 总量' : 'free / total'}</span>)}
        {s.disks.filter(d=>!device || device === d.id).map(d=>{
          const prior = detail?.history?.slice(1).flatMap(h=>h.disks.filter(p=>p.id===d.id && p.state==='awake'))[0]
          return <div className="dt-storage-disk" key={d.id}><strong>{d.model} · {d.slot}</strong>
            <span>{d.state==='standby' ? (zh?'待机 · 保留上次读数':'Standby · last reading') : d.state==='unavailable' ? (zh?'无法读取':'Unavailable') : d.passed===true ? (zh?'SMART 通过':'SMART passed') : d.passed===false ? (zh?'SMART 失败':'SMART failed') : 'SMART ?'} {d.temperature !== undefined && ' · '+d.temperature+' °C'}</span>
            <span>{Object.entries(d.counters).map(([a,v])=>attrs[a]+' = '+v+(prior?.counters[a] !== undefined && prior.counters[a] !== v ? ' ('+prior.counters[a]+' → '+v+')':'')).join('　')}</span>
            {d.requested && <span>{date(d.requested.startedAt)} · {d.requested.type} · {zh ? ({started:'已启动',running:'正在自检',passed:'自检通过',failed:'自检失败','check-log':'尚无可归属本次的完成记录'})[d.requested.state] : d.requested.state}</span>}
            <span>{testStatus(d,zh)}</span>{d.error && <small>{d.error}</small>}{d.observed && <small>{date(d.observed)}</small>}
          </div>
        })}{s.notes.map(note=><small key={note}>{note}</small>)}
        {(detail?.history?.length ?? 0)>1 && <details><summary>{zh?'最近采集记录':'Recent observations'}</summary>{detail!.history!.slice(0,30).map(h=><p key={h.at}>{date(h.at)} · {h.disks.map(d=>d.model+' · '+d.state+' · 05='+ (d.counters['5'] ?? '—')).join(' / ')}</p>)}</details>}
      </>}
    </>}
  </section>
}
