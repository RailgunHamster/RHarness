import { ArchiveCache, needsArchive, readTranscript, transcriptMessages, type HistoryRequest } from './federation-history.ts'
import { appendProgress, visibleActivity } from './federation-activity.ts'
import { mapSessionFiles } from './federation-index.ts'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify, stripVTControlCharacters } from 'node:util'
import { discoverAntigravity, findAntigravity } from './native-catalog.ts'
import { agyPermissionArgs, permissionFields } from './federation-permissions.ts'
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

export const ANTIGRAVITY_DESKTOP_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: false,
  send: false,
  steer: false,
  queue: false,
  cancel: false,
  create: false,
  nativeOpen: false,
  concurrentControl: false,
}

const ANTIGRAVITY_DATA_FOLDERS = ['antigravity', 'antigravity-cli', 'antigravity-ide'] as const
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  updatedAt?: number
  messages: NativeMessage[]
}

interface ActiveTurn {
  inspected?: boolean
  abort: AbortController
  live: string
  progress?: string
  userMessage?: NativeMessage
}

// This restriction is per CLI invocation. It never adds an allowed path, changes
// the user setting, or relies on a model promise or on plan mode to deny writes.
export function agyReadArgs(existing: string[] = []) {
  const deny = [...new Set([...existing, 'write_file(*)','command(*)','mcp(*)',
    'read_url(*)','execute_url(*)','download_url(*)','unsandboxed_command(*)'])]
  return ['--disable-slash-commands', '--settings', JSON.stringify({permissions:{deny}})]
}

export function agyReadCompleted(value: unknown) {
  const step = value as {state?:string;step_type?:string;tool_name?:string;tool_info?:{error?:unknown;output?:unknown};error?:unknown}
  const info = step?.tool_info
  return step?.state === 'DONE' && step.step_type === 'tool' && !step.error && !info?.error &&
    /^(?:read_file|view_file|grep_search|search_files|list_dir|find_by_name|view_file_outline)$/.test(step.tool_name ?? '') &&
    typeof info?.output === 'string' && !!info.output.trim() && !/^(?:error|failed|denied|permission denied|access denied)\b/i.test(info.output.trim())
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

export function parsePbtxtTitle(raw: string): string | undefined {
  const m = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)
  if (!m?.[1]) return undefined
  const body = m[1]
  const bytes: number[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch !== '\\' || i + 1 >= body.length) {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b)
      continue
    }
    const next = body[i + 1]!
    if (next >= '0' && next <= '7') {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))![0]
      bytes.push(parseInt(oct, 8) & 0xff)
      i += oct.length
    } else if (next === 'n') { bytes.push(0x0a); i++ }
    else if (next === 'r') { bytes.push(0x0d); i++ }
    else if (next === 't') { bytes.push(0x09); i++ }
    else if (next === '"' || next === '\\' || next === "'") { bytes.push(next.charCodeAt(0)); i++ }
    else {
      for (const b of Buffer.from(next, 'utf8')) bytes.push(b)
      i++
    }
  }
  const decoded = Buffer.from(bytes).toString('utf8').trim()
  return decoded || undefined
}

export function parseAgyGoalFromTranscript(raw: string): NativeGoalInfo | undefined {
  let steps: NativeGoalStep[] | undefined
  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.includes('update_steps')) continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : []
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue
      const c = call as Record<string, unknown>
      if (c.name !== 'update_steps') continue
      const args = (c.args ?? c.arguments ?? c.input) as Record<string, unknown> | string | undefined
      let obj: Record<string, unknown> | undefined
      if (typeof args === 'string') { try { obj = JSON.parse(args) as Record<string, unknown> } catch {} }
      else if (args && typeof args === 'object') obj = args
      const list = obj?.steps
      if (!Array.isArray(list) || !list.length) continue
      const mapped: NativeGoalStep[] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const s = item as Record<string, unknown>
        const label = String(s.title ?? s.label ?? '').trim()
        if (!label) continue
        const stRaw = String(s.status ?? '').toLowerCase()
        const status: NativeGoalStep['status'] =
          stRaw === 'done' || stRaw === 'completed' ? 'done'
            : stRaw === 'in_progress' || stRaw === 'active' ? 'in_progress'
              : stRaw === 'failed' ? 'failed'
                : stRaw === 'skipped' ? 'skipped'
                  : 'pending'
        mapped.push({ label, status })
      }
      if (mapped.length) steps = mapped
    }
  }
  if (!steps) return undefined
  const current = steps.find(s => s.status === 'in_progress') ?? steps[0]!
  return {
    objective: current.label,
    phase: steps.every(s => s.status === 'done' || s.status === 'skipped') ? 'completed' : 'active',
    steps,
    source: 'Antigravity',
  }
}

