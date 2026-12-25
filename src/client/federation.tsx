import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AuditConfig, AuditState, NativeCreation, NativeIndex, NativeModel, NativeSession, NativeView } from '../app/federation-types.ts'
import { Button, Icon, Input, Modal, SegmentedControl, StateDot, Switch, Tag, useFollowOnResize } from './controls.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { formatSmartTimestamp, standaloneFetch, type Lang } from './standalone-api.ts'
import styles from './federation.css?raw'

type Models = { models: NativeModel[] }
type Pane = 'sessions' | 'chat' | 'audit'
type Mode = 'steer' | 'queue'
const api = 'federation/'
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const nameOf = (item: NativeSession) => item.title.trim() || item.id
const timestamp = (at: number, lang: Lang) => formatSmartTimestamp(new Date(at).toISOString(), lang)
const Markdown = memo(MarkdownText)

// Each endpoint returns a complete snapshot. Never append a partial reply or let a slow
// response replace another session. Schedule the next poll only after this one settles.
function useSnapshot<T extends NativeIndex | NativeView | Models>(path: string, refresh = 0, paused = false) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string; epoch?:number }>({ path })
  useEffect(() => {
    if (!path || paused) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      let delay = path === 'index' ? 6000 : 2000
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        const data = await standaloneFetch<T>(api + path, 'GET', undefined, signal)
        if (controller.signal.aborted) return
        if ('running' in data) {
          if (path !== `view?id=${encodeURIComponent(data.id)}`) throw new Error('DSH: session ID mismatch')
          if (data.running) delay = 850
        }
        setResult({ path, data, epoch:refresh })
      } catch (error) {
        if (!controller.signal.aborted) setResult(old => ({ path, error: errorText(error), data: old.path === path ? old.data : undefined }))
      }
      if (!controller.signal.aborted && path !== 'models') timer = setTimeout(load, delay)
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [path, refresh, paused])
  return result.path === path ? {...result,stale:paused || result.epoch !== refresh} : {path,stale:true}
}

