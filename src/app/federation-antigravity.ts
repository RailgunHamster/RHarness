import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify, stripVTControlCharacters } from 'node:util'
import { discoverAntigravity, findAntigravity } from './antigravity-driver.ts'
import type {
  NativeCreation,
  NativeMessage,
  NativeModel,
  NativeRuntimeAdapter,
  NativeSession,
  NativeView,
  RuntimeCapabilities,
} from './federation-types.ts'

export const ANTIGRAVITY_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: true,
  send: true,
  steer: false,
  queue: true,
  cancel: true,
  create: true,
  nativeOpen: true,
  concurrentControl: false,
}

const execFileAsync = promisify(execFile)
const DELIVERY_LINE = /(?:^|\n)\[RH:DELIVER\]\s*$/
const DELIVERY_HINT =
  '\n\n[RHarness] 此会话已连接独立审计员。仅在正式交付完整成果时，在最终回复末尾单独一行写 [RH:DELIVER]；普通沟通或未完成时不要加此标记。'

interface DraftConversation {
  id: string
  nativeId?: string
  title: string
  cwd?: string
  model?: string
  effort?: string
  systemPrompt?: string
  systemPromptSent?: boolean
  createdAt: number
  messages: NativeMessage[]
}

interface ActiveTurn {
  abort: AbortController
  live: string
  userMessage?: NativeMessage
}

export function parseAgyConversationsList(output: string): NativeSession[] {
  const sessions: NativeSession[] = []
  for (const rawLine of stripVTControlCharacters(output).split(/\r?\n/)) {
    const match = /^([0-9a-f-]{36})\s+[\d.]+\s+[KMG]?B\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.+)$/i.exec(rawLine.trim())
    if (!match) continue
    const [, id, modified, status, title] = match
    const updatedAt = Date.parse(modified!.replace(' ', 'T'))
    sessions.push({
      id: id!,
      nativeSessionId: id!,
      runtime: 'antigravity',
      title: title!.trim() || `Antigravity · ${id!.slice(0, 8)}`,
      running: status!.toLowerCase() === 'running' || status!.toLowerCase() === 'active',
      nativeHint: 'agy agentview',
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
      capabilities: ANTIGRAVITY_CAPABILITIES,
    })
  }
  return sessions
}

export function parseAgyTranscript(raw: string): NativeMessage[] {
  const messages: NativeMessage[] = []
  let seq = 1
  let turn = 0
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const type = String(row.type ?? '')
    const at = typeof row.created_at === 'string'
      ? Date.parse(row.created_at)
      : typeof row.timestamp === 'number'
        ? row.timestamp
        : Date.now()
    if (type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string') {
      const inner = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content)?.[1]?.trim() ?? row.content.trim()
      if (!inner) continue
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(inner)?.[1]
      messages.push({ seq: seq++, role: 'user', text: inner, at: Number.isFinite(at) ? at : Date.now(), turn, requestId: rhId })
    } else if (row.role === 'user' && typeof (row.text ?? row.content) === 'string') {
      const text = String(row.text ?? row.content).trim()
      if (!text) continue
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(text)?.[1]
      messages.push({ seq: seq++, role: 'user', text, at: Number.isFinite(at) ? at : Date.now(), turn, requestId: rhId })
    } else if (
      (type === 'ASSISTANT_OUTPUT' || type === 'MODEL_RESPONSE' || row.role === 'assistant' || row.role === 'model') &&
      typeof (row.text ?? row.content ?? row.response) === 'string'
    ) {
      const text = String(row.text ?? row.content ?? row.response).trim()
      if (!text) continue
      messages.push({ seq: seq++, role: 'assistant', text, at: Number.isFinite(at) ? at : Date.now(), turn: Math.max(1, turn), final: true })
    }
  }
  return messages.slice(-180)
}

