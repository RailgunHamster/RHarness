import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CollaborationSpace, NativeIndex, NativeSession, SpaceParticipant, SpaceTrackAuditor } from '../app/federation-types.ts'
import { Button, Icon, Input, Modal, Switch } from './controls.tsx'
import { SelectMenu } from './select-menu.tsx'
import { sessionComparator, type SessionSort } from './session-sort.ts'
import { SessionPickerModal } from './session-picker.tsx'
import { standaloneFetch, type Lang } from './node-api.ts'
import { usePersistedState } from './panel-draft.ts'

interface Row {
  session: NativeSession
  lead: boolean
  auditors: NativeSession[]
}

export function buildSessionGroups(spaces: CollaborationSpace[], sessions: NativeSession[]) {
  const live = new Map<string, NativeSession>()
  for (const s of sessions) {
    live.set(s.id, s)
    for (const ref of s.aliases ?? []) live.set(ref, s)
  }
  const grouped = new Set<string>()
  function resolve(p: SpaceParticipant | SpaceTrackAuditor): NativeSession {
    const session = live.get(p.sessionRef) ?? {
      id: p.sessionRef, title: p.name, running: false, deviceName: p.deviceName,
      deviceId: p.deviceId, nativeSessionId: p.nativeSessionId, runtime: p.runtime, model: p.model,
    }
    grouped.add(session.id)
    return session
  }
  const groups = spaces.map(space => {
    const rows = new Map<string, Row>()
    for (const t of space.tracks ?? []) {
      const session = resolve(t.executor)
      const row = rows.get(session.id) ?? { session, lead: false, auditors: [] as NativeSession[] }
      row.lead ||= space.leadRef === t.executor.sessionRef
      for (const a of t.auditors) {
        const auditor = resolve(a)
        if (!row.auditors.some(s => s.id === auditor.id)) row.auditors.push(auditor)
      }
      rows.set(session.id, row)
    }
    for (const p of space.participants) {
      const session = resolve(p)
      if (p.role === 'auditor' && [...rows.values()].some(r => r.auditors.some(a => a.id === session.id))) continue
      if (!rows.has(session.id)) rows.set(session.id, { session, lead: p.role === 'coordinator', auditors: [] })
    }
    // An explicitly added chat already has its own row, even when it audits another chat.
    for (const row of rows.values()) row.auditors = row.auditors.filter(a => !rows.has(a.id))
    return { space, rows: [...rows.values()] }
  })
  return { groups, ungrouped: sessions.filter(s => !grouped.has(s.id)) }
}

type Item = { session: NativeSession; from?: CollaborationSpace; trackId?: string }
type Drag = {item: Item; x:number; y:number; over?:string; remove?:boolean}
type Membership = (body:object) => Promise<boolean>

