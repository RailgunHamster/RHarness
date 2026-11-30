import { useEffect, useRef, useState } from 'react'
import type { BridgeThreadView as BridgeThread, BridgeEvent } from '../app/bridge-team.ts'
import type { BridgeModels, BridgeRole } from '../app/model-profiles.ts'
import { Button, Input } from './controls.tsx'
import { ModelConfigModal, formatModelSummary } from './settings-kit.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { standaloneFetch } from './standalone-api.ts'

type Summary = Pick<BridgeThread, 'id' | 'title' | 'branch' | 'paused'>
type Index = { threads: Summary[]; models: BridgeModels }
const roleNames = {
  bridge: ['桥接 AI', 'Bridge AI'],
  worker: ['Worker', 'Worker'],
  auditor: ['独立审计', 'Independent auditor'],
} as const
const stages = {
  queued: '待执行',
  working: '执行中',
  review: '待审计',
  auditing: '审计中',
  publishing: '正在保存通过的版本',
  accepted: '已通过',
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
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{zh ? '详细执行记录' : 'Execution log'}</summary>
      {error && <p role="alert">{error}</p>}
      {open &&
        rows.map((e) => (
          <details key={e.seq}>
            <summary>
              {e.at} · {e.role} · {e.kind}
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
  const [refresh, setRefresh] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const lastRequest = useRef({ key: '', id: '' })
  const cursor = useRef(0)
  useEffect(() => {
    const abort = new AbortController()
    standaloneFetch<Index>('bridge', 'GET', undefined, abort.signal)
      .then((data) => {
        if (!abort.signal.aborted) {
          setIndex(data)
          select((prev) => prev || data.threads[0]?.id || '')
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
        setThread(data.thread)
        if (data.events.length) {
          cursor.current = data.events.at(-1)!.seq
          setEvents((prev) => [...prev, ...data.events])
          if (data.events.length === 100) delay = 0
        }
      } catch (e) {
        if (!abort.signal.aborted) setError(String(e))
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, delay)
    }
    void poll()
    return () => {
      abort.abort()
      clearTimeout(timer)
    }
  }, [id, refresh])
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
  const eventName = (role: string) =>
    role === 'user' ? (zh ? '你' : 'You') : role in roleNames ? roleNames[role as BridgeRole][zh ? 0 : 1] : role
  return (
    <section className="dt-pipeline-card dt-bridge-team">
      <div className="dt-live-head">
        <h2>{zh ? '桥接团队' : 'Bridge team'}</h2>
        <select
          className="dt-select"
          aria-label={zh ? '桥接对话' : 'Bridge conversation'}
          value={id}
          onChange={(e) => {
            select(e.target.value)
            setText('')
            setError('')
          }}
        >
          <option value="">{zh ? '新对话' : 'New conversation'}</option>
          {index?.threads.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </div>
      <div className="dt-row-buttons">
        {(['bridge', 'worker', 'auditor'] as const).map((role) => (
          <Button key={role} variant="outline" size="sm" disabled={!index} onClick={() => setEdit(role)}>
            {eventName(role)} · {index ? formatModelSummary(index.models[role]) : '…'}
          </Button>
        ))}
      </div>
      {index && edit && (
        <ModelConfigModal
          open
          title={eventName(edit)}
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
            void standaloneFetch<BridgeModels>('bridge/models', 'PUT', { role: edit, selection })
              .then((models) => {
                setIndex((prev) => prev && { ...prev, models })
                setError('')
              })
              .catch((e) => setError(String(e)))
          }}
        />
      )}
      {!id && (
        <label>
          {zh ? '项目 Git 根目录（从当前提交开始）' : 'Project Git directory (starts at HEAD)'}
          <Input value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} />
        </label>
      )}
      {thread && (
        <div className="dt-live-head">
          <div>
            <div>{thread.root}</div>
            <code>
              {thread.branch} · {thread.head.slice(0, 10)}
            </code>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void standaloneFetch('bridge/' + id + '/' + (thread.paused ? 'resume' : 'pause'), 'POST', {})
                .then(() => {
                  setRefresh((n) => n + 1)
                  setError('')
                })
                .catch((e) => setError(String(e)))
            }
          >
            {thread.paused ? (zh ? '继续' : 'Resume') : zh ? '暂停' : 'Pause'}
          </Button>
        </div>
      )}
      {thread?.error && <p role="status">{thread.error}</p>}
      {thread?.usage && (
        <details>
          <summary>{zh ? '各角色调用与可见文本用量' : 'Calls and visible text usage'}</summary>
          {(['bridge', 'worker', 'auditor'] as const).map((role) => {
            const u = thread.usage?.[role]
            return (
              u && (
                <p key={role}>
                  {eventName(role)} · {u.turns} {zh ? '次调用' : 'calls'} · {zh ? '提示 / 答复约' : 'prompt / reply ≈'}{' '}
                  {u.input} / {u.output} tokens
                </p>
              )
            )
          })}
        </details>
      )}
      {events
        .filter((e) => e.kind === 'message')
        .map((e) => (
          <article key={e.seq} className="dt-msg-receipt">
            <strong>{eventName(e.role)}</strong>
            <MarkdownText text={e.text} idPrefix={'bridge-' + e.seq} />
          </article>
        ))}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <textarea
          className="dt-textarea"
          aria-label={zh ? '给桥接 AI 的消息' : 'Message to bridge AI'}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={zh ? '描述目标、补充要求或询问进展' : 'Describe a goal, add requirements or ask for progress'}
        />
        <Button type="submit" variant="primary" disabled={!index || sending || !text.trim() || (!id && !path.trim())}>
          {zh ? '发送给桥接 AI' : 'Send to bridge AI'}
        </Button>
      </form>
      {error && (
        <div role="alert">
          {error}{' '}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setError('')
              setAttempt((n) => n + 1)
              setRefresh((n) => n + 1)
            }}
          >
            {zh ? '重试' : 'Retry'}
          </Button>
        </div>
      )}
      {thread?.jobs.map((j, i) => (
        <details key={j.id} className="dt-form dt-block">
          <summary>
            <strong>
              Worker {i + 1} · {j.title}
            </strong>{' '}
            · {zh ? stages[j.stage] : j.stage} · {zh ? '轮次' : 'Attempt'} {j.attempt}
          </summary>
          <MarkdownText text={j.acceptance} />
          {j.feedback && <MarkdownText text={j.feedback} />}
          {j.reviewed && <code>{j.reviewed}</code>}
          {events
            .filter((e) => e.job === j.id)
            .map((e) => (
              <details key={e.seq}>
                <summary>
                  {e.at.slice(11, 19)} UTC · {eventName(e.role)} · {e.kind}
                </summary>
                <pre>{e.text}</pre>
              </details>
            ))}
          <ExecutionLog team={thread.id} job={j.id} zh={zh} />
        </details>
      ))}
      {thread && <ExecutionLog key={thread.id} team={thread.id} job="" zh={zh} />}
    </section>
  )
}
