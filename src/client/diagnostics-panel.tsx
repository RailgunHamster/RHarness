import { useEffect, useMemo, useState } from 'react'
import { cleanEvent, scrub, type DiagnosticReport } from '../app/diagnostic-report.ts'
import { Button, Modal, Switch } from './controls.tsx'
import { trace, watchActivity, type TraceLevel } from './diagnostics.ts'

type Product = DiagnosticReport['product']
const label = (zh: boolean) => zh ? '报告问题' : 'Report a problem'

function preference(key: string): TraceLevel {
  try {
    const value = localStorage.getItem(key)
    if (value === 'off' || value === 'activity') return value
  } catch { /* The current page can still record in memory. */ }
  return 'text'
}

function freeze(product: Product): DiagnosticReport {
  const capturedAt = Date.now()
  const revision = Array.from(document.scripts).map(script => script.src.match(/\.js\?v=([0-9a-f]{64})/)?.[1]).find(Boolean)
  const client = [revision, navigator.userAgent, navigator.language, window.innerWidth + 'x' + window.innerHeight].join(' ')
  return { schema: 1, product, client: scrub(client, 300), capturedAt, includeText: trace.level === 'text',
    description: '', events: trace.snapshot(capturedAt) }
}

export function useDiagnostics(product: Product, zh: boolean, closeSettings: () => void) {
  const key = product + '.diagnostics.level'
  const [level, setLevel] = useState(() => preference(key))
  const [frozen, setFrozen] = useState<DiagnosticReport>()
  const [temporary, setTemporary] = useState(false)
  const [memoryOnly, setMemoryOnly] = useState(false)
  const [cleared, setCleared] = useState(false)
  useEffect(() => {
    if (!cleared) return
    const timer = window.setTimeout(() => setCleared(false), 1800)
    return () => window.clearTimeout(timer)
  }, [cleared])
  const active = level !== 'off'

  function change(next: TraceLevel) {
    trace.setLevel(next)
    setCleared(false)
    try {
      localStorage.setItem(key, next)
      if (next === 'off') localStorage.setItem(key + '.resume', level)
      setTemporary(false)
    } catch { setTemporary(true) }
    setLevel(next)
  }
  function forget() {
    trace.clear()
    try { localStorage.setItem(key + '.clear', String(Date.now())) } catch { setMemoryOnly(true) }
    setCleared(true)
  }
  function resumeLevel(): TraceLevel {
    try { if (localStorage.getItem(key + '.resume') === 'activity') return 'activity' } catch { /* memory only */ }
    return 'text'
  }
  useEffect(() => {
    trace.open(product, preference(key), () => setMemoryOnly(true))
    return () => trace.detach()
  }, [product, key])
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key + '.clear') {
        setFrozen(undefined)
        trace.open(product, preference(key), () => setMemoryOnly(true))
        return
      }
      if (event.key !== key && event.key !== null) return
      const next = preference(key)
      setFrozen(undefined)
      if (event.key === null) trace.clear()
      trace.setLevel(next)
      setLevel(next)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key, product])
  useEffect(() => {
    trace.setLevel(level)
    if (level === 'off') return
    trace.record('capture', { action: level, length: trace.snapshot().length })
    const stop = watchActivity()
    window.dispatchEvent(new Event('diagnostics-start'))
    return stop
  }, [level])
  useEffect(() => {
    const open = () => setFrozen(old => old ?? freeze(product))
    window.addEventListener('diagnostics-open', open)
    return () => window.removeEventListener('diagnostics-open', open)
  }, [product])

  const tracking = zh ? '持续追踪' : 'Activity tracing'
  const content = zh ? '记录对话输入正文' : 'Include typed chat text'
  const settings = <div className="dt-trace-settings">
    <div className="dt-client-setting">
      <strong>{tracking}</strong>
      <Switch checked={active} label={tracking} onChange={on => change(on ? resumeLevel() : 'off')} />
    </div>
    <p>{zh ? '本机保留最近 15 分钟的操作、请求和会话变化，最多 1,800 条或 512 KB。刷新或崩溃后可恢复。关闭追踪会清空记录。'
      : 'Keep 15 minutes of activity on this device across reloads and crashes (1,800 events or 512 KB). Turning tracing off clears it.'}</p>
    {active && <>
      <div className="dt-client-setting">
        <strong>{content}</strong>
        <Switch checked={level === 'text'} label={content} onChange={on => change(on ? 'text' : 'activity')} />
      </div>
      <p>{zh ? '含未发送的草稿，每条最多 4,096 字符。关闭正文会清空已有记录。敏感信息可能漏过滤，请在提交前预览。'
        : 'Includes unsent drafts up to 4,096 characters. Turning this off clears history. Review for sensitive text before submitting.'}</p>
    </>}
    {active && <p>{zh ? '仅点击「提交报告」时上传。' : 'Only uploaded when you submit a report.'}</p>}
    {memoryOnly && <p role="alert">{zh ? '本机存储不可用或空间不足，部分追踪记录可能无法保存或清除。' : 'Local storage unavailable or full. Some events may not be saved or cleared.'}</p>}
    {temporary && <p role="status">{zh ? '设置仅本页有效' : 'This setting applies to this tab only.'}</p>}
    <div className="dt-client-setting">
      {active ? <Button variant="ghost" onClick={forget}>
        {cleared ? zh ? '已清空' : 'Cleared' : zh ? '清空记录' : 'Clear history'}
      </Button> : <span role="status">{zh ? '追踪已关闭' : 'Tracing off'}</span>}
      <Button variant="outline" onClick={() => { setFrozen(freeze(product)); closeSettings() }}>{label(zh)}</Button>
    </div>
  </div>
  return { settings, dialog: frozen && <ReportDialog zh={zh} snapshot={frozen} close={() => setFrozen(undefined)} /> }
}