// Only pointer gestures started on this tree can change membership. Never
// interpret OS file drops, clipboard text or a foreign tab as a session ID.
function useMembershipDrag(tree: ReturnType<typeof buildSessionGroups>, zh:boolean, change?: Membership) {
  const [drag, setDrag] = useState<Drag>()
  const cancel = useRef<() => void>(() => {})
  const latest = useRef({tree,change})
  latest.current = {tree,change}
  useEffect(() => () => cancel.current(), [])
  function begin(e: ReactPointerEvent<HTMLDivElement>, item: Item) {
    if (!change || e.button !== 0 || e.isPrimary === false ||
        (e.pointerType !== 'mouse' && !(e.target as HTMLElement).closest('.rf-grip'))) return
    const list = e.currentTarget.closest<HTMLElement>('.rf-list')
    if (!list) return
    cancel.current()
    const start = {x:e.clientX,y:e.clientY,id:e.pointerId}
    let moving = false, frame = 0, last: PointerEvent | undefined
    const hit = (p:PointerEvent): Drag => {
      const x=p.clientX, y=p.clientY
      const element = document.elementFromPoint?.(x,y) ?? p.target as Element
      const node = element?.closest?.<HTMLElement>('[data-drop-space],[data-drop-out]')
      if (!node || !list.contains(node)) return {item,x,y}
      return {item,x,y,over:node.dataset.dropSpace,remove:node.hasAttribute('data-drop-out')}
    }
    const scroll = () => {
      if (!last) return
      const box=list.getBoundingClientRect()
      if (last.clientX>=box.left && last.clientX<=box.right && last.clientY>=box.top && last.clientY<=box.bottom) {
        const delta=last.clientY<box.top+36 ? -8 : last.clientY>box.bottom-40 ? 8 : 0
        if (delta) {list.scrollTop+=delta; setDrag(hit(last))}
      }
      frame=requestAnimationFrame(scroll)
    }
    const suppress = (event:MouseEvent) => {
      if (!list.contains(event.target as Node)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const move = (p:PointerEvent) => {
      if (p.pointerId!==start.id) return
      if (!moving && Math.hypot(p.clientX-start.x,p.clientY-start.y)<7) return
      p.preventDefault()
      last=p
      if (!moving) {
        moving=true
        list.classList.add('is-moving')
        document.addEventListener('click',suppress,true)
        frame=requestAnimationFrame(scroll)
      }
      setDrag(hit(p))
    }
    const stop = () => {
      document.removeEventListener('pointermove',move,true)
      document.removeEventListener('pointerup',up,true)
      document.removeEventListener('pointercancel',stop,true)
      document.removeEventListener('keydown',key,true)
      window.removeEventListener('blur',stop)
      if (moving) {
        cancelAnimationFrame(frame)
        list.classList.remove('is-moving')
        setDrag(undefined)
        // Keep only the synthetic click following this drop. Synchronous
        // unmount or another gesture must also release the document listener.
        const release=()=>document.removeEventListener('click',suppress,true)
        const id=setTimeout(release,0)
        cancel.current=()=>{clearTimeout(id);release()}
      } else cancel.current=()=>{}
    }
    const key=(ev:KeyboardEvent) => {if(ev.key==='Escape'){ev.preventDefault();ev.stopPropagation();stop()}}
    const up = (p:PointerEvent) => {
      if (p.pointerId!==start.id) return
      const drop=moving && hit(p)
      stop()
      const {tree,change}=latest.current
      if (!drop || !change) return
      const group=tree.groups.find(g=>g.space.id===drop.over)
      if (drop.remove && item.from && item.trackId) {
        const source=tree.groups.find(g=>g.space.id===item.from?.id)
        const track=source?.space.tracks?.find(t=>t.native && t.id===item.trackId)
        if (track && matchesRef(item.session,track.executor.sessionRef)) {
          void change({action:'remove_track',spaceId:source!.space.id,trackId:track.id,sessionRef:track.executor.sessionRef})
        }
      } else if (!drop.remove && group && !hasChat(group,item.session.id)) {
        if (group.space.shareHistory && !window.confirm(zh
          ? '「'+group.space.name+'」已允许 MCP 读取入组前的聊天记录。仍要加入这条对话吗？'
          : 'MCP can read earlier chat history in '+group.space.name+'. Add this chat?')) return
        void change({action:'add_sessions',spaceId:group.space.id,sessionRefs:[item.session.id]})
      }
    }
    cancel.current=stop
    document.addEventListener('pointermove',move,{capture:true,passive:false})
    document.addEventListener('pointerup',up,true)
    document.addEventListener('pointercancel',stop,true)
    document.addEventListener('keydown',key,true)
    window.addEventListener('blur',stop)
  }
  return {drag,begin}
}
const matchesRef=(s:NativeSession,ref:string) => s.id===ref || !!s.aliases?.includes(ref)
const hasChat=(group:{rows:Row[]},id:string) => group.rows.some(r=>r.session.id===id || r.auditors.some(a=>a.id===id))

export function SessionTree({ tree, order, matches, filtering, activeSpace, openSpace, addTo, change, render, zh }: {
  change?: Membership
  tree: ReturnType<typeof buildSessionGroups>
  order: SessionSort
  matches: (session: NativeSession) => boolean
  filtering: boolean
  activeSpace: string
  openSpace: (id: string) => void
  addTo: (space: CollaborationSpace) => void
  render: (s: NativeSession, label?: string) => ReactNode
  zh: boolean
}) {
  const [collapsed, setCollapsed] = usePersistedState<string[]>('fed:collapsed-groups', [])
  const { groups, ungrouped } = useMemo(() => {
    if (order === 'default') return tree
    const compare = sessionComparator(order, zh)
    // Sort siblings only. Each auditor stays under its executor.
    const groups = tree.groups.map(({space, rows}) => ({
      space,
      rows: rows.map(row => ({...row, auditors:[...row.auditors].sort(compare)}))
        .sort((a,b) => compare(a.session,b.session)),
      folder: {
        id:space.id, title:space.name, createdAt:space.createdAt, updatedAt:space.updatedAt,
        running:rows.some(row => row.session.running || row.auditors.some(a => a.running)),
      },
    }))
    if (!order.startsWith('device') && !order.startsWith('runtime')) {
      const folders = order.startsWith('project')
        ? sessionComparator(order === 'projectAsc' ? 'titleAsc' : 'titleDesc', zh) : compare
      groups.sort((a,b) => folders(a.folder,b.folder))
    }
    return {groups, ungrouped:[...tree.ungrouped].sort(compare)}
  }, [tree, order, zh])
  const toggle = (id: string) => setCollapsed(prev => prev.includes(id) ? prev.filter(k => k !== id) : [...prev, id])
  const rest = ungrouped.filter(matches)
  const {drag,begin}=useMembershipDrag(tree,zh,change)
  function entry(session:NativeSession, from?:CollaborationSpace, label?:string) {
    if (!change || !groups.length) return render(session,label)
    const trackId=from?.tracks?.find(t=>t.native && matchesRef(session,t.executor.sessionRef))?.id
    return <div key={session.id} className="rf-move-row" onPointerDown={e=>begin(e,{session,from,trackId})}
      onDragStart={e=>e.preventDefault()}>
      {render(session,label)}
      <span className="rf-grip" aria-hidden="true" title={zh?'拖到组名加入，拖到移出区退出':'Drag to a group or drop outside it'}
        onContextMenu={e=>{e.preventDefault();e.stopPropagation()}}>⠿</span>
    </div>
  }
  const over=groups.find(g=>g.space.id===drag?.over)
  return <>
    {drag && createPortal(<div className="rf-drag-bubble" style={{left:Math.max(6,Math.min(drag.x+12,window.innerWidth-225)),top:Math.max(6,drag.y-51)}}>
      {drag.remove && drag.item.trackId ? (zh?'移出此组':'Remove from group') : over
        ? hasChat(over,drag.item.session.id) ? (zh?'已在组内':'Already a member')
          : (zh?'加入 ':'Add to ')+over.space.name
        : drag.item.session.title}
    </div>,document.body)}
    {groups.map(({ space, rows }) => {
      const expanded = filtering || !collapsed.includes(space.id)
      const visible = rows.filter(row => matches(row.session) || row.auditors.some(matches))
      if (filtering && !visible.length && !drag) return null
      return <div key={space.id} className="rf-folder" data-drop-space={space.id}
        data-hover={drag?.over===space.id && !hasChat({rows},drag.item.session.id) || undefined}>
        <div className="rf-folder-head">
          <button type="button" aria-label={space.name + (zh ? ' 展开或收起' : ' toggle')} aria-expanded={expanded}
            disabled={filtering} onClick={() => toggle(space.id)}><Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></button>
          <button type="button" className="rf-session rf-folder-title" data-ctx-space-id={space.id}
            aria-current={activeSpace === space.id} title={space.name} onClick={() => openSpace(space.id)}>
            <Icon name="folder" size={16} /><span>{space.name}</span>
            <small>{visible.length}</small>
          </button>
          <button type="button" aria-label={(zh ? '添加对话到 ' : 'Add chats to ') + space.name}
            onClick={() => addTo(space)}><Icon name="plus" size={16} /></button>
        </div>
        {expanded && <div className="rf-folder-children">
          {visible.map(({ session, lead, auditors }) => <div key={session.id}>
            {matches(session) && entry(session,space,lead ? (zh ? '总负责人' : 'Lead') : undefined)}
            {!!auditors.length && <div className="rf-folder-audits">
              {auditors.filter(matches).map(a => entry(a,space,zh ? '审计员' : 'Auditor'))}
            </div>}
          </div>)}
        </div>}
      </div>
    })}
    {!!groups.length && !!rest.length && <button type="button" className="rf-ungrouped" data-drop-out="" aria-expanded={filtering || !collapsed.includes('_')}
      disabled={filtering} onClick={() => toggle('_')}>
      <Icon name={filtering || !collapsed.includes('_') ? 'chevron-down' : 'chevron-right'} size={14} />
      {zh ? '未分组' : 'Ungrouped'} <small>{rest.length}</small>
    </button>}
    {(!groups.length || filtering || !collapsed.includes('_')) && rest.map(s => entry(s))}
    {drag?.item.from && <div role="status" className="rf-drop-out" data-drop-out="" data-hover={drag.remove && !!drag.item.trackId}>
      {drag.item.trackId ? (zh?'移出「'+drag.item.from.name+'」':'Remove from '+drag.item.from.name)
        : (zh?'请先拆散任务线，再移出对话':'Split the track before removing this chat')}
    </div>}
  </>
}

export interface GroupDraft {
  refs: string[]
  target?: string
  edit?: CollaborationSpace
}

export function GroupDialog({ draft, index, lang, close, done, advanced, createChat }: {
  draft: GroupDraft
  index: NativeIndex
  lang: Lang
  close: () => void
  done: (id: string) => void
  advanced: () => void
  createChat: (id: string) => void
}) {
  const zh = lang === 'zh'
  const [refs, setRefs] = useState(draft.refs)
  const [target, setTarget] = useState(draft.target ?? '')
  const [name, setName] = useState(draft.edit?.name ?? '')
  const [goal, setGoal] = useState(draft.edit?.goal ?? '')
  const [shareHistory, setShareHistory] = useState(!!draft.edit?.shareHistory)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const spaces = index.spaces ?? []
  const existing = spaces.find(s => s.id === target)
  const members = new Set([...(existing?.tracks ?? []).map(t => t.executor.sessionRef), ...(existing?.participants ?? []).map(p => p.sessionRef)])
  const available = index.sessions.filter(s => !members.has(s.id) && !s.aliases?.some(a => members.has(a)))
  const selected = refs.filter(ref => !members.has(ref) && !index.sessions.find(s => s.id === ref)?.aliases?.some(a => members.has(a)))
  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const data = draft.edit ? { action: 'edit_group', spaceId: draft.edit.id, name: name.trim(), goal: goal.trim(), shareHistory }
        : target ? { action: 'add_sessions', spaceId: target, sessionRefs: selected }
          : { name: name.trim(), sessionRefs: selected }
      const result = await standaloneFetch<{ space: CollaborationSpace }>(
        'federation/' + (target || draft.edit ? 'space-action' : 'space-create'), 'POST', data, AbortSignal.timeout(30000))
      done(result.space.id)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  return <>
    <Modal open title={draft.edit ? (zh ? '空间设置' : 'Space settings') : (zh ? '对话分组' : 'Group chats')}
      className="rf-dialog" closeLabel={zh ? '关闭' : 'Close'} onClose={() => { if (!busy) close() }}>
      <form className="rf-form" onSubmit={e => { e.preventDefault(); void submit() }}>
        {!draft.edit && !!spaces.length && <SelectMenu ariaLabel={zh ? '目标空间' : 'Destination'} value={target} onChange={setTarget}
          options={[{ value: '', label: zh ? '新建协作空间' : 'New space' }, ...spaces.map(s => ({ value: s.id, label: s.name }))]} />}
        {!target && <label>{zh ? '空间名称' : 'Space name'}
          <Input autoFocus required maxLength={120} value={name} aria-label={zh ? '空间名称' : 'Space name'} placeholder="DemoEngine" onChange={e => setName(e.target.value)} />
        </label>}
        {draft.edit ? <>
          <label>{zh ? '项目目标（可选）' : 'Project goal (optional)'}
            <textarea rows={3} maxLength={8000} value={goal} onChange={e => setGoal(e.target.value)} />
          </label>
          <div className="rf-row"><strong>{zh ? '允许 MCP 按需读取历史' : 'Allow on-demand MCP history'}</strong>
            <Switch label="MCP history" checked={shareHistory} onChange={setShareHistory} />
          </div>
          <small>{zh ? '开启后，持有本节点 MCP 令牌的客户端可读取组内执行者对话（含入组前的消息）。仅随执行者显示的审计员不包含在内。' : 'MCP token holders can read member chat history, including earlier messages. Attached auditors are excluded.'}</small>
        </> : <>
          <div className="rf-row">
            <strong>{zh ? `已选 ${selected.length} 个对话` : `${selected.length} selected`}</strong>
            <Button type="button" size="sm" onClick={() => setPicking(true)}>{zh ? '选择对话' : 'Choose chats'}</Button>
            {existing && !selected.length && <Button type="button" size="sm" onClick={() => createChat(existing.id)}>{zh ? '新建对话' : 'New chat'}</Button>}
          </div>
          {refs.length > selected.length && <small>{zh ? '已跳过空间内已有的对话。' : 'Chats already in this space were skipped.'}</small>}
          {existing?.shareHistory && <small>{zh ? '此空间已允许 MCP 读取对话历史，包含入组前的消息。' : 'MCP history is enabled here, including messages from before joining.'}</small>}
          {!!selected.length && <div className="rf-chips">{selected.map(ref => <button key={ref} type="button" className="rf-group-chip"
            onClick={() => setRefs(prev => prev.filter(x => x !== ref))}>{index.sessions.find(s => s.id === ref)?.title || ref} ×</button>)}</div>}
          <small>{zh ? '保留原生对话和审计关系。分组不会发消息或启动任务。' : 'Keeps chats and audit bindings intact without sending messages or starting tasks.'}</small>
          {!target && !refs.length && <Button type="button" size="sm" variant="ghost" onClick={advanced}>{zh ? '高级创建 · 自举与任务线' : 'Advanced · bootstrap and tracks'}</Button>}
        </>}
        {error && <div role="alert" className="rf-banner">{error}</div>}
        <div className="rf-actions">
          <Button type="button" onClick={close} disabled={busy}>{zh ? '取消' : 'Cancel'}</Button>
          <Button type="submit" variant="primary" disabled={busy || (target ? !selected.length || !existing : !name.trim())}>
            {draft.edit ? (zh ? '保存' : 'Save') : target ? (zh ? '加入空间' : 'Add to space') : (zh ? '创建空间' : 'Create space')}
          </Button>
        </div>
      </form>
    </Modal>
    <SessionPickerModal mode="multi" open={picking} onClose={() => setPicking(false)} sessions={available}
      devices={index.devices} values={selected} maxSelect={32} title={zh ? '选择组内对话' : 'Choose member chats'} zh={zh} lang={lang} onConfirm={setRefs} />
  </>
}
