/** A runtime owns its conversations. RHarness connects only their public, top-level surface. */
export interface NativeSession {
  id: string
  title: string
  cwd?: string
  running: boolean
  model?: string
  url?: string
}
export interface NativeMessage {
  seq: number
  role: 'user' | 'assistant'
  text: string
  at: number
  turn: number
  requestId?: string
  final?: boolean
}
export interface NativeView extends NativeSession {
  messages: NativeMessage[]
  cursor: number
  live: string
  pending: string[]
  delivered?: number
  lastEnd?: string
  hasMore?: boolean
}
export interface AuditConfig {
  executor: string
  auditor: string
  prompt: string
  auto: boolean
  maxReworks: number
}
export interface AuditState extends AuditConfig {
  phase: 'waiting' | 'reviewing' | 'reworking' | 'asked' | 'approved' | 'paused' | 'error'
  round: number
  question?: string
  log: { at: number; text: string }[]
}
export interface NativeIndex {
  url: string
  pairing?: boolean
  sessions: NativeSession[]
  bindings: AuditState[]
}
export interface NativeModel { provider: string; id: string; name: string; efforts: string[] }
export interface NativeCreation { cwd?: string; title?: string; provider?: string; model?: string; effort?: string }
export interface SessionConnector {
  index(): Promise<Omit<NativeIndex, 'bindings'>>
  models(): Promise<{models: NativeModel[]}>
  view(id: string): Promise<NativeView>
  create(options: NativeCreation): Promise<{id: string}>
  send(id: string, text: string, requestId: string, mode?: 'steer' | 'queue'): Promise<void>
  cancel(id: string): Promise<void>
  watch(executors: string[]): Promise<void>
}
