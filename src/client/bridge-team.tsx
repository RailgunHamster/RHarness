import { useEffect, useRef, useState } from 'react'
import type { BridgeThreadView as BridgeThread, BridgeEvent, TeamRun, TeamActivityEvent } from '../app/bridge-team.ts'
import type { BridgeModels, BridgeRole } from '../app/model-profiles.ts'
import type { TeamOrigin } from '../app/teamwork-replica.ts'
import { Button, Icon, Input, Modal, StateDot, Tag, type IconName } from './controls.tsx'
import { InlineLiveAgentBubble } from './ui-slots.tsx'
import { ModelConfigModal, formatModelSummary } from './settings-kit.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { formatSmartTimestamp, standaloneFetch } from './standalone-api.ts'

type Summary = Pick<BridgeThread, 'id' | 'title' | 'branch' | 'paused'> & { origin?: TeamOrigin }
type Index = { threads: Summary[]; models: BridgeModels }
const teamKey = (t: Summary) => t.origin ? 'replicas/' + t.origin.deviceId + '/' + t.id : t.id
export function linkedTeamId() {
  return typeof window !== 'undefined' && /^#teamwork\/([a-f\d-]{36})$/i.exec(window.location.hash)?.[1] || ''
}
const roleNames = {
  bridge: ['协调员', 'Coordinator'],
  worker: ['执行员', 'Worker'],
  auditor: ['审计员', 'Auditor'],
} as const
const roles = ['bridge', 'worker', 'auditor'] as const
const roleIcons: Record<BridgeRole, IconName> = { bridge: 'message', worker: 'session', auditor: 'shield' }
const stages = {
  queued: ['待执行', 'Queued', 'quiet'],
  working: ['执行中', 'Working', 'info'],
  review: ['待审计', 'Awaiting audit', 'warning'],
  auditing: ['审计中', 'Auditing', 'warning'],
  publishing: ['正在保存', 'Publishing', 'info'],
  accepted: ['已通过', 'Accepted', 'success'],
} as const
function roleName(role: string, zh: boolean) {
  if (role === 'user') return zh ? '你' : 'You'
  if (role === 'system') return zh ? '系统' : 'System'
  return role in roleNames ? roleNames[role as BridgeRole][zh ? 0 : 1] : role
}
function requestId() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 15) | 64
  b[8] = (b[8]! & 63) | 128
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function ExecutionLog({ team, job, zh }: { team: string; job: string; zh: boolean }) {
  const [open, setOpen] = useState(false)
  const [pages, setPages] = useState([0])
  const [rows, setRows] = useState<BridgeEvent[]>([])
  const [revision, reload] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const abort = new AbortController()
    setRows([])
    setError('')
    standaloneFetch<{ events: BridgeEvent[] }>(
      'bridge/' + team + '?log=' + encodeURIComponent(job) + '&after=' + pages.at(-1),
      'GET',
      undefined,
      abort.signal,
    )
      .then((res) => {
        if (!abort.signal.aborted) setRows(res.events)
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(String(e))
      })
    return () => abort.abort()
  }, [open, pages, team, job, revision])
  return (
    <details className="tw-log" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{zh ? '详细执行记录' : 'Execution log'}</summary>
      {error && <p role="alert">{error}</p>}
      {open &&
        rows.map((e) => (
          <details key={e.seq}>
            <summary>
              {formatSmartTimestamp(e.at, zh ? 'zh' : 'en')} · {roleName(e.role, zh)} · {e.kind}
            </summary>
            <pre>{e.text}</pre>
          </details>
        ))}
      {open && (
        <div className="dt-row-buttons">
          <Button
            size="sm"
            variant="outline"
            disabled={pages.length === 1}
            onClick={() => setPages((p) => p.slice(0, -1))}
          >
            {zh ? '上一页' : 'Previous'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={rows.length < 40}
            onClick={() => setPages((p) => [...p, rows.at(-1)!.seq])}
          >
            {zh ? '下一页' : 'Next'}
          </Button>
          <Button size="sm" variant="outline" onClick={() => reload((n) => n + 1)}>
            {zh ? '刷新' : 'Refresh'}
          </Button>
        </div>
      )}
    </details>
  )
}
function Assignments({
  thread,
  local,
  events,
  lang,
  inspect,
}: {
  thread: BridgeThread
  local: boolean
  events: BridgeEvent[]
  lang: 'zh' | 'en'
  inspect?: (target: RoleTarget) => void
}) {
  const zh = lang === 'zh'
  const jobs = thread.jobs
  const accepted = jobs.filter((j) => j.stage === 'accepted').length
  return (
    <section className="tw-card" aria-labelledby="tw-jobs">
      <div className="tw-section-head">
        <h3 id="tw-jobs">{zh ? '工单进度' : 'Assignments'}</h3>
        {!!jobs.length && (
          <span>
            {accepted} / {jobs.length} {zh ? '已通过' : 'accepted'}
          </span>
        )}
      </div>
      {jobs.length ? (
        <>
          <progress
            className="tw-progress"
            value={accepted}
            max={jobs.length}
            aria-label={zh ? '已通过工单' : 'Accepted assignments'}
          />
          {jobs.map((j) => (
            <details className="tw-job" key={j.id}>
              <summary>
                <span>{j.title}</span>
                <Tag tone={stages[j.stage][2]}>{stages[j.stage][zh ? 0 : 1]}</Tag>
              </summary>
              <div className="tw-job-body">
                <small>
                  {zh ? '执行轮次' : 'Attempt'} · {j.attempt}
                </small>
                {(j.repository || j.base) && (
                  <small>
                    {zh ? '工单仓库' : 'Assignment repository'} ·{' '}
                    <code>
                      {j.repository ?? '.'} {j.base && '@ ' + j.base.slice(0, 9)}
                    </code>
                  </small>
                )}
                {!!j.targetFiles?.length && (
                  <small>
                    {zh ? '定位文件' : 'Target files'} · {j.targetFiles.join(', ')}
                  </small>
                )}
                <strong>{zh ? '验收条件' : 'Acceptance criteria'}</strong>
                {j.verification && (
                  <small>
                    {zh ? '验收方式' : 'Verification'} ·{' '}
                    {j.verification === 'inspection'
                      ? zh
                        ? '源码或文档核对'
                        : 'Source or document inspection'
                      : j.verification}
                  </small>
                )}
                <MarkdownText text={j.acceptance} />
                {j.feedback && (
                  <>
                    <strong>{zh ? '修改要求' : 'Requested changes'}</strong>
                    <MarkdownText text={j.feedback} />
                  </>
                )}
                {j.reviewed && <code>{j.reviewed}</code>}
                {inspect && <div className="dt-row-buttons">
                  <Button size="sm" variant="outline" onClick={() => inspect({ role: 'worker', job: j.id })}>
                    {zh ? '执行员活动' : 'Worker activity'}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => inspect({ role: 'auditor', job: j.id })}>
                    {zh ? '审计员活动' : 'Auditor activity'}
                  </Button>
                </div>}
                {events
                  .filter((e) => e.job === j.id)
                  .map((e) => (
                    <details key={e.seq}>
                      <summary>
                        {formatSmartTimestamp(e.at, lang)} · {roleName(e.role, zh)} · {e.kind}
                      </summary>
                      <pre>{e.text}</pre>
                    </details>
                  ))}
                {local && <ExecutionLog team={thread.id} job={j.id} zh={zh} />}
              </div>
            </details>
          ))}
        </>
      ) : (
        <p className="tw-muted">
          {zh
            ? '协调员派工后，可在这里查看执行和审计进度。'
            : 'Assignments appear here when the coordinator delegates work.'}
        </p>
      )}
    </section>
  )
}