export function parseAgyTranscript(raw: string, settings?: Pick<NativeView,'model'|'effort'|'permissions'>, offset?: number): NativeMessage[] {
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
    if (settings) {
      if (typeof row.model === 'string' && row.model.trim()) settings.model = row.model.trim()
      if (typeof row.effort === 'string' && row.effort) settings.effort = row.effort
      const agyMode = permissionFields.agyMode.safeParse(row.permissionMode ?? row.mode).data
      if (agyMode && agyMode !== 'default') settings.permissions = {runtime:'antigravity', agyMode, agySandbox:row.sandbox === true}
    }
    const type = String(row.type ?? '')
    if (row.source === 'MODEL' || row.role === 'assistant' || type === 'PLANNER_RESPONSE') {
      progress = appendProgress(progress, visibleActivity(row))
      if (Array.isArray(row.tool_calls)) for (const call of row.tool_calls) {
        progress = appendProgress(progress, visibleActivity({ ...call, type: 'tool_call' }))
      }
    }
    const at = typeof row.created_at === 'string'
      ? Date.parse(row.created_at)
      : typeof row.timestamp === 'number'
        ? row.timestamp
        : Date.now()
    if (type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string') {
      const inner = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content)?.[1]?.trim() ?? row.content.trim()
      if (!inner) continue
      progress = ''
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(inner)?.[1]
      messages.push({ seq: position ?? seq++, role: 'user', text: inner, at: Number.isFinite(at) ? at : Date.now(), turn, requestId: rhId })
    } else if (row.role === 'user' && typeof (row.text ?? row.content) === 'string') {
      const text = String(row.text ?? row.content).trim()
      if (!text) continue
      progress = ''
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(text)?.[1]
      messages.push({ seq: position ?? seq++, role: 'user', text, at: Number.isFinite(at) ? at : Date.now(), turn, requestId: rhId })
    } else if (
      type === 'PLANNER_RESPONSE' &&
      typeof (row.content ?? row.response ?? row.text) === 'string'
    ) {
      const text = String(row.content ?? row.response ?? row.text).trim()
      if (!text) continue
      messages.push({ seq: position ?? seq++, role: 'assistant', text, at: Number.isFinite(at) ? at : Date.now(), turn: Math.max(1, turn), final: true, ...(progress ? {progress} : {}) })
      progress = ''
    } else if (
      (type === 'ASSISTANT_OUTPUT' || type === 'MODEL_RESPONSE' || row.role === 'assistant' || row.role === 'model') &&
      typeof (row.text ?? row.content ?? row.response) === 'string'
    ) {
      const text = String(row.text ?? row.content ?? row.response).trim()
      if (!text) continue
      messages.push({ seq: position ?? seq++, role: 'assistant', text, at: Number.isFinite(at) ? at : Date.now(), turn: Math.max(1, turn), final: true, ...(progress ? {progress} : {}) })
      progress = ''
    }
  }
  return offset === undefined ? messages.slice(-180) : messages
}