function findAgyTranscriptPath(id: string, home = homedir()): string | undefined {
  for (const folder of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    const candidate = join(home, '.gemini', folder, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Native Antigravity CLI (`agy`) runtime adapter for conversation discovery, transcripts, and streaming turns. */
export class AntigravityConnector implements NativeRuntimeAdapter {
  readonly runtime = 'antigravity' as const
  readonly label = 'Antigravity'
  readonly capabilities = ANTIGRAVITY_CAPABILITIES

  private drafts = new Map<string, DraftConversation>()
  private active = new Map<string, ActiveTurn>()
  private watched = new Set<string>()
  private sent = new Set<string>()
  private cachedIndex?: { at: number; sessions: NativeSession[] }
  private cachedModels?: { at: number; models: NativeModel[] }

  constructor(private readonly home = homedir()) {}

  async probe() {
    const bin = findAntigravity()
    if (!bin) return { available: false, detail: '本机未检测到 Antigravity CLI (agy)' }
    return { available: true, detail: '已连接 Antigravity CLI (agy)，原生会话可在 agy agentview 查看' }
  }

  async index() {
    const bin = findAntigravity()
    if (!bin) throw Object.assign(new Error('本机未安装 Antigravity CLI (agy)'), { notSent: true })
    let listed: NativeSession[]
    if (this.cachedIndex && Date.now() - this.cachedIndex.at < 4000) {
      listed = this.cachedIndex.sessions
    } else {
      const { stdout } = await execFileAsync(bin, ['conversations', 'list', '--sort', 'age', '--limit', '60'], {
        windowsHide: true,
        timeout: 15_000,
        encoding: 'utf8',
      })
      listed = parseAgyConversationsList(stdout)
      this.cachedIndex = { at: Date.now(), sessions: listed }
    }
    const merged = new Map<string, NativeSession>()
    for (const d of this.drafts.values()) {
      const key = d.nativeId ?? d.id
      merged.set(key, {
        id: d.id,
        nativeSessionId: key,
        runtime: 'antigravity',
        title: d.title,
        cwd: d.cwd,
        model: d.model,
        running: this.active.has(d.id),
        nativeHint: 'agy agentview',
        updatedAt: d.createdAt,
        capabilities: ANTIGRAVITY_CAPABILITIES,
      })
    }
    for (const s of listed) {
      if (merged.has(s.id)) {
        const existing = merged.get(s.id)!
        existing.running = existing.running || s.running
        existing.updatedAt = Math.max(existing.updatedAt ?? 0, s.updatedAt ?? 0)
      } else {
        merged.set(s.id, { ...s, running: s.running || this.active.has(s.id) })
      }
    }
    return { url: '', sessions: [...merged.values()] }
  }

  async models() {
    if (this.cachedModels && Date.now() - this.cachedModels.at < 30_000) {
      return { models: this.cachedModels.models }
    }
    const group = await discoverAntigravity()
    const models: NativeModel[] = (group?.models ?? []).map(m => ({
      provider: 'antigravity',
      runtime: 'antigravity',
      id: m.id,
      name: m.name,
      efforts: ['low', 'medium', 'high', 'xhigh'],
    }))
    this.cachedModels = { at: Date.now(), models }
    return { models }
  }

  async view(id: string): Promise<NativeView> {
    const draft = this.drafts.get(id)
    const nativeId = draft?.nativeId ?? id
    let messages: NativeMessage[] = []
    const transcriptPath = findAgyTranscriptPath(nativeId, this.home)
    if (transcriptPath) {
      try {
        const info = await stat(transcriptPath)
        if (info.size <= 16 * 1024 * 1024) {
          messages = parseAgyTranscript(await readFile(transcriptPath, 'utf8'))
        }
      } catch {}
    }
    if (draft && draft.messages.length > messages.length) {
      messages = [...draft.messages]
    }
    const runningTurn = this.active.get(id)
    if (runningTurn?.userMessage && !messages.some(m => m.requestId && m.requestId === runningTurn.userMessage?.requestId)) {
      messages = [...messages, runningTurn.userMessage]
    }
    const running = !!runningTurn
    const last = messages.at(-1)
    const delivered = !running && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    return {
      id,
      nativeSessionId: nativeId,
      runtime: 'antigravity',
      title: draft?.title || `Antigravity · ${nativeId.slice(0, 8)}`,
      cwd: draft?.cwd,
      model: draft?.model,
      running,
      nativeHint: 'agy agentview',
      capabilities: ANTIGRAVITY_CAPABILITIES,
      messages,
      cursor: last?.seq ?? 0,
      live: runningTurn?.live ?? '',
      pending: [],
      delivered,
      lastEnd: running ? undefined : last ? 'completed' : undefined,
    }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    const bin = findAntigravity()
    if (!bin) throw Object.assign(new Error('本机未安装 Antigravity CLI (agy)'), { notSent: true })
    const id = `agy-${randomUUID()}`
    this.drafts.set(id, {
      id,
      title: options.title?.trim() || `Antigravity · ${id.slice(4, 12)}`,
      cwd: options.cwd,
      model: options.model,
      effort: options.effort,
      systemPrompt: options.systemPrompt?.trim() || undefined,
      createdAt: Date.now(),
      messages: [],
    })
    return { id }
  }

  async send(id: string, text: string, requestId: string): Promise<void> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return
    if (this.active.has(id)) throw Object.assign(new Error('Antigravity 会话正在执行中，请等待本轮结束或先停止'), { notSent: true })
    const bin = findAntigravity()
    if (!bin) throw Object.assign(new Error('本机未安装 Antigravity CLI (agy)'), { notSent: true })

    let draft = this.drafts.get(id)
    if (!draft) {
      draft = { id, nativeId: id, title: `Antigravity · ${id.slice(0, 8)}`, createdAt: Date.now(), messages: [] }
      this.drafts.set(id, draft)
    }
    const nextTurn = (draft.messages.at(-1)?.turn ?? 0) + 1
    const nextSeq = (draft.messages.at(-1)?.seq ?? 0) + 1
    const userMessage: NativeMessage = { seq: nextSeq, role: 'user', text, at: Date.now(), turn: nextTurn, requestId }
    draft.messages.push(userMessage)

    const basePayload = this.watched.has(id) && !text.startsWith('[RH:') ? text + DELIVERY_HINT : text
    const payload = draft.systemPrompt && !draft.systemPromptSent
      ? `[会话初始角色/规则要求]\n${draft.systemPrompt}\n\n[消息正文]\n${basePayload}`
      : basePayload
    if (draft.systemPrompt && !draft.systemPromptSent) draft.systemPromptSent = true
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
    if (draft.nativeId) args.push('--conversation', draft.nativeId)
    if (draft.model) args.push('--model', draft.model)
    if (draft.effort) args.push('--effort', draft.effort)

    const abort = new AbortController()
    const turnState: ActiveTurn = { abort, live: '', userMessage }
    this.active.set(id, turnState)
    if (this.sent.size >= 2048) this.sent.delete(this.sent.values().next().value!)
    this.sent.add(dedup)

    const child = spawn(bin, args, {
      cwd: draft.cwd || process.cwd(),
      signal: abort.signal,
      windowsHide: true,
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let finalResponse = ''
    rl.on('line', line => {
      if (!line.trim()) return
      try {
        const ev = JSON.parse(line) as Record<string, unknown>
        if (typeof ev.conversation_id === 'string' && !draft!.nativeId) {
          draft!.nativeId = ev.conversation_id
        }
        if (ev.event === 'delta' && typeof ev.text === 'string') {
          turnState.live += ev.text
        } else if (ev.event === 'step_update') {
          const update = ev.step_update as { text?: string; delta?: string } | undefined
          if (typeof update?.delta === 'string') turnState.live += update.delta
          else if (typeof update?.text === 'string' && update.text.length > turnState.live.length) turnState.live = update.text
        } else if (ev.event === 'result') {
          const result = ev.result as { response?: string; conversation_id?: string } | undefined
          if (result?.conversation_id && !draft!.nativeId) draft!.nativeId = result.conversation_id
          if (typeof result?.response === 'string') finalResponse = result.response
        }
      } catch {}
    })
    child.on('close', code => {
      this.active.delete(id)
      const body = (finalResponse || turnState.live).trim()
      if (body) {
        const seq = (draft!.messages.at(-1)?.seq ?? 0) + 1
        draft!.messages.push({
          seq,
          role: 'assistant',
          text: body,
          at: Date.now(),
          turn: nextTurn,
          final: code === 0 && !abort.signal.aborted,
        })
      }
      this.cachedIndex = undefined
    })
    child.on('error', () => {
      this.active.delete(id)
    })
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: payload } }) + '\n')
  }

  async cancel(id: string): Promise<void> {
    const turn = this.active.get(id)
    if (turn) {
      turn.abort.abort()
      this.active.delete(id)
    }
  }

  async watch(executors: string[]): Promise<void> {
    this.watched = new Set(executors)
  }

  close(): void {
    for (const turn of this.active.values()) turn.abort.abort()
    this.active.clear()
  }
}
