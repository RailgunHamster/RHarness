import { cleanEvent, traceBytes, traceCount, traceWindowMs, type TraceData, type TraceEvent } from '../app/diagnostic-report.ts'

export type TraceLevel = 'off' | 'activity' | 'text'
const encoder = new TextEncoder()

type Page = { key: string; events: TraceEvent[]; bytes: number; saved: string | null }
type Row = { event: TraceEvent; bytes: number; page?: Page }
const sizeOf = (event: TraceEvent) => encoder.encode(JSON.stringify(event)).length + 1

/** A bounded timeline. Persist small pages so each keystroke only rewrites the tail. */
export class TraceBuffer {
  private rows: Row[] = []
  private bytes = 0
  private prefix = ''
  private tail?: Page
  private dirty = new Set<Page>()
  private failed?: () => void
  level: TraceLevel = 'off'

  private keys() {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(this.prefix)) keys.push(key)
    }
    return keys
  }

  // Only a user preference change erases the journal. Unmounting must leave it intact.
  open(product: string, level: TraceLevel, failed: () => void, now = Date.now()) {
    this.detach()
    this.prefix = product + '.diagnostics.history.v1.'
    this.failed = failed
    this.level = level
    if (level === 'off') { this.clear(); return }
    try {
      for (const key of this.keys().sort()) {
        const saved = localStorage.getItem(key)
        if (!saved) continue
        let events: TraceEvent[]
        try {
          const parsed = JSON.parse(saved)
          if (!Array.isArray(parsed) || parsed.length > 32) throw Error('Invalid trace page')
          events = parsed.map(event => cleanEvent(event, level === 'text'))
            .filter(event => event.at <= now && event.at >= now - traceWindowMs)
        } catch { events = [] }
        const page: Page = { key, events, bytes: 0, saved }
        for (const event of events) {
          const bytes = sizeOf(event)
          this.rows.push({ event, bytes, page })
          page.bytes += bytes
          this.bytes += bytes
        }
        if (!events.length || JSON.stringify(events) !== saved) this.dirty.add(page)
      }
    } catch { failed() }
    this.rows.sort((a, b) => a.event.at - b.event.at)
    this.prune(now)
  }

  detach() {
    this.prefix = ''
    this.failed = undefined
    this.level = 'off'
    this.clear()
  }

  setLevel(value: TraceLevel) {
    if (value === 'off' || (this.level === 'text' && value !== 'text')) this.clear()
    this.level = value
  }

  clear() {
    this.rows = []
    this.bytes = 0
    this.tail = undefined
    this.dirty.clear()
    if (this.prefix) {
      try { for (const key of this.keys()) localStorage.removeItem(key) }
      catch { this.failed?.() }
    }
  }

  private flush() {
    for (const page of this.dirty) {
      try {
        // A concurrent tab may have cleared or trimmed this page. Never resurrect its drafts.
        if (localStorage.getItem(page.key) !== page.saved) {
          if (this.tail === page) this.tail = undefined
          continue
        }
        if (!page.events.length) localStorage.removeItem(page.key)
        else {
          const data = JSON.stringify(page.events)
          localStorage.setItem(page.key, data)
          page.saved = data
        }
      } catch { this.failed?.() }
    }
    this.dirty.clear()
  }

  private discard({ bytes, event, page }: Row) {
    this.bytes -= bytes
    if (page) {
      page.events.splice(page.events.indexOf(event), 1)
      page.bytes -= bytes
      this.dirty.add(page)
    }
  }

  prune(now: number) {
    while (this.rows.length && (this.rows[0]!.event.at < now - traceWindowMs ||
      this.rows.length > traceCount || this.bytes > traceBytes)) this.discard(this.rows.shift()!)
    while (this.rows.length && this.rows.at(-1)!.event.at > now) this.discard(this.rows.pop()!)
    if (this.tail?.events.length === 0) this.tail = undefined
    this.flush()
  }

  record(kind: TraceEvent['kind'], data: TraceData, at = Date.now()) {
    if (this.level === 'off') return
    const event = cleanEvent({ at, kind, data }, this.level === 'text')
    if ((this.rows.at(-1)?.event.at ?? 0) > at) this.prune(at)
    const tail = this.rows.at(-1)
    // Coalesce typing bursts and scrolling, retaining the latest draft even if sending fails.
    if (tail && tail.page === this.tail && (kind === 'input' || kind === 'scroll') && tail.event.kind === kind &&
        tail.event.data.target === event.data.target && at - tail.event.at < 500) this.discard(this.rows.pop()!)
    const bytes = sizeOf(event)
    if (this.prefix) {
      if (!this.tail || this.tail.events.length >= 32 || (this.tail.events.length && this.tail.bytes + bytes > 8192)) {
        const key = this.prefix + at + '.' + crypto.getRandomValues(new Uint32Array(3)).join('-')
        this.tail = { key, events: [], bytes: 0, saved: null }
      }
      this.tail.events.push(event)
      this.tail.bytes += bytes
      this.dirty.add(this.tail)
    }
    this.rows.push({ event, bytes, page: this.tail })
    this.bytes += bytes
    this.prune(at)
  }

  snapshot(now = Date.now()) {
    this.prune(now)
    return this.rows.map(row => row.event)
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
  const fields = body as { requestId?: unknown; mode?: unknown; text?: unknown; action?: unknown
    spaceId?: unknown; sessionRefs?: unknown; trackId?: unknown; sessionRef?: unknown } | undefined
  const requestId = typeof fields?.requestId === 'string' ? fields.requestId : undefined
  const action = typeof fields?.action === 'string' && /^[a-z_-]{1,40}$/.test(fields.action) ? fields.action : undefined
  trace.record('request', { op, route, method, requestId, action })
  if (route === 'federation/space-action' && typeof fields?.spaceId === 'string') {
    const target = fields.spaceId
    if (action && ['add_sessions','pair_sessions','dissolve_track','detach_auditor'].includes(action) && Array.isArray(fields.sessionRefs)) {
      for (const session of fields.sessionRefs.slice(0, 32)) {
        if (typeof session === 'string') trace.record('workspace', { op, action, target, session })
      }
    } else if (action === 'remove_track' && typeof fields.trackId === 'string') {
      trace.record('workspace', { op, action, target, session: typeof fields.sessionRef === 'string' ? fields.sessionRef : fields.trackId })
    }
  }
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
  const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
  screen(navigation?.type ?? 'start')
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