function findAgyTranscriptPath(id: string, home = homedir()): string | undefined {
  for (const folder of ANTIGRAVITY_DATA_FOLDERS) {
    const candidate = join(home, '.gemini', folder, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function findAgyAnnotationPath(id: string, home = homedir()): string | undefined {
  for (const folder of ANTIGRAVITY_DATA_FOLDERS) {
    const candidate = join(home, '.gemini', folder, 'annotations', `${id}.pbtxt`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function findDesktopAntigravityRoots(home = homedir()): string[] {
  const roots: string[] = []
  for (const folder of ANTIGRAVITY_DATA_FOLDERS) {
    const root = join(home, '.gemini', folder)
    if (existsSync(join(root, 'brain'))) roots.push(root)
  }
  return roots
}

async function readDesktopSessionMeta(
  id: string,
  transcriptPath: string,
  home: string,
): Promise<{ title?: string; model?: string }> {
  let title: string | undefined
  let model: string | undefined
  const annPath = findAgyAnnotationPath(id, home)
  if (annPath) {
    try {
      title = parsePbtxtTitle(await readFile(annPath, 'utf8'))
    } catch {}
  }
  try {
    const info = await stat(transcriptPath)
    if (info.size > 0 && info.size <= 16 * 1024 * 1024) {
      const raw = await readFile(transcriptPath, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue
        let row: Record<string, unknown>
        try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
        if (!title && row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string') {
          const inner = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content)?.[1]?.trim() ?? row.content.trim()
          const oneLine = inner.replace(/\s+/g, ' ').trim()
          if (oneLine) title = oneLine.length > 64 ? `${oneLine.slice(0, 63)}…` : oneLine
        }
        if (typeof row.model === 'string' && row.model.trim()) {
          model = row.model.trim()
        }
      }
    }
  } catch {}
  return { title, model }
}

export async function listDesktopAntigravitySessions(
  home = homedir(),
  capabilities: RuntimeCapabilities = ANTIGRAVITY_DESKTOP_CAPABILITIES,
  limit?: number,
): Promise<NativeSession[]> {
  const roots = findDesktopAntigravityRoots(home)
  if (!roots.length) return []
  const entries: Array<{ id: string; transcriptPath: string; createdAtMs: number; mtimeMs: number }> = []
  const seen = new Set<string>()
  for (const root of roots) {
    const brainDir = join(root, 'brain')
    let dirs: string[]
    try { dirs = await readdir(brainDir) } catch { continue }
    for (const dir of dirs) {
      if (!UUID_DIR_RE.test(dir) || seen.has(dir)) continue
      const transcriptPath = join(brainDir, dir, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = await stat(transcriptPath)
        if (!st.isFile() || st.size === 0) continue
        seen.add(dir)
        entries.push({ id: dir, transcriptPath, createdAtMs: st.birthtimeMs || st.ctimeMs, mtimeMs: st.mtimeMs })
      } catch {}
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const top = entries.slice(0, limit)
  const sessions = await mapSessionFiles(
    top, async entry => {
      const meta = await readDesktopSessionMeta(entry.id, entry.transcriptPath, home)
      return {
        id: entry.id,
        nativeSessionId: entry.id,
        runtime: 'antigravity' as const,
        title: meta.title || `Antigravity · ${entry.id.slice(0, 8)}`,
        model: meta.model,
        running: false,
        nativeHint: capabilities.send ? 'agy agentview' : 'Antigravity Desktop（只读）',
        createdAt: Math.round(entry.createdAtMs),
        updatedAt: Math.round(entry.mtimeMs),
        capabilities,
      } satisfies NativeSession
    }, 4,
  )
  return sessions
}

/** Native Antigravity CLI (`agy`) and Desktop session library adapter for conversation discovery, transcripts, and streaming turns. */
export class AntigravityConnector implements NativeRuntimeAdapter {
  readonly runtime = 'antigravity' as const
  readonly label = 'Antigravity'

  private drafts = new Map<string, DraftConversation>()
  private modelOverrides = new Map<string, { model: string; effort?: string }>()
  private active = new Map<string, ActiveTurn>()
  private watched = new Set<string>()
  private sent = new Set<string>()
  private cachedIndex?: { at: number; sessions: NativeSession[] }
  private cachedModels?: { at: number; models: NativeModel[] }

  constructor(
    private readonly home = homedir(),
    private readonly findBin: () => string | undefined = findAntigravity,
    private readonly stateDir?: string,
    private readonly commandPrefix: readonly string[] = [],
  ) {
    for (const d of loadPersistedDrafts<DraftConversation>(this.stateDir, 'antigravity')) {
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
    savePersistedDrafts(this.stateDir, 'antigravity', this.drafts.values())
  }

  permissionKey(id: string) { return this.findDraft(id)?.id ?? id }

  private findDraft(id: string): DraftConversation | undefined {
    const direct = this.drafts.get(id)
    if (direct) return direct
    for (const d of this.drafts.values()) {
      if (d.nativeId === id) return d
    }
    return undefined
  }

  get capabilities(): RuntimeCapabilities {
    return this.findBin() ? ANTIGRAVITY_CAPABILITIES : ANTIGRAVITY_DESKTOP_CAPABILITIES
  }

  async probe() {
    const bin = this.findBin()
    if (bin) return { available: true, detail: '已连接 Antigravity CLI (agy)，原生会话可在 agy agentview 查看' }
    if (findDesktopAntigravityRoots(this.home).length > 0) {
      return { available: true, detail: '已连接本机 Antigravity 桌面端会话库（只读；安装 agy CLI 后可双向发消息）' }
    }
    return { available: false, detail: '本机未检测到 Antigravity CLI (agy) 或桌面端会话库 (~/.gemini/antigravity)' }
  }

  async index() {
    const bin = this.findBin()
    const desktopRoots = findDesktopAntigravityRoots(this.home)
    if (!bin && !desktopRoots.length) {
      throw Object.assign(new Error('本机未检测到 Antigravity CLI (agy) 或桌面端会话库'), { notSent: true })
    }
    let listed: NativeSession[]
    if (this.cachedIndex && Date.now() - this.cachedIndex.at < 4000) {
      listed = this.cachedIndex.sessions
    } else if (bin) {
      const { stdout } = await execFileAsync(bin, [...this.commandPrefix, 'conversations', 'list', '--sort', 'age', '--limit', '0'], {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      })
      listed = parseAgyConversationsList(stdout)
      if (!listed.length && desktopRoots.length) {
        listed = await listDesktopAntigravitySessions(this.home, ANTIGRAVITY_CAPABILITIES)
      } else if (listed.length) {
        listed = await mapSessionFiles(listed, async s => {
          if (s.createdAt && s.updatedAt) return s
          const tp = findAgyTranscriptPath(s.id, this.home)
          if (!tp) return s
          try {
            const st = await stat(tp)
            return {
              ...s,
              ...(s.createdAt ? {} : { createdAt: Math.round(st.birthtimeMs || st.ctimeMs) }),
              ...(s.updatedAt ? {} : { updatedAt: Math.round(st.mtimeMs) }),
            }
          } catch { return s }
        })
      }
      this.cachedIndex = { at: Date.now(), sessions: listed }
    } else {
      listed = await listDesktopAntigravitySessions(this.home, ANTIGRAVITY_DESKTOP_CAPABILITIES)
      this.cachedIndex = { at: Date.now(), sessions: listed }
    }
    const merged = new Map<string, NativeSession>()
    for (const d of this.drafts.values()) {
      const key = d.nativeId ?? d.id
      const isPendingDraft = !d.nativeId && d.messages.length === 0
      merged.set(key, {
        id: d.id,
        nativeSessionId: key,
        ...(d.nativeId && d.nativeId !== d.id ? { aliases: [d.id] } : {}),
        runtime: 'antigravity',
        title: d.title,
        cwd: d.cwd,
        model: d.model,
        running: this.active.has(d.id),
        nativeHint: isPendingDraft ? '草稿 · 发送首条消息后由 agy 正式落盘' : 'agy agentview',
        createdAt: d.createdAt,
        updatedAt: d.updatedAt ?? d.messages.at(-1)?.at ?? d.createdAt,
        ...(isPendingDraft ? { empty: true } : {}),
        capabilities: this.capabilities,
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
    if (!this.findBin()) return { models: [] }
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

  private archive = new ArchiveCache()
  private reviewCapable?: Promise<boolean>
  private supportsReadReview() {
    const bin = this.findBin()
    if (!bin) return Promise.resolve(false)
    return this.reviewCapable ??= execFileAsync(bin, [...this.commandPrefix,'--help'], {
      timeout:5000, windowsHide:true, encoding:'utf8',
    }).then(({stdout,stderr}) => ['--settings','--disable-slash-commands'].every(flag => (stdout + stderr).includes(flag)), () => false)
  }

  private async readRules() {
    const path = join(this.home, '.gemini', 'antigravity-cli', 'settings.json')
    if (!existsSync(path)) return agyReadArgs()
    const settings = JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/, ''))
    const deny = settings?.permissions?.deny ?? []
    if (!Array.isArray(deny) || deny.some(v => typeof v !== 'string')) throw new Error('无法保留已有只读规则')
    return agyReadArgs(deny)
  }
  async view(id: string, page?: HistoryRequest): Promise<NativeView> {
    let hasMore = false
    const draft = this.findDraft(id)
    const activeKey = draft?.id ?? id
    const nativeId = draft?.nativeId ?? id
    const caps = this.capabilities
    let messages: NativeMessage[] = []
    let goal: NativeGoalInfo | undefined
    let title = draft?.title
    let model = draft?.model
    const settings: Pick<NativeView,'model'|'effort'|'permissions'> = {}
    const transcriptPath = findAgyTranscriptPath(nativeId, this.home)
    if (transcriptPath) {
      try {
        if (page) {
          const {raw, offset} = await readTranscript(transcriptPath)
          hasMore = offset > 0
          let parsed = parseAgyTranscript(raw, settings, offset)
          if (hasMore && (needsArchive(page) || !parsed.length)) {
            parsed = await this.archive.get(transcriptPath, () => transcriptMessages(transcriptPath, (line, start) => parseAgyTranscript(line, undefined, start)))
            hasMore = false
          }
          if (parsed.length >= messages.length || hasMore && parsed.length) messages = parsed
          goal = parseAgyGoalFromTranscript(raw)
        } else {
          const info = await stat(transcriptPath)
          if (info.size <= 16 * 1024 * 1024) {
            const raw = await readFile(transcriptPath, 'utf8')
            messages = parseAgyTranscript(raw, settings)
            goal = parseAgyGoalFromTranscript(raw)
          }
        }
      } catch (error) { if (page) throw error }
      if (!title || !model) {
        const meta = await readDesktopSessionMeta(nativeId, transcriptPath, this.home)
        if (!title && meta.title) title = meta.title
        if (!model && meta.model) model = meta.model
      }
    }
    if (draft && draft.messages.length > messages.length) {
      messages = [...draft.messages]
    }
    // The transcript can be longer than the local draft. Match the tool receipt
    // to the exact echoed request rather than copying the latest turn's status.
    const terminal = draft?.messages.at(-1)
    if (terminal?.inspected && !terminal.cliEnd && draft) {
      const request = draft.messages.findLast(m => m.role === 'user')
      const echo = messages.findLast(m => m.role === 'user')
      const answer = messages.at(-1)
      if (request?.requestId && echo?.requestId === request.requestId && answer?.role === 'assistant' &&
          answer.turn === echo.turn && answer.text === terminal.text) answer.inspected = true
    }
    const runningTurn = this.active.get(activeKey)
    if (runningTurn?.userMessage && !messages.some(m => m.requestId && m.requestId === runningTurn.userMessage?.requestId)) {
      messages = [...messages, runningTurn.userMessage]
    }
    const running = !!runningTurn
    const last = messages.at(-1)
    const lastEnd = running ? undefined : cliEndReason(messages, draft)
    const delivered = lastEnd === 'completed' && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    const override = this.modelOverrides.get(activeKey) ?? this.modelOverrides.get(id)
    model = settings.model ?? override?.model ?? model
    const isPendingDraft = Boolean(draft && !draft.nativeId && !messages.length)
    return {
      id,
      nativeSessionId: nativeId,
      runtime: 'antigravity',
      title: title || `Antigravity · ${nativeId.slice(0, 8)}`,
      cwd: draft?.cwd,
      ...(draft?.cwd && !page && await this.supportsReadReview() ? {nativeReadReview:true} : {}),
      model,
      permissions: settings.permissions,
      effort: settings.effort ?? override?.effort ?? draft?.effort,
      ...(override && (override.model !== model || (settings.effort && override.effort && settings.effort !== override.effort))
        ? {nextModel:override} : {}),
      running,
      nativeHint: isPendingDraft
        ? '草稿 · 发送首条消息后由 agy 正式落盘'
        : caps.send ? 'agy agentview' : 'Antigravity Desktop（只读）',
      createdAt: draft?.createdAt,
      updatedAt: draft?.updatedAt ?? last?.at ?? draft?.createdAt,
      capabilities: caps,
      messages,
      ...(hasMore ? {hasMore:true} : {}),
      cursor: last?.seq ?? 0,
      live: runningTurn?.live ?? '',
      liveProgress: runningTurn?.progress,
      pending: [],
      delivered,
      lastEnd,
      ...(goal ? { goal } : {}),
    }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    const bin = this.findBin()
    if (!bin) throw Object.assign(new Error('当前设备仅检测到 Antigravity 桌面端会话库（只读）；安装 agy CLI 后可从协调中介新建会话。'), { notSent: true })
    const id = `agy-${randomUUID()}`
    const now = Date.now()
    this.drafts.set(id, {
      id,
      title: options.title?.trim() || `Antigravity · ${id.slice(4, 12)}`,
      cwd: options.cwd,
      model: options.model,
      effort: options.effort,
      systemPrompt: options.systemPrompt?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      messages: [],
    })
    this.persistDrafts()
    this.cachedIndex = undefined
    return { id }
  }

  async setModel(id: string, opts: { provider?: string; model: string; effort?: string }) {
    const draft = this.findDraft(id)
    const activeKey = draft?.id ?? id
    this.modelOverrides.set(activeKey, { model: opts.model, effort: opts.effort })
    this.modelOverrides.set(id, { model: opts.model, effort: opts.effort })
    if (draft) {
      draft.model = opts.model
      draft.effort = opts.effort
      draft.updatedAt = Date.now()
      this.persistDrafts()
    }
    return { provider: opts.provider ?? 'antigravity', model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) }
  }

  async send(id: string, text: string, requestId: string, _mode?: 'steer' | 'queue', permissions?: NativePermissions): Promise<void> {
    const found = this.findDraft(id)
    const activeKey = found?.id ?? id
    const dedup = `${activeKey}:${requestId}`
    if (this.sent.has(dedup)) return
    if (this.active.has(activeKey)) throw Object.assign(new Error('Antigravity 会话正在执行中，请等待本轮结束或先停止'), { notSent: true })
    const bin = this.findBin()
    if (!bin) throw Object.assign(new Error('当前设备仅检测到 Antigravity 桌面端会话库（只读）；安装 agy CLI 后可双向发送消息。'), { notSent: true })

    const inspection = text.startsWith('[RH:AUDIT:' + requestId + ']\n[RH:READ_ONLY]\n')
    let readArgs: string[] = []
    if (inspection) {
      if (!found?.cwd || (permissions?.runtime === 'antigravity' && !['plan','default'].includes(permissions.agyMode)) || !await this.supportsReadReview()) throw Object.assign(new Error('原生只读取证不可用'), {notSent:true})
      try { readArgs = await this.readRules() }
      catch { throw Object.assign(new Error('无法安全加载原生权限规则'), {notSent:true}) }
      if (this.active.has(activeKey)) throw Object.assign(new Error('Antigravity 会话正忙'), {notSent:true})
    }
    let draft = found
    if (!draft) {
      const now = Date.now()
      draft = { id, nativeId: id, title: `Antigravity · ${id.slice(0, 8)}`, createdAt: now, updatedAt: now, messages: [] }
      this.drafts.set(id, draft)
    }
    const nextTurn = (draft.messages.at(-1)?.turn ?? 0) + 1
    const nextSeq = (draft.messages.at(-1)?.seq ?? 0) + 1
    const now = Date.now()
    const userMessage: NativeMessage = { seq: nextSeq, role: 'user', text, at: now, turn: nextTurn, requestId }
    draft.messages.push(userMessage)
    draft.updatedAt = now
    this.persistDrafts()

    const basePayload = (this.watched.has(activeKey) || this.watched.has(id)) && !text.startsWith('[RH:') ? text + DELIVERY_HINT : text
    const payload = draft.systemPrompt && !draft.systemPromptSent
      ? `[会话初始角色/规则要求]\n${draft.systemPrompt}\n\n[消息正文]\n${basePayload}`
      : basePayload
    if (draft.systemPrompt && !draft.systemPromptSent) draft.systemPromptSent = true
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', ...agyPermissionArgs(permissions), ...readArgs]
    if (draft.nativeId) args.push('--conversation', draft.nativeId)
    const ov = this.modelOverrides.get(activeKey) ?? this.modelOverrides.get(id)
    const effectiveModel = ov?.model ?? draft.model
    const effectiveEffort = ov ? ov.effort : draft.effort
    if (effectiveModel) args.push('--model', effectiveModel)
    if (effectiveEffort) args.push('--effort', effectiveEffort)

    const abort = new AbortController()
    const turnState: ActiveTurn = { abort, live: '', userMessage }
    this.active.set(activeKey, turnState)
    if (this.sent.size >= 2048) this.sent.delete(this.sent.values().next().value!)
    this.sent.add(dedup)
    this.cachedIndex = undefined

    const child = spawn(bin, [...this.commandPrefix, ...args], {
      cwd: draft.cwd || process.cwd(),
      signal: abort.signal,
      windowsHide: true,
    })
    let stderrBuf = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      stderrBuf = (stderrBuf + String(chunk)).slice(-2000)
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let finalResponse = ''
    let resultError = ''
    rl.on('line', line => {
      if (!line.trim()) return
      try {
        const ev = JSON.parse(line) as Record<string, unknown>
        if (typeof ev.conversation_id === 'string' && !draft!.nativeId) {
          draft!.nativeId = ev.conversation_id
          draft!.updatedAt = Date.now()
          this.persistDrafts()
        }
        turnState.progress = appendProgress(turnState.progress, visibleActivity(ev))
        if (ev.event === 'delta' && typeof ev.text === 'string') {
          turnState.live += ev.text
        } else if (ev.event === 'step_update') {
          if (inspection && agyReadCompleted(ev.step_update)) turnState.inspected = true
          const update = ev.step_update as { type?: string; text?: string; delta?: string } | undefined
          turnState.progress = appendProgress(turnState.progress, visibleActivity(update))
          if (/reasoning|think|thought|tool/i.test(update?.type ?? '')) return
          if (typeof update?.delta === 'string') turnState.live += update.delta
          else if (typeof update?.text === 'string' && update.text.length > turnState.live.length) turnState.live = update.text
        } else if (ev.event === 'result') {
          const result = ev.result as { response?: string; conversation_id?: string; status?: string; error?: string | null } | undefined
          if (result?.conversation_id && !draft!.nativeId) {
            draft!.nativeId = result.conversation_id
            draft!.updatedAt = Date.now()
            this.persistDrafts()
          }
          if (typeof result?.response === 'string') finalResponse = result.response
          if (typeof result?.error === 'string' && result.error.trim()) resultError = result.error.trim()
          else if (typeof result?.status === 'string' && result.status !== 'SUCCESS') resultError = result.status
        }
      } catch {}
    })
    let settled = false
    const finish = (code: number | null, launchError?: string) => {
      if (settled) return
      settled = true
      if (this.active.get(activeKey) === turnState) this.active.delete(activeKey)
      if (draft!.messages.at(-1)?.requestId !== requestId) return
      finishCliTurn(draft!, {
        label: 'Antigravity CLI', turn: nextTurn, code, aborted: abort.signal.aborted,
        body: finalResponse || turnState.live, progress: turnState.progress,
        failure: launchError ?? (resultError || undefined), stderr: stderrBuf,
      })
      const answer = draft!.messages.at(-1)
      if (turnState.inspected && answer?.final && !answer.cliEnd) answer.inspected = true
      this.persistDrafts()
      this.cachedIndex = undefined
    }
    child.on('close', code => finish(code))
    child.on('error', err => finish(null, err.message))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: payload } }) + '\n')
  }

  async cancel(id: string): Promise<void> {
    const activeKey = this.findDraft(id)?.id ?? id
    const turn = this.active.get(activeKey)
    if (turn) {
      turn.abort.abort()
      this.active.delete(activeKey)
    }
  }

  async deleteEmpty(id: string): Promise<void> {
    const draft = this.findDraft(id)
    if (!draft) return
    if (this.active.has(draft.id)) throw new Error('该会话正在运行中，无法删除')
    if (draft.nativeId || draft.messages.length > 0) {
      throw new Error('仅允许删除尚未发过任何消息的空草稿')
    }
    this.drafts.delete(draft.id)
    this.persistDrafts()
    this.cachedIndex = undefined
  }

  async watch(executors: string[]): Promise<void> {
    this.watched = new Set(executors)
  }

  close(): void {
    for (const turn of this.active.values()) turn.abort.abort()
    this.active.clear()
  }
}
