import { useEffect, useRef, useState } from 'react'
import type { BridgeThreadView as BridgeThread, BridgeEvent } from '../app/bridge-team.ts'
import type { BridgeModels, BridgeRole } from '../app/model-profiles.ts'
import { Button, Icon, Input, Tag, type IconName } from './controls.tsx'
import { ModelConfigModal, formatModelSummary } from './settings-kit.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { formatSmartTimestamp, standaloneFetch } from './standalone-api.ts'

type Summary = Pick<BridgeThread, 'id' | 'title' | 'branch' | 'paused'>
type Index = { threads: Summary[]; models: BridgeModels }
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
function Assignments({ thread, events, lang }: { thread: BridgeThread; events: BridgeEvent[]; lang: 'zh' | 'en' }) {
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
                <strong>{zh ? '验收条件' : 'Acceptance criteria'}</strong>
                <MarkdownText text={j.acceptance} />
                {j.feedback && (
                  <>
                    <strong>{zh ? '修改要求' : 'Requested changes'}</strong>
                    <MarkdownText text={j.feedback} />
                  </>
                )}
                {j.reviewed && <code>{j.reviewed}</code>}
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
                <ExecutionLog team={thread.id} job={j.id} zh={zh} />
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

export function BridgeTeamView({ lang }: { lang: 'zh' | 'en' }) {
  const zh = lang === 'zh'
  const [index, setIndex] = useState<Index>()
  const [id, select] = useState('')
  const [thread, setThread] = useState<BridgeThread>()
  const [events, setEvents] = useState<BridgeEvent[]>([])
  const [path, setPath] = useState('')
  const [text, setText] = useState('')
  const [edit, setEdit] = useState<BridgeRole>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [savingModel, setSavingModel] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const lastRequest = useRef({ key: '', id: '' })
  const cursor = useRef(0)
  const feed = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const initialSelection = useRef(true)
  useEffect(() => {
    const abort = new AbortController()
    standaloneFetch<Index>('bridge', 'GET', undefined, abort.signal)
      .then((data) => {
        if (!abort.signal.aborted) {
          setIndex(data)
          if (initialSelection.current) {
            select(data.threads[0]?.id ?? '')
            initialSelection.current = false
          }
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(String(e))
      })
    return () => abort.abort()
  }, [attempt])
  useEffect(() => {
    cursor.current = 0
    setThread(undefined)
    setEvents([])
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
        const data = await standaloneFetch<{ thread: BridgeThread; events: BridgeEvent[] }>(
          'bridge/' + id + '?after=' + cursor.current,
          'GET',
          undefined,
          abort.signal,
        )
        if (abort.signal.aborted) return
        setConnectionError('')
        setThread(data.thread)
        if (data.events.length) {
          cursor.current = data.events.at(-1)!.seq
          setEvents((prev) => [...prev, ...data.events])
          if (data.events.length === 100) delay = 0
        }
      } catch (e) {
        if (!abort.signal.aborted) setConnectionError(String(e))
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
    if (!text.trim() || sending || (!id && !path.trim())) return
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

  async function changeRunState() {
    if (!current || updating) return
    setUpdating(true)
    setError('')
    try {
      await standaloneFetch('bridge/' + id + '/' + (current.paused ? 'resume' : 'pause'), 'POST', {})
      setRefresh((n) => n + 1)
    } catch (e) {
      setError(String(e))
    } finally {
      setUpdating(false)
    }
  }

  const current = thread?.id === id ? thread : undefined
  const messages = current ? events.filter((e) => e.kind === 'message') : []
  const failure = current?.failedTurn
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
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
            <Button variant="outline" icon={<Icon name="plus" />} disabled={locked || !id} onClick={() => choose('')}>
              {zh ? '新对话' : 'New conversation'}
            </Button>
          </div>
        )}
      </header>

      {(error || connectionError) && (
        <div className="tw-notice" role="alert">
          <Icon name="alert" />
          <div>{error || connectionError}</div>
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

      {current?.paused && (
        <div className="tw-notice" role="status">
          <Icon name="pause" size={19} />
          <div>
            <strong>
              {zh ? '对话已暂停' : 'Conversation paused'}
              {failure && ' · ' + roleName(failure.role, zh)}
            </strong>
            {failure && <small>{formatModelSummary(failure.model)}</small>}
            {current.error && current.error !== '已暂停' && <p>{current.error}</p>}
            {failure && (
              <p>
                {zh
                  ? '可在模型恢复后继续，也可以先更换这个角色的模型。'
                  : 'Resume when the model is available, or change this role’s model first.'}
              </p>
            )}
          </div>
          <div className="dt-row-buttons">
            {failure && (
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
              {zh ? '继续' : 'Resume'}
            </Button>
          </div>
        </div>
      )}

      <div className="tw-columns">
        <section className="tw-card tw-chat" aria-labelledby="tw-chat-title">
          <header className="tw-card-head">
            <div>
              <h3 id="tw-chat-title">
                {current?.title ||
                  (id || !index
                    ? zh
                      ? '正在读取对话…'
                      : 'Loading conversation…'
                    : zh
                      ? '发起项目协作'
                      : 'Start a project conversation')}
              </h3>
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
            {current && !current.paused && (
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
                    <strong>{roleName(e.role, zh)}</strong>
                    <time dateTime={e.at}>{formatSmartTimestamp(e.at, lang)}</time>
                  </div>
                  <MarkdownText text={e.text} idPrefix={'bridge-' + e.seq} />
                </article>
              ))}
            </div>
          )}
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
              disabled={!index || locked || !text.trim() || (!id && !path.trim())}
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
          {current && <Assignments thread={current} events={events} lang={lang} />}

          <section className="tw-card" aria-labelledby="tw-models">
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
          </section>
          {current && (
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
