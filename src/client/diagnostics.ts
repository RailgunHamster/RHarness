import { cleanEvent, traceBytes, traceCount, traceWindowMs, type TraceData, type TraceEvent } from '../app/diagnostic-report.ts'

export type TraceLevel = 'off' | 'activity' | 'text'
const encoder = new TextEncoder()

/** In-memory only. Capture fields are allowlisted both here and on ingestion. */
export class TraceBuffer {
  private rows: { event: TraceEvent; bytes: number }[] = []
  private bytes = 0
  level: TraceLevel = 'off'

  setLevel(value: TraceLevel) {
    if (value === 'off' || (this.level === 'text' && value !== 'text')) this.clear()
    this.level = value
  }

  clear() { this.rows = []; this.bytes = 0 }

  prune(now: number) {
    while (this.rows.length && (this.rows[0]!.event.at < now - traceWindowMs ||
      this.rows.length > traceCount || this.bytes > traceBytes)) this.bytes -= this.rows.shift()!.bytes
  }

  record(kind: TraceEvent['kind'], data: TraceData, at = Date.now()) {
    if (this.level === 'off') return
    const event = cleanEvent({ at, kind, data }, this.level === 'text')
    const tail = this.rows.at(-1)
    // Coalesce typing bursts and scrolling, retaining the latest draft even if sending fails.
    if (tail && (kind === 'input' || kind === 'scroll') && tail.event.kind === kind &&
        tail.event.data.target === event.data.target && at - tail.event.at < 500) {
      this.bytes -= this.rows.pop()!.bytes
    }
    const bytes = encoder.encode(JSON.stringify(event)).length + 1
    this.rows.push({ event, bytes })
    this.bytes += bytes
    this.prune(at)
  }

  snapshot(now = Date.now()) {
    this.prune(now)
    return this.rows.filter(row => row.event.at <= now).map(row => row.event)
  }
}

export const trace = new TraceBuffer()

function targetName(el: Element) {
  return el.getAttribute('data-trace-input') ||
    Array.from(el.classList).find(value => /^(?:rf|dt|team)-[a-z-]+$/.test(value)) ||
    el.getAttribute('role') || el.localName
}

function errorKind(err: unknown) {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (/状态变化|状态已变|turn.*(?:changed|ended)|no active turn/i.test(msg)) return 'turn-changed'
  if (/占用|写入权|conflict|locked/i.test(msg)) return 'writer-conflict'
  if (/超时|timeout|timed out/i.test(msg)) return 'timeout'
  if (/fetch|network|连接失败/i.test(msg)) return 'network'
  return err instanceof Error ? err.name : 'unknown'
}

let serial = 0
export function traceRequest(path: string, method: string, body?: unknown) {
  if (trace.level === 'off' || path.startsWith('federation/diagnostics/report')) return
  const start = Date.now()
  const op = ++serial
  const parts = path.split(/[?#]/, 1)[0]!.split('/')
  const route = parts.slice(0, parts[0] === 'federation' || parts[0] === 'cluster-update' ? 2 : 1)
    .map(part => /^[a-z-]{1,48}$/.test(part) ? part : '-').join('/')
  const fields = body as { requestId?: unknown; mode?: unknown; text?: unknown; action?: unknown } | undefined
  const requestId = typeof fields?.requestId === 'string' ? fields.requestId : undefined
  const action = typeof fields?.action === 'string' && /^[a-z_-]{1,40}$/.test(fields.action) ? fields.action : undefined
  trace.record('request', { op, route, method, requestId, action })
  if (route === 'federation/send' && typeof fields?.text === 'string') {
    trace.record('send', { requestId, mode: typeof fields.mode === 'string' ? fields.mode : undefined,
      length: fields.text.length, text: fields.text })
  }
  return (status: number, err?: unknown) => trace.record('response', {
    op, route, status, requestId, ms: Date.now() - start, reason: err ? errorKind(err) : undefined,
  })
}

export function watchActivity() {
  const abort = new AbortController()
  const options = { capture: true, passive: true, signal: abort.signal }
  const screen = (action: string) => trace.record('screen', { action, visible: !document.hidden,
    width: window.innerWidth, height: window.innerHeight, online: navigator.onLine,
    section: document.querySelector<HTMLElement>('[data-view-mode]')?.dataset.viewMode })
  screen('start')
  const timer = window.setInterval(() => trace.prune(Date.now()), 30_000)
  for (const name of ['online', 'offline', 'pageshow', 'pagehide', 'resize', 'popstate', 'hashchange', 'visibilitychange', 'cordis-resume']) {
    window.addEventListener(name, () => screen(name), options)
  }
  window.addEventListener('error', event => {
    trace.record('error', { reason: event.error ? errorKind(event.error) : 'resource',
      target: event.target instanceof Element ? targetName(event.target) : 'window',
      line: event.lineno, column: event.colno })
  }, options)
  window.addEventListener('unhandledrejection', event => trace.record('error', { reason: errorKind(event.reason) }), options)
  document.addEventListener('click', e => {
    const control = e.target instanceof Element && e.target.closest('button,a,summary,[role=button],[role=option],[role=tab]')
    if (!control || control.closest('.dt-report')) return
    const target = control.getAttribute('data-testid') ?? ''
    trace.record('click', { target: /^[a-z-]{1,50}$/.test(target) ? target : targetName(control) })
  }, options)
  document.addEventListener('change', e => {
    const el = e.target
    if (!(el instanceof Element) || el.closest('.dt-report')) return
    if (el instanceof HTMLSelectElement) trace.record('click', { action: 'select', target: targetName(el), position: el.selectedIndex })
    if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) {
      trace.record('click', { action: 'toggle', target: targetName(el), status: el.checked })
    }
  }, options)
  document.addEventListener('input', e => {
    const field = e.target
    // Only explicitly marked conversation composers. Never inspect login, settings or file fields.
    if (field instanceof HTMLTextAreaElement && field.dataset.traceInput) {
      trace.record('input', { target: field.dataset.traceInput, length: field.value.length, text: field.value })
    }
  }, options)
  let lastScroll = 0
  document.addEventListener('scroll', e => {
    if (!(e.target instanceof Element) || Date.now() - lastScroll < 250 || e.target.closest('.dt-report')) return
    lastScroll = Date.now()
    trace.record('scroll', { target: targetName(e.target), x: Math.round(e.target.scrollLeft), y: Math.round(e.target.scrollTop) })
  }, options)
  for (const action of ['play', 'pause', 'waiting', 'stalled', 'seeked', 'loadedmetadata']) {
    document.addEventListener(action, e => {
      if (e.target instanceof HTMLMediaElement) trace.record('media', { action, target: targetName(e.target),
        position: e.target.currentTime, duration: e.target.duration, ready: e.target.readyState })
    }, options)
  }
  return () => { abort.abort(); window.clearInterval(timer) }
}