function CreateSession({ zh, close, created }: { zh: boolean; close: () => void; created: (id: string) => void }) {
  const { data, error: modelError } = useSnapshot<Models>('models')
  const [title, setTitle] = useState(''), [cwd, setCwd] = useState('')
  const [choice, setChoice] = useState(''), [effort, setEffort] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const selected = choice ? data?.models[Number(choice)] : undefined
  const defaults = zh ? '跟随 DSH 默认设置' : 'Use DSH defaults'
  async function create() {
    if (busy) return
    setBusy(true); setError('')
    try {
      const { id } = await standaloneFetch<{ id: string }>(api + 'create', 'POST', {
        title: title.trim() || undefined, cwd: cwd.trim() || undefined,
        provider: selected?.provider, model: selected?.id, effort: effort || undefined,
      } satisfies NativeCreation, AbortSignal.timeout(30000))
      created(id)
    } catch (e) { setError(errorText(e)); setBusy(false) }
  }
  return <Modal open title={zh ? '新建 DSH 会话' : 'New DSH session'} closeLabel={zh ? '关闭' : 'Close'}
    onClose={() => { if (!busy) close() }} className="rf-dialog">
    <form className="rf-form" onSubmit={e => { e.preventDefault(); void create() }}>
      <label>{zh ? '标题（可选）' : 'Title (optional)'}<Input value={title} onChange={e => setTitle(e.target.value)} /></label>
      <label>{zh ? '工作目录（可选）' : 'Working directory (optional)'}
        <Input placeholder={defaults} value={cwd} onChange={e => setCwd(e.target.value)} /></label>
      <label>{zh ? '模型' : 'Model'}<select value={choice} onChange={e => { setChoice(e.target.value); setEffort('') }}>
        <option value="">{defaults}</option>
        {data?.models.map((model, i) => <option key={i} value={i}>{model.name || model.id} · {model.provider}</option>)}
      </select></label>
      {!!selected?.efforts.length && <label>{zh ? '推理强度' : 'Reasoning effort'}<select value={effort} onChange={e => setEffort(e.target.value)}>
        <option value="">{defaults}</option>{selected.efforts.map(value => <option key={value}>{value}</option>)}
      </select></label>}
      {modelError && <p role="alert">{zh ? '模型列表不可用，可使用默认设置。' : 'Model list unavailable. Defaults are still available.'} {modelError}</p>}
      {error && <p role="alert">{error}</p>}
      <Button type="submit" variant="primary" disabled={busy}>{busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建会话' : 'Create session')}</Button>
    </form>
  </Modal>
}

function History({ view, lang }: { view: NativeView; lang: Lang }) {
  const zh = lang === 'zh', feed = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  useFollowOnResize(feed, follow)
  useLayoutEffect(() => {
    if (follow && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [view.cursor, view.live, view.messages.length, follow])
  return <div className="rf-thread">
    <div className="rf-history" ref={feed} aria-label={zh ? '会话历史' : 'Message history'} tabIndex={0}
      onScroll={({ currentTarget: el }) => setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 48)}>
      {view.hasMore && <p>{zh ? '仅显示近期消息，完整历史请在 DSH 查看。' : 'Recent messages only. Open DSH for the full history.'}</p>}
      {!view.messages.length && !view.running && !view.live && <div className="rf-empty"><Icon name="message" size={24} />
        {zh ? '发送第一条消息，开始会话。' : 'Send a message to start this session.'}</div>}
      {view.messages.map(m => <article key={m.seq} data-role={m.role}>
        <div className="rf-byline"><strong>{m.role === 'user' ? (m.requestId && m.text.startsWith('[RH:') && m.text.split('\n',1)[0]?.includes(m.requestId) ? 'RHarness' : zh ? '你' : 'You') : 'DSH'}</strong><time>{timestamp(m.at, lang)}</time></div>
        <Markdown text={m.text} idPrefix={`rf-${m.seq}`} />
      </article>)}
      {(view.running || view.live) && <article className="rf-live">
        <div className="rf-byline"><strong>DSH</strong><StateDot state="ongoing" />{view.live ? (zh ? '回复中' : 'Responding') : (zh ? '执行中' : 'Working')}</div>
        {view.live && <Markdown text={view.live} idPrefix="rf-live" />}
      </article>}
    </div>
    {!follow && <Button size="sm" className="rf-latest" variant="outline" icon={<Icon name="chevron-down" />} onClick={() => setFollow(true)}>
      {zh ? '回到最新' : 'Jump to latest'}</Button>}
  </div>
}

const phases = {
  waiting: ['待验收', 'Waiting', 'neutral'], reviewing: ['审计中', 'Reviewing', 'info'], reworking: ['返工中', 'Reworking', 'info'],
  asked: ['待你决策', 'Decision needed', 'warning'], approved: ['已通过', 'Approved', 'success'],
  paused: ['已暂停', 'Paused', 'neutral'], error: ['审计异常', 'Review failed', 'danger'],
} as const

type Post = (endpoint: 'action' | 'bind' | 'send' | 'cancel', body: object) => Promise<boolean>
function AuditPanel({ id, index, lang, disabled, idle, open, post }: {
  id: string; index: NativeIndex; lang: Lang; disabled: boolean; idle: boolean; open: (id: string) => void; post: Post
}) {
  const zh = lang === 'zh'
  const [auditor, setAuditor] = useState(''), [prompt, setPrompt] = useState('')
  const [auto, setAuto] = useState(false), [maxReworks, setMax] = useState(2)
  const [confirm, setConfirm] = useState(false), [editing, setEditing] = useState('')
  const binding = index.bindings.find(b => b.executor === id || b.auditor === id)
  if (!binding || (binding.executor === id && editing === binding.auditor)) {
    const occupied = new Set(index.bindings.flatMap(b => [b.executor, b.auditor]))
    const options = index.sessions.filter(s => s.id !== id && !occupied.has(s.id))
    const target = binding?.auditor ?? options.find(s => s.id === auditor)?.id
    const autoLabel = zh ? '自动审计与返工' : 'Automatic review & rework'
    return <form className="rf-form" onSubmit={async e => {
      e.preventDefault()
      if (target && !disabled && await post('bind', { executor: id, auditor: target, prompt: prompt.trim(), auto, maxReworks: auto ? maxReworks : 0 } satisfies AuditConfig)) setEditing('')
    }}>
      {binding ? <p>{zh ? '保存后将作废上次审计结论。' : 'Saving will invalidate the previous review.'}</p> : <>
      <p>{zh ? '当前会话负责执行。选择另一个主会话作为审计员，独立检查交付结果。' : 'This session does the work. Choose another main session to review its output independently.'}</p>
      <label>{zh ? '审计员' : 'Auditor'}<select value={target ?? ''} onChange={e => setAuditor(e.target.value)}>
        <option value="">{zh ? '选择会话' : 'Choose a session'}</option>
        {options.map(s => <option key={s.id} value={s.id}>{nameOf(s)} · {s.id.slice(-6)}</option>)}
      </select></label>
      {!options.length && <p>{zh ? '暂无其他未绑定的会话。请先新建一个会话。' : 'No other unbound session. Create another session first.'}</p>}
      </>}
      <label>{zh ? '补充审核要求' : 'Extra review criteria'}<textarea rows={4} placeholder={zh ? '例如：核对测试结果与回滚步骤' : 'Example: check tests and rollback steps'}
        value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
      <p>{zh ? '送审会把本轮用户原文（含中途引导）、交付答复和审核要求发往所选会话及其模型服务。' : 'Review shares this turn’s user messages, delivery and criteria with the selected session and its model provider.'}</p>
      <div className="rf-row"><strong>{autoLabel}</strong><Switch label={autoLabel} checked={auto} onChange={setAuto} /></div>
      <p>{auto ? (zh ? '执行者在交付末尾单独写一行 [RH:DELIVER] 才会触发审计，普通聊天不会触发。' : 'Only a final line of [RH:DELIVER] triggers review, not ordinary chat.')
        : (zh ? '仅手动提交验收，不自动返工。' : 'Submit for review manually. No automatic rework.')}</p>
      {auto && <label>{zh ? '最多自动返工次数' : 'Maximum automatic reworks'}<select value={maxReworks} onChange={e => setMax(Number(e.target.value))}>
        {[0, 1, 2, 3, 4, 5].map(n => <option key={n}>{n}</option>)}</select></label>}
      <Button variant="primary" type="submit" disabled={!target || disabled}>{binding ? (zh ? '保存设置' : 'Save changes') : (zh ? '绑定审计员' : 'Bind auditor')}</Button>
      {binding && <Button onClick={() => setEditing('')}>{zh ? '取消' : 'Cancel'}</Button>}
    </form>
  }
  const { executor, phase, question, round, log } = binding
  const reviewing = id === binding.auditor, other = reviewing ? executor : binding.auditor
  const peer = index.sessions.find(s => s.id === other)
  const status = phases[phase]
  const action = (action: 'submit' | 'pause' | 'resume' | 'unbind') => post('action', { executor, action })
  return <div className="rf-form">
    <div className="rf-row"><Tag tone={status[2]}>{status[zh ? 0 : 1]}</Tag><small>{zh ? `返工 ${round} 次` : `${round} reworks`}</small></div>
    <div className="rf-peer">
      <small>{reviewing ? (zh ? '执行者' : 'Executor') : (zh ? '审计员' : 'Auditor')}</small><strong>{peer ? nameOf(peer) : other}</strong>
      <Button size="sm" variant="outline" icon={<Icon name={reviewing ? 'chevron-left' : 'message'} />} onClick={() => open(other)}>
        {reviewing ? (zh ? '返回执行会话' : 'Back to executor') : (zh ? '与审计员交流' : 'Chat with auditor')}</Button>
    </div>
    {phase === 'asked' && question && <Decision key={`${round}:${question}`} binding={binding} zh={zh} disabled={disabled} post={post} />}
    <p>{binding.auto ? (zh ? `自动审计 · 最多返工 ${binding.maxReworks} 次` : `Automatic review · up to ${binding.maxReworks} reworks`)
      : (zh ? '手动提交 · 不自动返工' : 'Manual review · no automatic rework')}</p>
    {binding.auto && <p>{zh ? '交付末尾单独一行 [RH:DELIVER] 触发审计。' : 'Only a final [RH:DELIVER] line triggers review.'}</p>}
    {binding.prompt && <details><summary>{zh ? '审核要求' : 'Review criteria'}</summary><p>{binding.prompt}</p></details>}
    {!reviewing && <>
      <Button variant="outline" size="sm" disabled={disabled} icon={<Icon name="settings" />} onClick={() => {
        setPrompt(binding.prompt); setAuto(binding.auto); setMax(binding.maxReworks); setEditing(binding.auditor)
      }}>{zh ? '修改审计设置' : 'Edit review settings'}</Button>
      <Button variant="primary" disabled={disabled || !idle || ['paused', 'reviewing', 'asked'].includes(phase)} onClick={() => void action('submit')}>
        {zh ? '提交验收' : 'Submit for review'}</Button>
      <div className="rf-row">
        <Button size="sm" disabled={disabled} icon={<Icon name={phase === 'paused' ? 'play' : 'pause'} />} onClick={() => void action(phase === 'paused' ? 'resume' : 'pause')}>
          {phase === 'paused' ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause')}</Button>
        <Button size="sm" disabled={disabled} onClick={() => setConfirm(true)}>{zh ? '解除绑定' : 'Unbind'}</Button>
      </div>
      <Modal open={confirm} title={zh ? '解除审计员绑定？' : 'Unbind this auditor?'} closeLabel={zh ? '关闭' : 'Close'} className="rf-dialog"
        onClose={() => setConfirm(false)} footer={<><Button onClick={() => setConfirm(false)}>{zh ? '取消' : 'Cancel'}</Button>
          <Button variant="primary" disabled={disabled} onClick={() => { setConfirm(false); void action('unbind') }}>{zh ? '确认解除' : 'Confirm unbind'}</Button></>} />
    </>}
    <strong className="rf-log-head">{zh ? '审计记录' : 'Review history'}</strong>
    {log.length ? <ol className="rf-log">{[...log].reverse().map((item, i) => <li key={`${item.at}-${i}`}>
      <time>{timestamp(item.at, lang)}</time><div>{item.text}</div></li>)}</ol> : <p>{zh ? '尚无记录' : 'No reviews yet'}</p>}
  </div>
}

function Decision({ binding, zh, disabled, post }: { binding: AuditState; zh: boolean; disabled: boolean; post: Post }) {
  const [text, setText] = useState('')
  return <div className="rf-decision rf-form">
    <Markdown text={binding.question!} idPrefix="rf-question" />
    <textarea rows={3} aria-label={zh ? '你的决定' : 'Your decision'} value={text} onChange={e => setText(e.target.value)} />
    <Button variant="primary" disabled={disabled || !text.trim()} onClick={() => void post('action', { executor: binding.executor, action: 'answer', text: text.trim() })}>
      {zh ? '提交决定' : 'Send decision'}</Button>
  </div>
}

function Pair({url,zh,done}:{url:string;zh:boolean;done:()=>void}) {
  const [code,setCode] = useState(''), [error,setError] = useState(''), [busy,setBusy] = useState(false)
  return <form className="rf-form rf-pair" onSubmit={async e=>{
    e.preventDefault(); if (busy) return
    setBusy(true); setError('')
    try {await standaloneFetch(api+'pair','POST',{code:code.trim()}); setCode(''); done()}
    catch (e) {setError(errorText(e))} finally {setBusy(false)}
  }}>
    <h2><Icon name="shield" />{zh?'配对本机 DSH':'Pair local DSH'}</h2>
    <p>{zh?'配对后可在此浏览器查看、回复和停止 DSH 主会话。配对有效期最长 24 小时，重启 RHarness 后需重新配对。':'Pair this browser to read, message and stop native sessions for up to 24 hours or until RHarness restarts.'}</p>
    <a target="_blank" rel="noopener noreferrer" href={url+'/api/rharness/code'}>{zh?'从已登录的 DSH 获取一次性配对码 ↗':'Get a one-time code from DSH ↗'}</a>
    <label>{zh?'配对码（两分钟内有效）':'Code (valid for two minutes)'}<Input autoComplete="off" value={code} placeholder="0123456789abcdef" onChange={e=>setCode(e.target.value)} /></label>
    <Button type="submit" disabled={busy || !/^[a-f\d]{16}$/i.test(code.trim())} variant="primary">{zh?'配对并查看会话':'Pair and view sessions'}</Button>
    {error && <p role="alert">{error}</p>}
  </form>
}

export type FederationMemory = { id?:string; paused?:boolean; drafts?:Map<string,string> }
export function FederationView({ lang, memory }: { lang: Lang; memory?:FederationMemory }) {
  const zh = lang === 'zh'
  const [id, setId] = useState(memory?.id ?? ''), [query, setQuery] = useState('')
  const [pane, setPane] = useState<Pane>('sessions'), [creating, setCreating] = useState(false)
  const [refresh, setRefresh] = useState(0), [paused, setPaused] = useState(memory?.paused ?? false)
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  const [drafts, setDrafts] = useState(memory?.drafts ?? new Map<string, string>())
  useEffect(()=>{ if (memory) Object.assign(memory,{id,paused,drafts}) },[memory,id,paused,drafts])
  const [mode, setMode] = useState<Mode>('steer')
  const { data: index, error: indexError, stale:indexStale } = useSnapshot<NativeIndex>('index', refresh, paused)
  const { data: view, error: viewError, stale:viewStale } = useSnapshot<NativeView>(id && !index?.pairing ? `view?id=${encodeURIComponent(id)}` : '', refresh, paused)
  const sessions = index?.sessions ?? [], draft = drafts.get(id) ?? ''
  const visible = sessions.filter(s => [s.title, s.cwd, s.id, s.model].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const active = view ?? sessions.find(s => s.id === id)
  const url = active?.url || index?.url
  const error = indexError || viewError
  const disabled = busy || paused || !!error || !view || viewStale || indexStale
  const reload = () => setRefresh(n => n + 1)
  const open = (next: string) => { setId(next); setPane('chat'); setMode('steer'); setFailure('') }
  const setDraft = (text: string) => setDrafts(old => new Map(old).set(id, text))
  const post: Post = async (endpoint, body) => {
    if (disabled) return false
    setBusy(true); setFailure('')
    try {
      await standaloneFetch(api + endpoint, 'POST', body, AbortSignal.timeout(30000))
      reload()
      return true
    } catch (e) { setFailure(errorText(e)); return false }
    finally { setBusy(false) }
  }
  async function send() {
    if (disabled || !draft.trim()) return
    if (await post('send', { id, text: draft.trim(), mode, requestId: crypto.randomUUID() })) setDraft('')
  }
  const search = zh ? '搜索标题或目录' : 'Search title or folder'
  const audit = zh ? '协作' : 'Review'
  const decision = index?.bindings.some(b => b.phase === 'asked' && (b.executor === id || b.auditor === id))
  if (index?.pairing && !indexError) return <section className="rh-federation"><style>{styles}</style><Pair url={index.url} zh={zh} done={reload} /></section>
  return <section className="rh-federation" aria-label={zh ? 'DSH 原生会话' : 'Native DSH sessions'}>
    <style>{styles}</style>
    {(error || paused) && <div className="rf-banner" role="alert">
      <div><strong>{paused ? (zh ? '已断开同步，DSH 中的任务仍可运行。' : 'Sync disconnected. DSH tasks can still run.')
        : (zh ? '连接失败，正在自动重试。' : 'Connection failed. Retrying automatically.')}</strong>
        {!paused && <><div>{error}</div><div>{zh ? '请在同一台电脑打开 RHarness，并在 DSH 插件设置中启用「RHarness 原生会话桥」。'
          : 'Open RHarness on the same computer and enable “RHarness 原生会话桥” in DSH plugin settings.'}</div></>}</div>
      <Button size="sm" variant="outline" onClick={() => { setPaused(false); reload() }}>{zh ? '重连' : 'Reconnect'}</Button>
    </div>}
    {failure && <div className="rf-banner" role="alert">{failure}<Button size="sm" onClick={() => setFailure('')}>{zh ? '关闭' : 'Dismiss'}</Button></div>}
    {id && <div className="rf-tabs"><SegmentedControl<Pane> label={zh ? '会话面板' : 'Panels'} value={pane} onChange={setPane} options={[
      { value: 'sessions', label: zh ? '会话' : 'Sessions' }, { value: 'chat', label: zh ? '对话' : 'Chat' }, { value: 'audit', label: audit + (decision ? ' •' : '') },
    ]} /></div>}
    <div className="rf-grid" data-pane={pane}>
      <aside className="rf-sessions">
        <header className="rf-row"><h2>{zh ? '本机会话' : 'Local sessions'}</h2>
          <Button size="sm" icon={<Icon name="refresh" />} disabled={paused} onClick={reload}>{zh ? '刷新' : 'Refresh'}</Button></header>
        <Button variant="primary" disabled={!index || !!indexError || paused || busy} icon={<Icon name="plus" />} onClick={() => setCreating(true)}>{zh ? '新建会话' : 'New session'}</Button>
        <Input type="search" icon={<Icon name="search" />} placeholder={search} aria-label={search} value={query} onChange={e => setQuery(e.target.value)} />
        <div className="rf-list">
          {!index && !error && <p>{zh ? '正在连接 DSH…' : 'Connecting to DSH…'}</p>}
          {index && !visible.length && <p>{query ? (zh ? '没有匹配的会话' : 'No matches') : (zh ? '还没有主会话' : 'No main sessions yet')}</p>}
          {visible.map(s => {
            const running = s.id === view?.id ? view.running : s.running
            return <button type="button" key={s.id} aria-current={s.id === id} className="rf-session" title={`${nameOf(s)}\n${s.cwd ?? s.id}`} onClick={() => open(s.id)}>
              <StateDot state={running ? 'ongoing' : 'idle'} /><span>{nameOf(s)}</span><small>{s.cwd || s.model || s.id}</small>
            </button>
          })}
        </div>
        <div className="rf-row rf-source"><small><StateDot state={paused ? 'idle' : indexError ? 'error' : index ? 'done' : 'ongoing'} /> DSH · {sessions.length}</small>
          {!paused && index && <div className="rf-actions"><Button size="sm" disabled={busy} onClick={() => setPaused(true)}>{zh ? '断开' : 'Disconnect'}</Button>
            <Button size="sm" disabled={busy} onClick={async()=>{
              try {await standaloneFetch(api+'unpair','POST',{});setDrafts(new Map());setId('');setPane('sessions');reload()}
              catch(e) {setFailure(errorText(e))}
            }}>{zh?'取消配对':'Unpair'}</Button></div>}</div>
      </aside>
      <section className="rf-chat">
        {!id ? <div className="rf-empty"><Icon name="session" size={32} /><h2>{zh ? 'DSH 原生会话' : 'Native DSH sessions'}</h2>
          <p>{zh ? '选择或新建一个主会话，在这里继续对话。' : 'Choose or create a main session to continue here.'}</p></div> : <>
          <header className="rf-row">
            <div className="rf-heading"><h2 title={active ? nameOf(active) : id}>{active ? nameOf(active) : id}</h2>
              <small title={active?.cwd}>{[active?.model, active?.cwd].filter(Boolean).join(' · ')}</small></div>
            {view && <Tag tone={view.running ? 'info' : 'neutral'}>{viewStale || error ? (zh?'历史快照':'Snapshot') : view.running ? (zh ? '运行中' : 'Running') : view.pending.length ? (zh ? '有待办' : 'Pending') : view.lastEnd && view.lastEnd !== 'completed' ? (zh?'未完成':'Incomplete') : (zh ? '等待输入' : 'Ready')}</Tag>}
            {url && /^https?:\/\//i.test(url) && <a href={url} target="_blank" rel="noopener noreferrer"><Icon name="external" size={14} />{zh ? '打开 DSH' : 'Open DSH'}</a>}
          </header>
          {view ? <History key={id} view={view} lang={lang} /> : <div className="rf-empty">{!error && !paused && (zh ? '正在读取会话…' : 'Loading session…')}</div>}
          <form className="rf-compose" onSubmit={e => { e.preventDefault(); void send() }}>
            <textarea rows={3} aria-label={zh ? '回复' : 'Reply'} placeholder={zh ? '发送消息，Shift + Enter 换行' : 'Message · Shift + Enter for a new line'}
              value={draft} readOnly={busy} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void send() }
              }} />
            <div className="rf-row">
              <SegmentedControl<Mode> label={zh ? '发送方式' : 'Delivery'} value={mode} onChange={setMode} options={[
                { value: 'steer', label: zh ? '即时引导' : 'Steer' }, { value: 'queue', label: zh ? '排队' : 'Queue' },
              ]} />
              {!!view?.pending.length && <small><a href={url} target="_blank" rel="noopener noreferrer">{zh ? `待办 ${view.pending.length} · 去 DSH 处理` : `${view.pending.length} pending · Open DSH`}</a></small>}
              <div className="rf-actions">
                {view?.running && <Button disabled={disabled} icon={<Icon name="stop" />} onClick={() => void post('cancel', { id })}>{zh ? '停止' : 'Stop'}</Button>}
                <Button type="submit" variant="primary" disabled={disabled || !draft.trim()} icon={<Icon name="send" />}>{zh ? '发送' : 'Send'}</Button>
              </div>
            </div>
          </form>
        </>}
      </section>
      <aside className="rf-audit">
        <h2><Icon name="shield" />{audit}</h2>
        {id && index ? <AuditPanel key={id} id={id} index={index} lang={lang} disabled={disabled}
          idle={!!view && !view.running && !view.pending.length} open={open} post={post} />
          : <p>{zh ? '选择执行会话后，可绑定另一个会话独立审计。' : 'Choose an executor to pair it with an independent auditor.'}</p>}
      </aside>
    </div>
    {creating && <CreateSession zh={zh} close={() => setCreating(false)} created={next => { setCreating(false); setQuery(''); open(next); reload() }} />}
  </section>
}