function ReportDialog({ zh, snapshot, close }: { zh: boolean; snapshot: DiagnosticReport; close: () => void }) {
  const [description, describe] = useState('')
  const [includeText, include] = useState(snapshot.includeText)
  const [sending, send] = useState(false)
  const [file, saved] = useState('')
  const [error, fail] = useState('')
  const [copied, show] = useState('')
  const ready = description.trim().length > 0
  const events = useMemo(() => includeText ? snapshot.events : snapshot.events.map(event => cleanEvent(event, false)),
    [snapshot, includeText])
  const report = { ...snapshot, description: scrub(description.trim(), 1000), includeText, events }
  const [preview, expand] = useState(false)
  const json = () => JSON.stringify(report, null, 2)
  const [target, setTarget] = useState<{ id: string; name: string }>()
  const [retry, refresh] = useState(0)
  const [unavailable, setUnavailable] = useState(false)
  const address = '/orchestrator/standalone/federation/diagnostics/'
  useEffect(() => {
    const controller = new AbortController()
    setUnavailable(false)
    void fetch(address + 'target', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      headers: { 'x-orchestrator-request': '1' },
    }).then(async response => {
      if (!response.ok) throw Error()
      const value = await response.json()
      if (!value?.id || typeof value.id !== 'string' || typeof value.name !== 'string') throw Error()
      if (!controller.signal.aborted) setTarget({ id: value.id, name: value.name || location.host })
    }).catch(() => { if (!controller.signal.aborted) setUnavailable(true) })
    return () => controller.abort()
  }, [retry])
  const disabled = sending || !!file

  async function upload() {
    if (disabled || !ready || !target) return
    send(true)
    fail('')
    try {
      const response = await fetch(address + 'report', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
        headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1', 'x-report-target': target.id },
        body: JSON.stringify(report),
      })
      if (response.status === 409) {
        setTarget(undefined)
        refresh(v => v + 1)
        fail(zh ? '接收节点已变更，请核对后再提交。' : 'Destination changed. Check it before submitting again.')
        return
      }
      if (!response.ok) throw Error()
      const result = await response.json()
      if (!/^bug-[0-9a-f]{32}\.json$/.test(result?.file)) throw Error()
      saved(result.file)
    } catch {
      fail(zh ? '上传未确认，请重试或复制 JSON。' : 'Upload unconfirmed. Retry or copy the JSON.')
    } finally { send(false) }
  }

  async function copy(value: string) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value)
      else {
        const field = document.createElement('textarea')
        field.value = value
        document.body.append(field)
        try { field.select(); if (!document.execCommand('copy')) throw Error() } finally { field.remove() }
      }
      show(zh ? '已复制' : 'Copied')
    } catch { show(zh ? '请长按手动复制' : 'Select the text to copy it manually') }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([json()], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = file || 'report-' + snapshot.capturedAt + '.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }

  return <Modal open className="dt-report" title={label(zh)} closeLabel={zh ? '关闭' : 'Close'}
    onClose={() => { if (!sending) close() }} footer={<>
      <Button variant="ghost" onClick={() => void copy(json())}>{zh ? '复制 JSON' : 'Copy JSON'}</Button>
      {!/CordisAndroid/.test(navigator.userAgent) && <Button variant="outline" onClick={download}>{zh ? '保存文件' : 'Save file'}</Button>}
      {file ? <Button variant="primary" onClick={close}>{zh ? '完成' : 'Done'}</Button> :
        <Button variant="primary" disabled={!ready || disabled || !target} onClick={() => void upload()}>
          {sending ? zh ? '上传中…' : 'Sending…' : zh ? '提交报告' : 'Submit'}
        </Button>}
    </>}>
    {file ? <>
      <strong>{zh ? '报告已保存到 ' : 'Report saved to '}{target?.name}</strong>
      <p>{zh ? '直接说「看一下最新的报告」即可，无需复制路径。' : 'Ask your maintainer to check the latest report.'}</p>
      <details><summary>{zh ? '报告编号' : 'Report ID'}</summary>
        <code>{file}</code>
        <Button variant="outline" onClick={() => void copy(file)}>{zh ? '复制编号' : 'Copy ID'}</Button>
      </details>
    </> : <>
      <label>{zh ? '刚才发生了什么？' : 'What happened?'}
        <textarea data-no-draft rows={3} maxLength={1000} value={description} disabled={disabled}
          placeholder={zh ? '例如：点击插话后，消息没有发出去' : 'Describe what went wrong'}
          onChange={e => describe(e.target.value)} />
      </label>
      <p>{report.events.length
        ? (zh ? '已冻结 ' : 'Captured ') + report.events.length + (zh ? ' 条记录 · ' : ' events · ') +
          new Date(report.events[0]!.at).toLocaleTimeString() + ' – ' + new Date(report.capturedAt).toLocaleTimeString()
        : zh ? '暂无追踪记录。可先提交说明，在客户端设置开启持续追踪后再复现。' : 'No events. Enable tracing in client settings before reproducing.'}</p>
      {snapshot.includeText && <label className="dt-report-check">
        <input type="checkbox" checked={includeText} disabled={disabled} onChange={e => include(e.target.checked)} />
        {zh ? '附带对话输入正文（含草稿）' : 'Include typed text and drafts'}
      </label>}
      {target ? <p>{zh ? '接收节点为 ' : 'Send to '}{target.name}{zh ? '。请先检查是否含敏感信息。' : '. Check for sensitive details first.'}</p>
        : unavailable ? <Button variant="outline" onClick={() => refresh(v => v + 1)}>
          {zh ? '接收节点不可用，重新检查' : 'Destination unavailable. Retry'}
        </Button> : <p>{zh ? '正在确认接收节点…' : 'Checking destination…'}</p>}
    </>}
    <details onToggle={e => expand(e.currentTarget.open)}><summary>{zh ? '预览 JSON' : 'Preview JSON'}</summary>{preview && <pre>{json()}</pre>}</details>
    {error && <p role="alert">{error}</p>}
    {copied && <p role="status">{copied}</p>}
  </Modal>
}
