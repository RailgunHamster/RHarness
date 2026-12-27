import { ArchiveCache, needsArchive, readTranscript, transcriptMessages, type HistoryRequest } from './federation-history.ts'
import { permissionFields } from './federation-permissions.ts'
import { appendProgress, visibleActivity } from './federation-activity.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { cliEndReason, finishCliTurn, loadPersistedDrafts, savePersistedDrafts } from './federation-drafts.ts'
import type {
  NativeCreation,
  NativePermissions,
  NativeGoalInfo,
  NativeGoalStep,
  NativeMessage,
  NativeModel,
  NativeRuntimeAdapter,
  NativeSession,
  NativeView,
  RuntimeCapabilities,
} from './federation-types.ts'

export const CLAUDE_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: true,
  send: true,
  steer: false,
  queue: true,
  cancel: true,
  create: true,
  nativeOpen: false,
  concurrentControl: false,
}

const DELIVERY_LINE = /(?:^|\n)\[RH:DELIVER\]\s*$/
const DELIVERY_HINT =
  '\n\n[RHarness] 此会话已连接独立审计员。仅在正式交付完整成果时，在最终回复末尾单独一行写 [RH:DELIVER]；普通沟通或未完成时不要加此标记。'

export function findClaudeBinary(): string | undefined {
  const override = process.env.RHARNESS_CLAUDE_COMMAND
  if (override && statSync(override, { throwIfNoEntry: false })?.isFile()) return override
  const executable = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  return dirs.map(d => join(d, executable)).find(f => statSync(f, { throwIfNoEntry: false })?.isFile())
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(p => p && typeof p === 'object' && (p as { type?: string }).type === 'text' && typeof (p as { text?: string }).text === 'string')
    .map(p => (p as { text: string }).text)
    .join('\n')
}

export function parseClaudeGoalFromTranscript(raw: string): NativeGoalInfo | undefined {
  let steps: NativeGoalStep[] | undefined
  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.includes('TodoWrite')) continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const msg = row.message && typeof row.message === 'object' ? row.message as Record<string, unknown> : undefined
    const content = Array.isArray(msg?.content) ? msg.content : []
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (p.type !== 'tool_use' || p.name !== 'TodoWrite') continue
      const input = p.input && typeof p.input === 'object' ? p.input as Record<string, unknown> : undefined
      const todos = input?.todos
      if (!Array.isArray(todos) || !todos.length) continue
      const mapped: NativeGoalStep[] = []
      for (const item of todos) {
        if (!item || typeof item !== 'object') continue
        const t = item as Record<string, unknown>
        const label = String(t.content ?? t.activeForm ?? '').trim()
        if (!label) continue
        const stRaw = String(t.status ?? '').toLowerCase()
        const status: NativeGoalStep['status'] =
          stRaw === 'completed' || stRaw === 'done' ? 'done'
            : stRaw === 'in_progress' ? 'in_progress'
              : 'pending'
        mapped.push({ label, status })
      }
      if (mapped.length) steps = mapped
    }
  }
  if (!steps) return undefined
  const active = steps.find(s => s.status === 'in_progress') ?? steps[0]!
  return {
    objective: active.label,
    phase: steps.every(s => s.status === 'done') ? 'completed' : 'active',
    steps,
    source: 'Claude Code',
  }
}

