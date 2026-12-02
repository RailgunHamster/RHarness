import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { RecordSummary, WorkspaceRecord } from '../app/workspace-records.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { StoragePanel } from './storage-panel.tsx'
import { standaloneFetch, type AssistantMessageInfo, type Lang } from './standalone-api.ts'

const labels = {
  draft: ['草稿', 'Draft'], review: ['待确认', 'Needs approval'], running: ['执行中', 'Running'],
  done: ['已执行', 'Completed'], dismissed: ['已取消', 'Dismissed'], uncertain: ['须核对结果', 'Verify outcome'],
}
function archivePreview(record: WorkspaceRecord, zh: boolean) {
  try {
    const { instance, notebookName, path, markdown, action } = JSON.parse(record.text)
    if (!['siyuan', 'siyuan-rh'].includes(instance) || ![notebookName, path, markdown].every(value => typeof value === 'string')) return
    const scope = instance === 'siyuan' ? (zh ? '家庭共用库' : 'Shared library') : (zh ? '个人私有库' : 'Private library')
    const url = record.state === 'done' && record.result && JSON.parse(record.result).url
    return <>
      <strong>{action === 'append' ? (zh ? '追加到笔记' : 'Append to note') : (zh ? '新建笔记' : 'Create note')}</strong>
      <span>{scope} · {notebookName} · {path}</span><pre>{markdown}</pre>
      {typeof url === 'string' && /^siyuan:\/\/blocks\/\d{14}-[a-z0-9]{7}$/.test(url) && <a href={url}>{zh ? '在思源中打开' : 'Open in SiYuan'}</a>}
    </>
  } catch { return }
}
export function useWorkspaceInbox(open: boolean) {
  const [items, setItems] = useState<RecordSummary[]>([])
  const [dismissed, setDismissed] = useState<RecordSummary[]>([])
  const [error, setError] = useState('')
  const request = useRef(0)
  const refresh = useCallback(async () => {
    const token = ++request.current
    try {
      const result = await standaloneFetch<{ items: RecordSummary[]; dismissed?: RecordSummary[] }>('workspace?view=' + (open ? 'inbox' : 'pending') + '&cards=1')
      if (!Array.isArray(result.items)) throw new Error('Invalid workspace response')
      if (token === request.current) { setItems(result.items); setDismissed(result.dismissed ?? []); setError('') }
    } catch (err) { if (token === request.current) setError(String(err)) }
  }, [open])
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!document.hidden) await refresh()
      if (active) timer = setTimeout(() => void poll(), 6000)
    }
    const onVisible = () => { if (!document.hidden) void refresh() }
    void poll()
    document.addEventListener('visibilitychange', onVisible)
    return () => { active = false; request.current++; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [refresh])
  return { items, dismissed, error, refresh }
}

export function WorkspaceApprovalButton({ count, lang, onClick }: { count: number; lang: Lang; onClick: () => void }) {
  const label = lang === 'zh' ? '草稿与确认' : 'Drafts & approvals'
  return <Button variant="outline" size="sm" className="dt-approval-trigger" data-pending={count > 0 || undefined}
    aria-haspopup="dialog" onClick={onClick}>
    {count > 0 && <Icon name="review" size={16} />}{label}
    <span aria-live="polite" aria-atomic="true">{count > 0 && <span className="dt-approval-count">{lang === 'zh' ? `${count} 待确认` : `${count} pending`}</span>}</span>
  </Button>
}

export const WorkspaceApprovals = createContext<{ cards: RecordSummary[]; open: (id: string) => void } | null>(null)