type RoleTarget = { role: BridgeRole; job?: string }

function RenameConversation({
  thread,
  team,
  zh,
  saved,
}: {
  thread: BridgeThread
  team: string
  zh: boolean
  saved: (title: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!editing)
    return (
      <div className="tw-title-edit">
        <h3 id="tw-chat-title">{thread.title}</h3>
        <Button
          size="sm"
          onClick={() => {
            setTitle(thread.title)
            setError('')
            setEditing(true)
          }}
        >
          {zh ? '重命名' : 'Rename'}
        </Button>
      </div>
    )
  return (
    <form
      className="tw-title-edit"
      aria-label={zh ? '重命名对话' : 'Rename conversation'}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) setEditing(false)
      }}
      onSubmit={async (e) => {
        e.preventDefault()
        if (!title.trim() || busy) return
        setBusy(true)
        try {
          const result = await standaloneFetch<{ title: string }>('bridge/' + team, 'PATCH', {
            title: title.trim(),
          })
          saved(result.title)
          setEditing(false)
        } catch (err) {
          setError(String(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      <Input
        autoFocus
        aria-label={zh ? '对话名称' : 'Conversation name'}
        maxLength={120}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        disabled={busy}
      />
      <Button type="submit" size="sm" variant="primary" disabled={!title.trim() || busy}>
        {zh ? '保存' : 'Save'}
      </Button>
      <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>
        {zh ? '取消' : 'Cancel'}
      </Button>
      {error && <span role="alert">{error}</span>}
    </form>
  )
}

const phases = {
  preparing: ['准备中', 'Preparing'],
  waiting: ['正在思考回复…', 'Working on a reply…'],
  writing: ['正在回复…', 'Writing a reply…'],
  tool: ['正在调用工具', 'Using tool'],
  finishing: ['正在保存结果…', 'Saving result…'],
} as const
function RunBubble({
  run,
  thread,
  lang,
  inspect,
}: {
  run: TeamRun
  thread: BridgeThread
  lang: 'zh' | 'en'
  inspect: (target: RoleTarget) => void
}) {
  const zh = lang === 'zh'
  const role = roleName(run.role, zh)
  const job = thread.jobs.find((j) => j.id === run.job)
  const [cn, en] = phases[run.phase]
  const detail = run.phase === 'tool' && run.tool ? ' · ' + run.tool : ''
  return (
    <div className="tw-run">
      <InlineLiveAgentBubble
        lang={lang}
        authorLabel={job ? role + ' · ' + job.title : role}
        run={{
          sessionId: thread.id + '/' + run.role + '/' + run.job,
          role: 'worker',
          title: role,
          startedAt: run.startedAt,
          stepCount: run.stepCount,
          ...(run.model && { model: run.model }),
          phaseLabel: { zh: cn + detail, en: en + detail },
          ...(run.text && { streamingText: run.text }),
        }}
      />
      <div className="tw-run-actions">
        {run.progress && <span>{run.progress}</span>}
        <Button size="sm" variant="outline" onClick={() => inspect({ role: run.role, job: run.job })}>
          {zh ? '查看角色过程' : 'Inspect activity'}
        </Button>
      </div>
    </div>
  )
}

const activityNames: Record<string, [string, string]> = {
  preflight: ['派工预检', 'Assignment preflight'],
  model: ['开始模型调用', 'Model started'],
  progress: ['进度更新', 'Progress update'],
  assigned: ['收到工单', 'Assigned'],
  amended: ['要求已更新', 'Requirements updated'],
  report: ['执行报告', 'Worker report'],
  accept: ['审计通过', 'Audit accepted'],
  rework: ['退回修改', 'Changes requested'],
  blocked: ['等待处理', 'Blocked'],
  error: ['调用中断', 'Call failed'],
  'assistant/step': ['回复片段', 'Reply in progress'],
  output: ['模型答复', 'Model reply'],
  message: ['消息', 'Message'],
  'tool/call': ['调用工具', 'Tool call'],
  'tool/result': ['工具完成', 'Tool result'],
}

function RoleTimeline({
  thread,
  team,
  role,
  job,
  before,
  lang,
  onOlder,
}: {
  thread: BridgeThread
  team: string
  role: BridgeRole
  job: string
  before: number | undefined
  lang: 'zh' | 'en'
  onOlder: (seq: number) => void
}) {
  const zh = lang === 'zh'
  const [page, setPage] = useState<{ events: TeamActivityEvent[]; older: number | null }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const live = thread.active.some((r) => r.role === role && (!job || job === r.job))
  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const params = new URLSearchParams({ role })
    if (job) params.set('job', job)
    if (before) params.set('before', String(before))
    const refresh = async () => {
      try {
        const data = await standaloneFetch<{ events: TeamActivityEvent[]; older: number | null }>(
          'bridge/' + team + '/activity?' + params,
          'GET',
          undefined,
          abort.signal,
        )
        if (!abort.signal.aborted) {
          setPage(data)
          setError('')
        }
      } catch (err) {
        if (!abort.signal.aborted) setError(String(err))
      }
      if (!abort.signal.aborted && !before) timer = setTimeout(refresh, live ? 900 : 3500)
    }
    void refresh()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [team, role, job, before, live, retry])
  return (
    <>
      {error && (
        <p role="alert">
          {error}{' '}
          <Button size="sm" onClick={() => setRetry((n) => n + 1)}>
            {zh ? '重试' : 'Retry'}
          </Button>
        </p>
      )}
      {!page && !error && <p role="status">{zh ? '正在读取活动…' : 'Loading activity…'}</p>}
      {page && !page.events.length && (
        <p>{zh ? '这个角色还没有活动记录。' : 'No activity recorded for this role yet.'}</p>
      )}
      <ol className="tw-timeline">
        {page?.events
          .slice()
          .reverse()
          .filter((e, i, rows) => {
            const newer = rows[i - 1]
            return !(
              newer &&
              e.role === newer.role &&
              e.job === newer.job &&
              e.text === newer.text &&
              ['output', 'assistant/step'].includes(e.kind)
            )
          })
          .map((e) => (
            <li key={e.seq}>
              <div>
                <strong>
                  {e.role === 'user'
                    ? roleName('user', zh)
                    : e.failed
                      ? zh
                        ? '工具失败'
                        : 'Tool failed'
                      : (activityNames[e.kind]?.[zh ? 0 : 1] ?? e.kind)}
                </strong>
                <time dateTime={e.at}>{formatSmartTimestamp(e.at, lang)}</time>
              </div>
              {e.job && !job && <small>{thread.jobs.find((j) => j.id === e.job)?.title}</small>}
              {e.tool && <code>{e.tool}</code>}
              {e.text && <MarkdownText text={e.text} idPrefix={'role-activity-' + e.seq} />}
            </li>
          ))}
      </ol>
      {page?.older && (
        <Button size="sm" variant="outline" onClick={() => onOlder(page.older!)}>
          {zh ? '更早的记录' : 'Older activity'}
        </Button>
      )}
    </>
  )
}

function RoleInspector({
  thread,
  team,
  target,
  lang,
  close,
}: {
  thread: BridgeThread
  team: string
  target: RoleTarget
  lang: 'zh' | 'en'
  close: () => void
}) {
  const zh = lang === 'zh'
  const [role, setRole] = useState(target.role)
  const [job, setJob] = useState(target.job ?? '')
  const [pages, setPages] = useState<number[]>([])
  const before = pages.at(-1)
  return (
    <Modal
      open
      title={zh ? '角色活动' : 'Role activity'}
      closeLabel={zh ? '关闭' : 'Close'}
      onClose={close}
      className="dt-session-modal"
    >
      <div className="tw-inspect-filters">
        <select
          className="dt-select"
          aria-label={zh ? '选择角色' : 'Select role'}
          value={role}
          onChange={(e) => {
            setRole(e.target.value as BridgeRole)
            setJob('')
            setPages([])
          }}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {roleName(r, zh)}
            </option>
          ))}
        </select>
        {role !== 'bridge' && (
          <select
            className="dt-select"
            aria-label={zh ? '选择工单' : 'Select assignment'}
            value={job}
            onChange={(e) => {
              setJob(e.target.value)
              setPages([])
            }}
          >
            <option value="">{zh ? '全部工单' : 'All assignments'}</option>
            {thread.jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.title}
              </option>
            ))}
          </select>
        )}
        {before && (
          <Button size="sm" onClick={() => setPages([])}>
            {zh ? '返回最新' : 'Back to latest'}
          </Button>
        )}
      </div>
      {thread.active
        .filter((r) => r.role === role && (!job || job === r.job))
        .map((r) => (
          <div className="tw-role-status" role="status" key={r.job}>
            <StateDot state="ongoing" />
            {phases[r.phase][zh ? 0 : 1]}
            {r.phase === 'tool' && ' · ' + r.tool}
          </div>
        ))}
      <RoleTimeline
        key={[role, job, before].join('/')}
        team={team}
        thread={thread}
        role={role}
        job={job}
        before={before}
        lang={lang}
        onOlder={(seq) => setPages((p) => [...p, seq])}
      />
    </Modal>
  )
}