export function parseClaudeTranscript(raw: string, settings?: Pick<NativeView, 'model' | 'permissions'>, offset?: number): NativeMessage[] {
  const messages: NativeMessage[] = []
  let seq = 1
  let turn = 0
  let progress = ''
  for (const line of raw.split('\n')) {
    const position = offset === undefined ? undefined : offset + 1
    if (offset !== undefined) offset += Buffer.byteLength(line) + 1
    if (!line.trim()) continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const msg = (row.message && typeof row.message === 'object' ? row.message : row) as Record<string, unknown>
    const role = msg.role
    if (role !== 'user' && role !== 'assistant') continue
    if (settings) {
      const mode = permissionFields.permissionMode.safeParse(row.permissionMode).data
      if (mode) settings.permissions = { runtime: 'claude', permissionMode: mode }
      if (role === 'assistant' && typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<')) settings.model = msg.model
    }
    if (role === 'assistant') progress = appendProgress(progress, visibleActivity(msg.content))
    const text = extractText(msg.content).trim()
    if (!text) continue
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Date.now()
    if (role === 'user') {
      progress = ''
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(text)?.[1]
      messages.push({ seq: position ?? seq++, role: 'user', text, at: Number.isFinite(at) ? at : Date.now(), turn, requestId: rhId })
    } else {
      messages.push({ seq: position ?? seq++, role: 'assistant', text, at: Number.isFinite(at) ? at : Date.now(), turn: Math.max(1, turn), final: true, ...(progress ? {progress} : {}) })
      progress = ''
    }
  }
  return offset === undefined ? messages.slice(-180) : messages
}

/** Native Claude Code CLI runtime adapter for local project transcripts and streaming turns. */
export class ClaudeConnector implements NativeRuntimeAdapter {
  readonly runtime = 'claude' as const
  readonly label = 'Claude Code'
  readonly capabilities = CLAUDE_CAPABILITIES

  private active = new Map<string, { abort: AbortController; live: string; progress: string }>()
  private drafts = new Map<string, {
    id: string
    title: string
    cwd?: string
    reportedModel?: string
    model?: string
    permissionMode?: NativeCreation['permissionMode']
    systemPrompt?: string
    createdAt: number
    updatedAt?: number
    messages: NativeMessage[]
  }>()
  private files = new Map<string, string>()
  private modelOverrides = new Map<string, { model: string; effort?: string }>()
  private watched = new Set<string>()
  private sent = new Set<string>()

  constructor(
    private readonly home = homedir(),
    private readonly findBinary: () => string | undefined = findClaudeBinary,
    private readonly stateDir?: string,
    private readonly commandPrefix: string[] = [],
  ) {
    for (const d of loadPersistedDrafts<{
      id: string
      title: string
      cwd?: string
      model?: string
      permissionMode?: NativeCreation['permissionMode']
      systemPrompt?: string
      createdAt: number
      updatedAt?: number
      messages: NativeMessage[]
    }>(this.stateDir, 'claude')) {
      if (d?.id) {
        this.drafts.set(d.id, {
          ...d,
          messages: Array.isArray(d.messages) ? d.messages : [],
          createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
          updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : (typeof d.createdAt === 'number' ? d.createdAt : Date.now()),
        })
      }
    }
  }

  private persistDrafts(): void {
    savePersistedDrafts(this.stateDir, 'claude', this.drafts.values())
  }

  async probe() {
    const bin = this.findBinary()
    if (!bin) return { available: false, detail: '本机未安装 Claude Code CLI (claude)' }
    return { available: true, detail: '已检测到本机 Claude Code CLI' }
  }

  private async scanFiles(): Promise<Array<{ id: string; path: string; ctime: number; mtime: number }>> {
    const root = join(process.env.CLAUDE_CONFIG_DIR || join(this.home, '.claude'), 'projects')
    const found: Array<{ id: string; path: string; ctime: number; mtime: number }> = []
    let projects
    try { projects = await readdir(root, { withFileTypes: true }) } catch { return [] }
    for (const dir of projects) {
      if (!dir.isDirectory()) continue
      const pDir = join(root, dir.name)
      let entries
      try { entries = await readdir(pDir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (!entry.isFile() || !/^[0-9a-f-]{36}\.jsonl$/i.test(entry.name)) continue
        const full = join(pDir, entry.name)
        try {
          const st = await stat(full)
          const id = basename(entry.name, '.jsonl')
          this.files.set(id, full)
          found.push({ id, path: full, ctime: Math.round(st.birthtimeMs || st.ctimeMs), mtime: Math.round(st.mtimeMs) })
        } catch {}
      }
    }
    return found.sort((a, b) => b.mtime - a.mtime)
  }

  async index() {
    const bin = this.findBinary()
    if (!bin) throw Object.assign(new Error('本机未安装 Claude Code CLI'), { notSent: true })
    const scanned = await this.scanFiles()
    const sessions: NativeSession[] = [
      ...[...this.drafts.values()].map(d => {
        const isPendingDraft = d.messages.length === 0 && !this.files.has(d.id)
        return {
          id: d.id,
          nativeSessionId: d.id,
          runtime: 'claude' as const,
          title: d.title,
          cwd: d.cwd,
          model: d.reportedModel ?? d.model,
          running: this.active.has(d.id),
          createdAt: d.createdAt,
          updatedAt: d.updatedAt ?? d.messages.at(-1)?.at ?? d.createdAt,
          ...(isPendingDraft ? { empty: true } : {}),
          capabilities: CLAUDE_CAPABILITIES,
        }
      }),
      ...scanned
        .filter(item => !this.drafts.has(item.id))
        .map(item => ({
          id: item.id,
          nativeSessionId: item.id,
          runtime: 'claude' as const,
          title: `Claude · ${item.id.slice(0, 8)}`,
          running: this.active.has(item.id),
          createdAt: item.ctime,
          updatedAt: item.mtime,
          capabilities: CLAUDE_CAPABILITIES,
        })),
    ]
    return { url: '', sessions }
  }

  async models(): Promise<{ models: NativeModel[] }> {
    if (!this.findBinary()) return { models: [] }
    return {
      models: [
        { provider: 'claude', runtime: 'claude', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: [] },
        { provider: 'claude', runtime: 'claude', id: 'claude-opus-4-1', name: 'Claude Opus 4.1', efforts: [] },
      ],
    }
  }

  private archive = new ArchiveCache()
  async view(id: string, page?: HistoryRequest): Promise<NativeView> {
    let hasMore = false
    const draft = this.drafts.get(id)
    let messages: NativeMessage[] = draft ? [...draft.messages] : []
    let goal: NativeGoalInfo | undefined
    const settings: Pick<NativeView, 'model' | 'permissions'> = {}
    const file = this.files.get(id)
    if (file) {
      try {
        if (page) {
          const {raw, offset} = await readTranscript(file)
          hasMore = offset > 0
          let parsed = parseClaudeTranscript(raw, settings, offset)
          if (hasMore && (needsArchive(page) || !parsed.length)) {
            parsed = await this.archive.get(file, () => transcriptMessages(file, (line, start) => parseClaudeTranscript(line, undefined, start)))
            hasMore = false
          }
          if (parsed.length >= messages.length || hasMore && parsed.length) messages = parsed
          goal = parseClaudeGoalFromTranscript(raw)
        } else {
          const raw = await readFile(file, 'utf8')
          const parsed = parseClaudeTranscript(raw, settings)
          if (parsed.length >= messages.length) messages = parsed
          goal = parseClaudeGoalFromTranscript(raw)
        }
      } catch (error) { if (page) throw error }
    }
    const turn = this.active.get(id)
    const last = messages.at(-1)
    const lastEnd = turn ? undefined : cliEndReason(messages, draft)
    const delivered = lastEnd === 'completed' && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    const ov = this.modelOverrides.get(id)
    return {
      id,
      nativeSessionId: id,
      runtime: 'claude',
      permissions: settings.permissions ?? (draft?.permissionMode ? { runtime: 'claude', permissionMode: draft.permissionMode } : undefined),
      title: draft?.title || `Claude · ${id.slice(0, 8)}`,
      cwd: draft?.cwd,
      model: settings.model ?? draft?.reportedModel ?? ov?.model ?? draft?.model,
      ...(ov && settings.model && ov.model !== settings.model ? {nextModel:ov} : {}),
      ...(ov?.effort ? { effort: ov.effort } : {}),
      running: !!turn,
      createdAt: draft?.createdAt,
      updatedAt: last?.at ?? draft?.createdAt,
      capabilities: CLAUDE_CAPABILITIES,
      messages,
      ...(hasMore ? {hasMore:true} : {}),
      cursor: last?.seq ?? 0,
      liveProgress: turn?.progress,
      live: turn?.live ?? '',
      pending: [],
      delivered,
      lastEnd,
      ...(goal ? { goal } : {}),
    }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    if (!this.findBinary()) throw Object.assign(new Error('本机未安装 Claude Code CLI'), { notSent: true })
    const id = randomUUID()
    const now = Date.now()
    this.drafts.set(id, {
      id,
      title: options.title?.trim() || `Claude · ${id.slice(0, 8)}`,
      cwd: options.cwd,
      model: options.model,
      permissionMode: options.permissionMode,
      systemPrompt: options.systemPrompt?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      messages: [],
    })
    this.persistDrafts()
    return { id }
  }

  async setModel(id: string, opts: { provider?: string; model: string; effort?: string }) {
    this.modelOverrides.set(id, { model: opts.model, effort: opts.effort })
    const draft = this.drafts.get(id)
    if (draft) {
      draft.model = opts.model
      draft.updatedAt = Date.now()
      this.persistDrafts()
    }
    return { provider: opts.provider ?? 'claude', model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) }
  }

  async send(id: string, text: string, requestId: string, _mode?: 'steer' | 'queue', permissions?: NativePermissions): Promise<void> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return
    const bin = this.findBinary()
    if (!bin) throw Object.assign(new Error('本机未安装 Claude Code CLI'), { notSent: true })
    if (this.active.has(id)) throw Object.assign(new Error('Claude 会话正在执行中'), { notSent: true })

    let draft = this.drafts.get(id)
    const resume = !draft || this.files.has(id) || draft.messages.some(m => m.role === 'assistant' && !m.cliEnd)
    if (!draft) {
      const now = Date.now()
      draft = { id, title: `Claude · ${id.slice(0, 8)}`, createdAt: now, updatedAt: now, messages: [] }
      this.drafts.set(id, draft)
    }
    const turnNo = (draft.messages.at(-1)?.turn ?? 0) + 1
    const now = Date.now()
    draft.messages.push({ seq: (draft.messages.at(-1)?.seq ?? 0) + 1, role: 'user', text, at: now, turn: turnNo, requestId })
    draft.updatedAt = now
    this.persistDrafts()
    const payload = this.watched.has(id) && !text.startsWith('[RH:') ? text + DELIVERY_HINT : text
    const args = ['-p', payload, '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
    args.push(resume ? '--resume' : '--session-id', id)
    const effectiveModel = this.modelOverrides.get(id)?.model ?? draft.model
    if (effectiveModel) args.push('--model', effectiveModel)
    const permissionMode = permissions?.runtime === 'claude' ? permissions.permissionMode : draft.permissionMode
    if (permissionMode) args.push('--permission-mode', permissionMode)
    if (draft.systemPrompt) args.push('--append-system-prompt', draft.systemPrompt)

    const abort = new AbortController()
    const activeTurn = { abort, live: '', progress: '' }
    this.active.set(id, activeTurn)
    this.sent.add(dedup)
    // The prompt is supplied in argv. An open stdin pipe keeps Claude waiting for more input.
    const child = spawn(bin, [...this.commandPrefix, ...args], {
      cwd: draft.cwd || process.cwd(), signal: abort.signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderrBuf = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      stderrBuf = (stderrBuf + String(chunk)).slice(-2000)
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let finalText = ''
    let failure: string | undefined
    rl.on('line', line => {
      try {
        const ev = JSON.parse(line) as Record<string, unknown>
        if (ev.type === 'stream_event' && ev.event && typeof ev.event === 'object') {
          const part = ev.event as { delta?: { type?: string; text?: string }; content_block?: unknown }
          activeTurn.progress = appendProgress(activeTurn.progress, visibleActivity(part.content_block))
          activeTurn.progress = appendProgress(activeTurn.progress, visibleActivity(part.delta), true)
          if (part.delta?.type === 'text_delta' && part.delta.text) activeTurn.live += part.delta.text
        } else if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
          const model = (ev.message as {model?:unknown}).model
          if (typeof model === 'string' && model && !model.startsWith('<')) draft!.reportedModel = model
          activeTurn.progress = appendProgress(activeTurn.progress, visibleActivity((ev.message as {content?:unknown}).content))
          const t = extractText((ev.message as { content?: unknown }).content)
          if (t) activeTurn.live = t
        } else if (ev.type === 'result') {
          if (typeof ev.result === 'string') finalText = ev.result
          if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) {
            failure = finalText || (Array.isArray(ev.errors) ? ev.errors.join('\n') : 'Claude Code 未正常完成')
          }
        }
      } catch {}
    })
    let settled = false
    const finish = (code: number | null, launchError?: string) => {
      if (settled) return
      settled = true
      if (this.active.get(id) === activeTurn) this.active.delete(id)
      if (draft!.messages.at(-1)?.requestId !== requestId) return
      finishCliTurn(draft!, {
        label: 'Claude Code CLI', turn: turnNo, code, aborted: abort.signal.aborted,
        body: finalText || activeTurn.live, progress: activeTurn.progress,
        failure: launchError ?? failure, stderr: stderrBuf,
      })
      this.persistDrafts()
    }
    child.on('close', code => finish(code))
    child.on('error', err => finish(null, err.message))
  }

  async cancel(id: string): Promise<void> {
    const turn = this.active.get(id)
    if (turn) {
      turn.abort.abort()
      this.active.delete(id)
    }
  }

  async deleteEmpty(id: string): Promise<void> {
    if (this.active.has(id)) throw new Error('该会话正在运行中，无法删除')
    const draft = this.drafts.get(id)
    if (!draft) return
    if (draft.messages.length > 0 || this.files.has(id)) {
      throw new Error('仅允许删除尚未发过任何消息的空草稿')
    }
    this.drafts.delete(id)
    this.persistDrafts()
  }

  async watch(executors: string[]): Promise<void> {
    this.watched = new Set(executors)
  }

  close(): void {
    for (const turn of this.active.values()) turn.abort.abort()
    this.active.clear()
  }
}