export function useMessageApprovals(conversation: string, replies?: AssistantMessageInfo[]) {
  const cards = useContext(WorkspaceApprovals)?.cards
  return useMemo(() => {
    const grouped = new Map<string, RecordSummary[]>()
    if (!cards?.length) return grouped
    const anchors = new Map<string, string>()
    for (const item of cards) {
      if (item.origin?.conversation === conversation) anchors.set(item.id, item.origin.messageId)
    }
    // A completed turn carries the exact tool receipt, including for proposals created before origin was recorded.
    if (replies) {
      const assistantItems = cards.filter(item => item.owner === 'claw-assistant-main')
      const receiptTools = new Map(assistantItems.map(item => [item.id, item.tool === 'meeting_followup' ? 'meeting_propose_followup' : item.tool]))
      const tools = new Set(receiptTools.values())
      for (const msg of replies) {
        if (!receiptTools.size) break
        if (!msg.bot) continue
        for (const call of msg.replyMeta?.toolCalls ?? []) {
          if (call.isError || !tools.has(call.name)) continue
          let receipt = call.output
          if (typeof receipt === 'string') {
            try { receipt = JSON.parse(receipt) } catch { continue }
          }
          if (!receipt || typeof receipt !== 'object' || !('state' in receipt) || receipt.state !== 'review'
            || !('id' in receipt) || typeof receipt.id !== 'string') continue
          if (receiptTools.get(receipt.id) === call.name) {
            anchors.set(receipt.id, msg.id)
            receiptTools.delete(receipt.id)
          }
        }
      }
    }
    for (const item of cards) {
      const anchor = anchors.get(item.id)
      if (!anchor) continue
      const group = grouped.get(anchor)
      if (group) group.push(item)
      else grouped.set(anchor, [item])
    }
    return grouped
  }, [cards, conversation, replies])
}

export function MessageApprovals({ items, lang, beforeOpen }: { items: RecordSummary[] | undefined; lang: Lang; beforeOpen?: () => void }) {
  const inbox = useContext(WorkspaceApprovals)
  if (!inbox || !items?.length) return null
  return <div className="dt-message-approvals">{items.map(item => <button type="button" key={item.id} className="dt-message-approval"
    data-state={item.state} aria-haspopup="dialog" onClick={() => { beforeOpen?.(); inbox.open(item.id) }}>
    <Icon name={item.state === 'dismissed' ? 'history' : 'review'} size={18} />
    <span><small>{item.state === 'dismissed' ? (lang === 'zh' ? '已取消' : 'Cancelled') : (lang === 'zh' ? '待你确认' : 'Approval needed')}</small><strong>{item.subject ?? item.title}</strong></span>
    <b>{item.state === 'dismissed' ? (lang === 'zh' ? '查看详情' : 'Details') : (lang === 'zh' ? '查看并确认' : 'Review')} <Icon name="chevron-right" size={14} /></b>
  </button>)}</div>
}