export function BridgeTeamView({ lang }: { lang: 'zh' | 'en' }) {
  const zh = lang === 'zh'
  const [index, setIndex] = useState<Index>()
  const [id, select] = useState('')
  const [thread, setThread] = useState<BridgeThread>()
  const [live, setLive] = useState(false)
  const [events, setEvents] = useState<BridgeEvent[]>([])
  const [path, setPath] = useState('')
  const [text, setText] = useState('')
  const [edit, setEdit] = useState<BridgeRole>()
  const [inspect, setInspect] = useState<RoleTarget>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [savingModel, setSavingModel] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [indexError, setIndexError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const lastRequest = useRef({ key: '', id: '' })
  const cursor = useRef(0)
  const feed = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const initialSelection = useRef(true)
  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const data = await standaloneFetch<Index>('bridge', 'GET', undefined, abort.signal)
        if (!abort.signal.aborted) {
          setIndexError('')
          setIndex(data)
          if (initialSelection.current) {
            const linked = linkedTeamId()
            const first = linked ? data.threads.find(t => t.id === linked) : data.threads[0]
            if (first || !linked) {
              select(first ? teamKey(first) : '')
              initialSelection.current = false
            }
          } else {
            select(prev => prev.startsWith('replicas/') && !data.threads.some(t => teamKey(t) === prev) ? '' : prev)
          }
        }
      } catch (e) {
        if (!abort.signal.aborted) setIndexError(String(e))
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [attempt])
  useEffect(() => {
    cursor.current = 0
    setLive(false)
    setThread(undefined)
    setEvents([])
    setInspect(undefined)
    setConnectionError('')
    followLatest.current = true
  }, [id])
  useEffect(() => {
    if (!id) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let delay = 1500
      try {
        const data = await standaloneFetch<{ thread: BridgeThread; events: BridgeEvent[]; live?: boolean }>(
          'bridge/' + id + '?after=' + cursor.current,
          'GET',
          undefined,
          abort.signal,
        )
        if (abort.signal.aborted) return
        setConnectionError('')
        setLive(data.live === true)
        setThread(data.thread)
        if (data.thread.active?.length) delay = 750
        setIndex((prev) =>
          prev?.threads.some((t) => teamKey(t) === id && t.title !== data.thread.title)
            ? { ...prev, threads: prev.threads.map((t) => (teamKey(t) === id ? { ...t, title: data.thread.title } : t)) }
            : prev,
        )
        if (data.events.length) {
          cursor.current = data.events.at(-1)!.seq
          setEvents((prev) => [...prev, ...data.events])
          if (data.events.length === 100) delay = 0
        }
      } catch (e) {
        if (!abort.signal.aborted) { setConnectionError(String(e)); setLive(false) }
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, delay)
    }
    void poll()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [id, refresh])
  useEffect(() => {
    if (feed.current && followLatest.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [events])
  async function send() {
    if (offline || !text.trim() || sending || (!id && !path.trim())) return
    setSending(true)
    setError('')
    const key = JSON.stringify([id, path, text])
    if (lastRequest.current.key !== key) lastRequest.current = { key, id: requestId() }
    try {
      const body = { id: lastRequest.current.id, text: text.trim() }
      if (id) await standaloneFetch('bridge/' + id + '/messages', 'POST', body)
      else {
        const t = await standaloneFetch<BridgeThread>('bridge', 'POST', { ...body, path: path.trim() })
        setIndex((prev) => prev && { ...prev, threads: [t, ...prev.threads.filter((x) => x.id !== t.id)] })
        select(t.id)
      }
      setText('')
      lastRequest.current = { key: '', id: '' }
      setRefresh((n) => n + 1)
    } catch (e) {
      setError(String(e))
    } finally {
      setSending(false)
    }
  }
  function choose(next: string) {
    initialSelection.current = false
    select(next)
    setText('')
    setError('')
  }

  async function changeRunState(target?: { job: string; repository: string }) {
    if (!current || updating) return
    setUpdating(true)
    setError('')
    try {
      if (target)
        await standaloneFetch('bridge/' + id + '/jobs/' + target.job + '/repository', 'PATCH', {
          repository: target.repository,
        })
      else await standaloneFetch('bridge/' + id + '/' + (current.paused ? 'resume' : 'pause'), 'POST', {})
      setRefresh((n) => n + 1)
    } catch (e) {
      setError(String(e))
    } finally {
      setUpdating(false)
    }
  }

  const remote = id.startsWith('replicas/')
  const offline = remote && !live
  const origin = index?.threads.find(t => teamKey(t) === id)?.origin
  const current = thread?.id === id.split('/').at(-1) ? thread : undefined
  const messages = current ? events.filter((e) => e.kind === 'message' || e.kind === 'preflight') : []
  const failure = current?.failedTurn
  const missingFile = /ENOENT|File not found/i.test(current?.error ?? '')
  const locked = sending || updating || savingModel

  return (
    <section className="tw-workspace" aria-labelledby="tw-heading">
      <header className="tw-header">
        <div className="tw-title">
          <span className="tw-emblem">
            <Icon name="team" size={24} />
          </span>
          <h2 id="tw-heading">{zh ? '工作组' : 'Teamwork'}</h2>
        </div>
        {!!index?.threads.length && (
          <div className="tw-switch">
            <Icon name="history" />
            <select
              className="dt-select"
              aria-label={zh ? '历史对话' : 'Conversation history'}
              value={id}
              disabled={locked}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">{zh ? '新对话' : 'New conversation'}</option>
              {index.threads.map((t) => (
                <option key={teamKey(t)} value={teamKey(t)}>
                  {t.title}{t.origin && ' · ' + t.origin.name}
                </option>
              ))}
            </select>
            <Button variant="outline" icon={<Icon name="plus" />} disabled={locked || !id} onClick={() => choose('')}>
              {zh ? '新对话' : 'New conversation'}
            </Button>
          </div>
        )}
      </header>

      {(error || connectionError || indexError) && (
        <div className="tw-notice" role="alert">
          <Icon name="alert" />
          <div>{error || connectionError || indexError}</div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setError('')
              setAttempt((n) => n + 1)
              setRefresh((n) => n + 1)
            }}
          >
            {zh ? '刷新状态' : 'Refresh status'}
          </Button>
        </div>
      )}

      {remote && origin && (
        <div className="tw-notice" role="status">
          <Icon name="history" size={19} />
          <div>
            <strong>{zh ? '执行节点 · ' : 'Execution node · '}{origin.name}</strong>
            {offline && <p>{!current ? (zh ? '正在连接…' : 'Connecting…') : zh ? '节点未连接，当前显示已同步的记录。连接恢复后即可发送。' : 'Showing saved history. You can send when the node reconnects.'}</p>}
          </div>
        </div>
      )}
      {current?.paused && (
        <div className="tw-notice" role="status">
          <Icon name="pause" size={19} />
          <div>
            <strong>
              {current.blockedJob
                ? zh
                  ? '工单审计受阻'
                  : 'Assignment audit blocked'
                : zh
                  ? '对话已暂停'
                  : 'Conversation paused'}
              {failure && ' · ' + roleName(failure.role, zh)}
            </strong>
            {failure && <small>{formatModelSummary(failure.model)}</small>}
            {current.error && current.error !== '已暂停' && <p>{current.error}</p>}
            {current.jobs.some((j) => j.stage === 'queued' && !j.verification) && (
              <p>
                {zh
                  ? '继续时会先核对目标仓库和验收环境。'
                  : 'Resuming checks the repository and verification environment before starting the worker.'}
              </p>
            )}
            {current.blockedJob && !offline && (
              <details>
                <summary>{zh ? '工单选错了仓库？' : 'Wrong repository for this assignment?'}</summary>
                <form
                  className="tw-title-edit"
                  onSubmit={(e) => {
                    e.preventDefault()
                    const repository = String(new FormData(e.currentTarget).get('repository') ?? '').trim()
                    if (repository && current.blockedJob) void changeRunState({ job: current.blockedJob, repository })
                  }}
                >
                  <label>
                    {zh ? '项目内的 Git 仓库路径' : 'Git repository within this workspace'}
                    <Input
                      name="repository"
                      required
                      placeholder={zh ? '例如 packages/engine' : 'e.g. packages/engine'}
                      disabled={locked}
                    />
                  </label>
                  <Button size="sm" type="submit" variant="outline" disabled={locked}>
                    {zh ? '切换工单仓库' : 'Change assignment repository'}
                  </Button>
                </form>
              </details>
            )}
            {failure && !remote && (
              <p>
                {missingFile
                  ? zh
                    ? '继续后，执行员会重新核对仓库中的文件路径。'
                    : 'Resume to let the worker check the repository path again.'
                  : zh
                    ? '可在模型恢复后继续，也可以先更换这个角色的模型。'
                    : 'Resume when the model is available, or change this role’s model first.'}
              </p>
            )}
          </div>
          {!offline && <div className="dt-row-buttons">
            {failure && !missingFile && !remote && (
              <Button variant="outline" size="sm" disabled={!index || locked} onClick={() => setEdit(failure.role)}>
                {zh ? '更换模型' : 'Change model'}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={locked}
              icon={<Icon name="play" />}
              onClick={() => void changeRunState()}
            >
              {current.blockedJob ? (zh ? '重新审计' : 'Retry audit') : zh ? '继续' : 'Resume'}
            </Button>
          </div>}
        </div>
      )}

      <div className="tw-columns">
        <section className="tw-card tw-chat" aria-labelledby="tw-chat-title">
          <header className="tw-card-head">
            <div>
              {current && offline ? <h3 id="tw-chat-title">{current.title}</h3> : current ? (
                <RenameConversation
                  key={current.id}
                  thread={current}
                  team={id}
                  zh={zh}
                  saved={(title) => {
                    setThread((prev) => (prev?.id === current.id ? { ...prev, title } : prev))
                    setIndex(
                      (prev) =>
                        prev && {
                          ...prev,
                          threads: prev.threads.map((t) => (teamKey(t) === id ? { ...t, title } : t)),
                        },
                    )
                    setRefresh((n) => n + 1)
                  }}
                />
              ) : (
                <h3 id="tw-chat-title">
                  {id || !index
                    ? zh
                      ? '正在读取对话…'
                      : 'Loading conversation…'
                    : zh
                      ? '发起项目协作'
                      : 'Start a project conversation'}
                </h3>
              )}
              {current ? (
                <div className="tw-repo">
                  <span>{current.root}</span>
                  <code>
                    <Icon name="pull" size={13} />
                    {current.branch} · {current.head.slice(0, 10)}
                  </code>
                </div>
              ) : (
                !id &&
                index && (
                  <p>
                    {zh
                      ? '选择当前节点上的 Git 项目，把目标交给协调员。'
                      : 'Choose a Git project on this node and give the coordinator a goal.'}
                  </p>
                )
              )}
            </div>
            {current && !current.paused && !offline && (
              <Button
                variant="outline"
                size="sm"
                icon={<Icon name="pause" />}
                disabled={locked}
                onClick={() => void changeRunState()}
              >
                {zh ? '暂停' : 'Pause'}
              </Button>
            )}
          </header>
          {!!messages.length && (
            <div
              className="tw-feed"
              ref={feed}
              role="region"
              tabIndex={0}
              aria-label={zh ? '对话消息' : 'Messages'}
              onScroll={(e) => {
                const el = e.currentTarget
                followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 72
              }}
            >
              {messages.map((e) => (
                <article key={e.seq} className="tw-message" data-role={e.role}>
                  <div className="tw-byline">
                    <strong>
                      {e.kind === 'preflight'
                        ? zh
                          ? '派工预检 · 未派发'
                          : 'Preflight · not dispatched'
                        : roleName(e.role, zh)}
                    </strong>
                    <time dateTime={e.at}>{formatSmartTimestamp(e.at, lang)}</time>
                  </div>
                  <MarkdownText text={e.text} idPrefix={'bridge-' + e.seq} />
                </article>
              ))}
            </div>
          )}
          {current?.active?.map((run) => (
            <RunBubble key={run.role + '/' + run.job} run={run} thread={current} lang={lang} inspect={setInspect} />
          ))}
          <form
            className="tw-compose"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            {!id && (
              <label>
                {zh ? '项目 Git 根目录' : 'Project Git directory'}
                <Input
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  spellCheck={false}
                  disabled={sending}
                  placeholder={zh ? '输入此节点上仓库的绝对路径' : 'Absolute repository path on this node'}
                />
              </label>
            )}
            <label>
              {!id ? (zh ? '协作目标' : 'Project goal') : zh ? '给协调员的消息' : 'Message the coordinator'}
              <textarea
                className="dt-textarea"
                rows={id ? 3 : 4}
                value={text}
                disabled={sending}
                onChange={(e) => setText(e.target.value)}
                placeholder={
                  zh
                    ? id
                      ? '补充要求，或询问工单进展…'
                      : '希望工作组完成什么？如何判断已经完成？'
                    : id
                      ? 'Add requirements or ask for an update…'
                      : 'What should the team deliver, and how will you verify it?'
                }
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              disabled={!index || offline || locked || !text.trim() || (!id && !path.trim())}
            >
              {sending
                ? zh
                  ? '发送中…'
                  : 'Sending…'
                : id
                  ? zh
                    ? '发送'
                    : 'Send'
                  : zh
                    ? '开始协作'
                    : 'Start conversation'}
              <Icon name="chevron-right" size={15} />
            </Button>
          </form>
        </section>

        <aside className="tw-sidebar">
          {current && !offline && (
            <section className="tw-card" aria-labelledby="tw-role-activity">
              <h3 id="tw-role-activity">{zh ? '角色活动' : 'Role activity'}</h3>
              <div className="tw-role-nav">
                {roles.map((role) => {
                  const active = current.active?.some((run) => run.role === role)
                  return (
                    <button type="button" key={role} onClick={() => setInspect({ role })}>
                      <Icon name={roleIcons[role]} size={16} />
                      <span>{roleName(role, zh)}</span>
                      {active && <Tag tone="info">{zh ? '进行中' : 'Active'}</Tag>}
                      <Icon name="chevron-right" size={14} />
                    </button>
                  )
                })}
              </div>
            </section>
          )}
          {current && <Assignments thread={current} local={!remote} events={events} lang={lang} inspect={offline ? undefined : setInspect} />}

          {!remote && <section className="tw-card" aria-labelledby="tw-models">
            <div className="tw-section-head">
              <h3 id="tw-models">{zh ? '角色与模型' : 'Roles and models'}</h3>
              <Icon name="settings" />
            </div>
            <p className="tw-muted">
              {zh
                ? '此节点的所有工作组共用，修改从下一次调用生效。'
                : 'Shared by all conversations on this node. Changes apply on the next call.'}
            </p>
            {roles.map((role) => (
              <button
                className="tw-role"
                type="button"
                data-role={role}
                key={role}
                disabled={!index || locked}
                onClick={() => setEdit(role)}
              >
                <span className="tw-role-icon">
                  <Icon name={roleIcons[role]} size={18} />
                </span>
                <span>
                  <strong>{roleName(role, zh)}</strong>
                  <small>{index ? formatModelSummary(index.models[role]) : '…'}</small>
                </span>
                <Icon name="chevron-right" size={15} />
              </button>
            ))}
          </section>}
          {current && !remote && (
            <section key={current.id} className="tw-card tw-records">
              <h3>{zh ? '运行记录' : 'Run history'}</h3>
              {current.usage && (
                <details>
                  <summary>{zh ? '模型用量' : 'Model usage'}</summary>
                  {roles.map((role) => {
                    const u = current.usage?.[role]
                    return (
                      u && (
                        <p key={role}>
                          {roleName(role, zh)} · {u.turns} {zh ? '次调用' : 'calls'}
                          <br />
                          {zh ? '输入 / 输出约' : 'Input / output ≈'} {u.input} / {u.output} tokens
                        </p>
                      )
                    )
                  })}
                </details>
              )}
              <ExecutionLog team={current.id} job="" zh={zh} />
            </section>
          )}
        </aside>
      </div>
      {current && inspect && (
        <RoleInspector
          key={current.id}
          team={id}
          thread={current}
          target={inspect}
          lang={lang}
          close={() => setInspect(undefined)}
        />
      )}
      {index && edit && (
        <ModelConfigModal
          open
          title={roleName(edit, zh)}
          lang={lang}
          catalog={undefined}
          bridgeRole={edit}
          value={index.models[edit]}
          labels={{
            provider: zh ? '模型提供商' : 'Provider',
            model: zh ? '模型' : 'Model',
            effort: zh ? '推理强度' : 'Reasoning effort',
            effortDefault: zh ? '默认' : 'Default',
            inherit: zh ? '选择模型' : 'Choose model',
          }}
          onClose={() => setEdit(undefined)}
          onSave={(selection) => {
            if (!selection) return
            setSavingModel(true)
            void standaloneFetch<BridgeModels>('bridge/models', 'PUT', { role: edit, selection })
              .then((models) => {
                setIndex((prev) => prev && { ...prev, models })
                setError('')
              })
              .catch((e) => setError(String(e)))
              .finally(() => setSavingModel(false))
          }}
        />
      )}
    </section>
  )
}
