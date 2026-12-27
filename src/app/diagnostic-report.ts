// Shared wire format. No request or response objects, file contents or arbitrary DOM attributes.
export const traceWindowMs = 15 * 60_000
export const traceCount = 1800
export const traceBytes = 512 * 1024
export const reportBytes = 768 * 1024

const kinds = ['capture', 'screen', 'click', 'input', 'send', 'request', 'response', 'stream', 'session', 'workspace', 'error', 'media', 'scroll'] as const
const keys = [
  'action', 'target', 'length', 'text', 'method', 'route', 'status', 'ms', 'op', 'reason', 'code',
  'section', 'pane', 'session', 'device', 'runtime', 'model', 'mode', 'requestId', 'turnId',
  'running', 'busy', 'waiting', 'stale', 'pending', 'queued', 'approval', 'goal', 'messages', 'cursor',
  'seq', 'role', 'final', 'live', 'attachments', 'references', 'sessions', 'online', 'spaces', 'reviews',
  'visible', 'width', 'height', 'x', 'y', 'line', 'column', 'position', 'duration', 'ready', 'revision',
] as const
export type TraceData = Partial<Record<typeof keys[number], string | number | boolean | undefined>>
export interface TraceEvent { at: number; kind: typeof kinds[number]; data: TraceData }
export interface DiagnosticReport {
  schema: 1
  product: 'RHarness' | 'RTeam'
  capturedAt: number
  client: string
  description: string
  includeText: boolean
  events: TraceEvent[]
}

export function scrub(value: string, limit = 4096) {
  return value.slice(0, limit + 256)
    .replace(/-{5}BEGIN [^-\r\n]*PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [^-\r\n]*PRIVATE KEY-{5}|$)/gi, '[redacted]')
    .replace(/\b(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/(?:authorization|set-cookie|cookie|api[_-]?key|password|passwd|secret|token|access[_-]?key|密码|口令|密钥|令牌)["']?\s*[:=：]\s*[^\r\n]*/gi, '[redacted]')
    .replace(/\b(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)[^\s"',;]+/gi, '[redacted]')
    .slice(0, limit)
}

export function cleanEvent(event: TraceEvent, includeText: boolean): TraceEvent {
  if (!Number.isSafeInteger(event?.at) || !kinds.includes(event.kind) ||
    !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) throw Error('Invalid event')
  const data: TraceData = {}
  for (const key of keys) {
    const value = event.data[key]
    if (key === 'text' && (!includeText || (event.kind !== 'input' && event.kind !== 'send'))) continue
    if (typeof value === 'string') data[key] = scrub(value, key === 'text' ? 4096 : 160)
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) data[key] = value
  }
  return { at: event.at, kind: event.kind, data }
}

export function cleanReport(report: DiagnosticReport): DiagnosticReport {
  if (report?.schema !== 1 || !['RHarness', 'RTeam'].includes(report.product) ||
    !Number.isSafeInteger(report.capturedAt) || typeof report.client !== 'string' ||
    typeof report.includeText !== 'boolean' || typeof report.description !== 'string' ||
    !report.description.trim() || report.description.length > 1000 ||
    !Array.isArray(report.events) || report.events.length > traceCount) throw Error('Invalid report')
  const events = report.events.map(event => cleanEvent(event, report.includeText))
  if (events.some(e => e.at > report.capturedAt || e.at < report.capturedAt - traceWindowMs)) throw Error('Expired event')
  return {
    schema: 1, product: report.product, capturedAt: report.capturedAt, client: scrub(report.client, 300),
    includeText: report.includeText, description: scrub(report.description.trim(), 1000), events,
  }
}