export function WorkspaceDocuments({ initialId, close, lang, inbox }: {
  initialId: string; close: () => void; lang: Lang; inbox: ReturnType<typeof useWorkspaceInbox>
}) {
  const zh = lang === 'zh'
  const { items, refresh } = inbox
  const [item, setItem] = useState<WorkspaceRecord>()
  const [loading, setLoading] = useState(Boolean(initialId))
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const dirty = title !== (item?.title ?? '') || text !== (item?.text ?? '')
  const mayLeave = () => !dirty || window.confirm(zh ? '放弃尚未保存的修改？' : 'Discard unsaved changes?')
  const show = useCallback((record?: WorkspaceRecord) => {
    setItem(record); setTitle(record?.title ?? ''); setText(record?.text ?? ''); setError('')
  }, [])
  const load = useCallback(async (id: string, revision?: number) => {
    const token = ++version.current
    setLoading(true)
    try { const value = await standaloneFetch<WorkspaceRecord>('workspace?id=' + encodeURIComponent(id) + (revision ? '&revision=' + revision : '')); if (version.current === token) show(value) }
    catch (err) { if (version.current === token) setError(String(err)) }
    finally { if (version.current === token) setLoading(false) }
  }, [show])
  useEffect(() => {
    if (initialId) void load(initialId)
    return () => { version.current++ }
  }, [initialId, load])
  const select = (id: string, revision?: number) => { if (mayLeave()) void load(id, revision) }
  const submit = async (decision?: boolean) => {
    setBusy(true); setError('')
    try {
      const saved = decision === undefined
        ? await standaloneFetch<WorkspaceRecord>('workspace/save', 'POST', { id: item?.id, base: item?.revision ?? 0, kind: item?.kind ?? 'document', title, text, evidence: item?.evidence ?? [] })
        : await standaloneFetch<WorkspaceRecord>('workspace/decide', 'POST', { id: item?.id, revision: item?.revision, approve: decision })
      show(saved)
    } catch (err) { setError(String(err)) }
    finally { await refresh(); setBusy(false) }
  }
  const download = async (record: WorkspaceRecord) => {
    try {
      const res = await fetch('/orchestrator/standalone/workspace/file?id=' + encodeURIComponent(record.id) + '&revision=' + record.revision, { headers: { 'x-orchestrator-request': '1' } })
      if (!res.ok) throw new Error('Download failed (' + res.status + ')')
      const url = URL.createObjectURL(await res.blob()), link = document.createElement('a')
      link.href = url; link.download = record.attachment!.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) { setError(String(err)) }
  }
  const state = item && labels[item.state][zh ? 0 : 1]
  const action = item?.kind === 'action'
  const archive = item?.tool === 'siyuan_archive' && archivePreview(item, zh)
  const summary = items.find(row => row.id === item?.id)
  const latest = Math.max(summary?.revision ?? 0, item?.revision ?? 0)
  return <Modal open title={zh ? '草稿与确认' : 'Drafts & approvals'} closeLabel={zh ? '关闭' : 'Close'}
    onClose={() => { if (!busy && mayLeave()) { show(); close() } }} className="dt-record-modal">
    <div className="dt-record-browser">
      <div className="dt-record-index">
        <Button variant="outline" disabled={busy} onClick={() => { if (mayLeave()) { version.current++; setLoading(false); show() } }}>{zh ? '新建文档' : 'New document'}</Button>
        {items.map(row => <button className="dt-record-link" key={row.id} type="button" data-pending={row.state === 'review' || undefined} aria-current={item?.id === row.id} disabled={busy} onClick={() => select(row.id)}>
          <strong>{row.subject ?? row.title}</strong><small>{labels[row.state][zh ? 0 : 1]} · v{row.revision}</small></button>)}
      </div>
      <div className="dt-record-editor">
        {loading ? <p role="status">{zh ? '正在读取…' : 'Loading…'}</p> : <>{item && <div className="dt-record-meta"><span>{state} · {item.owner}</span>
          <label>{zh ? '版本 ' : 'Revision '}<select value={item.revision} disabled={busy} onChange={e => void select(item.id, Number(e.target.value))}>
            {Array.from({ length: latest }, (_, i) => latest - i).map(v => <option key={v} value={v}>v{v}</option>)}</select></label></div>}
        {item?.attachment ? <><strong>{item.attachment.name}</strong><p>{item.text}</p><small>{item.attachment.validation} · {item.attachment.bytes.toLocaleString()} B</small>
          <Button variant="primary" onClick={() => void download(item)}>{zh ? '下载此版本' : 'Download this revision'}</Button></> : action ? <>{archive || <><strong>{summary?.subject ?? item.title}</strong><span>{zh ? '目标账户' : 'Destination'} · {item.target}</span><pre>{item.text}</pre></>}
          {item.tool === 'storage_run_selftest' && item.state === 'done' && item.target
            ? <><p role="status">{zh ? '已下发自检。刷新存储数据可查看硬盘报告的进度和结果。' : 'Self-test requested. Refresh storage for progress and results.'}</p>
                <StoragePanel key={item.id} lang={lang} target={item.target} device={JSON.parse(item.text).device} /></>
            : item.result && (!archive || item.state !== 'done') && <p role="status">{item.result}</p>}
          {item.state === 'review' && item.revision === latest && <div className="dt-row-buttons"><Button variant="primary" disabled={busy} onClick={() => void submit(true)}>{zh ? '确认执行此版本' : 'Approve this revision'}</Button>
          <Button variant="outline" disabled={busy} onClick={() => void submit(false)}>{zh ? '取消操作' : 'Dismiss'}</Button></div>}</>
          : <><label>{zh ? '标题' : 'Title'}<input value={title} disabled={busy} maxLength={200} onChange={e => setTitle(e.target.value)} /></label>
          <label>{zh ? '正文' : 'Text'}<textarea aria-label={zh ? '正文' : 'Text'} value={text} disabled={busy} rows={12} maxLength={240000} onChange={e => setText(e.target.value)} /></label>
          {item?.evidence.map((line,i) => <small key={i}>{line}</small>)}
          <Button variant="primary" disabled={busy || !dirty || !title.trim() || Boolean(item && item.revision < latest)} onClick={() => void submit()}>{zh ? '保存版本' : 'Save revision'}</Button></>}
        {item && latest > item.revision && <Button onClick={() => void select(item.id)}>{zh ? '打开最新版本' : 'Open latest revision'}</Button>}
        </>}
        {(error || inbox.error) && <p role="alert" className="dt-error">{error || inbox.error}</p>}
      </div>
    </div>
  </Modal>
}
