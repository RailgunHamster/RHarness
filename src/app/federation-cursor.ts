import { ArchiveCache, needsArchive, readTranscript, transcriptMessages, type HistoryRequest } from './federation-history.ts'
import { appendProgress, visibleActivity } from './federation-activity.ts'
import { mapSessionFiles } from './federation-index.ts'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { grokSessions, grokStoredTranscript, type GrokSession } from './grok-build.ts'
import { desktopError, grokDesktop, type GrokDesktop, type GrokPanel } from './grok-desktop.ts'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import {
  queryCursorCatalog as discoverCursorCatalog,
  findCursorAgentBundle,
  cursorEnvironmentToken as resolveCursorAuthToken,
  type CatalogGroup,
} from './native-catalog.ts'
import { createCursorEventCollector } from './session-events.ts'
import { cursorPermissionArgs } from './federation-permissions.ts'
import { cliEndReason, finishCliTurn, loadPersistedDrafts, savePersistedDrafts } from './federation-drafts.ts'
import type {
  NativeCreation,
  NativePermissions,
  NativeMessage,
  NativeModel,
  NativeRuntimeAdapter,
  NativeSession,
  NativeView,
  RuntimeCapabilities,
} from './federation-types.ts'

export const CURSOR_CAPABILITIES: RuntimeCapabilities = {
  supportsCursorSandbox: process.platform !== 'win32',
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

export const CURSOR_DESKTOP_CAPABILITIES: RuntimeCapabilities = {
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

const execFileAsync = promisify(execFile)

function desktopStatus(session: GrokSession, panel?: GrokPanel) {
  if (session.archived || !panel) return {
    running:false, capabilities:CURSOR_DESKTOP_CAPABILITIES,
    nativeHint:session.archived ? 'Grok Build · 已归档（只读）' : 'Grok Build 桌面会话（只读）',
  }
  return {
    running:panel.running, grokDesktop:true,
    nativeHint:panel.blocked ? 'Grok Build · 桌面草稿受保护' : 'Grok Build · 桌面已连接',
    capabilities:{
      ...CURSOR_DESKTOP_CAPABILITIES, send:!panel.blocked, queue:!panel.blocked,
      steer:panel.running && !panel.blocked && panel.steer, cancel:panel.running && panel.cancel,
    },
  }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DELIVERY_LINE = /(?:^|\n)\[RH:DELIVER\]\s*$/
const DELIVERY_HINT =
  '\n\n[RHarness] 此会话已连接独立审计员。仅在正式交付完整成果时，在最终回复末尾单独一行写 [RH:DELIVER]；普通沟通或未完成时不要加此标记。'

interface CursorDraft {
  reportedModel?: string
  id: string
  title: string
  cwd?: string
  model?: string
  cursorMode?: NativeCreation['cursorMode']
  systemPrompt?: string
  systemPromptSent?: boolean
  createdAt: number
  updatedAt: number
  messages: NativeMessage[]
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(p => p && typeof p === 'object' && (p as { type?: string }).type === 'text' && typeof (p as { text?: string }).text === 'string')
    .map(p => (p as { text: string }).text)
    .join('\n')
}

export function parseCursorTranscript(raw: string, fallbackTimeMs?: number, offset?: number): NativeMessage[] {
  const messages: NativeMessage[] = []
  let seq = 1
  let turn = 0
  let progress = ''
  const readCalls = new Set<string>()
  let inspected = false
  let lastAt = fallbackTimeMs ?? Date.now()

  for (const line of raw.split('\n')) {
    const position = offset === undefined ? undefined : offset + 1
    if (offset !== undefined) offset += Buffer.byteLength(line) + 1
    if (!line.trim()) continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const role = row?.role
    if (row?.type === 'turn_ended' && row.status !== 'success' && messages.length) {
      const last = messages.at(-1)!
      last.cliEnd = row.status === 'cancelled' || row.status === 'canceled' ? 'cancelled' : 'failed'
      if (last.role === 'assistant') last.final = false
      continue
    }
    if (role !== 'user' && role !== 'assistant') continue
    if (row.private || row.hidden || row.redacted) continue
    const msgObj = (row.message && typeof row.message === 'object' ? row.message : row) as Record<string, unknown>
    if (msgObj.private || msgObj.hidden || msgObj.redacted) continue
    const content = Array.isArray(msgObj.content)
      ? msgObj.content.filter(p => p && !p.hidden && !p.redacted && !p.private)
      : msgObj.content
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || part.private || part.hidden || part.redacted) continue
        if (role === 'assistant' && part.type === 'tool_use' && typeof part.id === 'string' &&
            /^(?:read|read_file|grep|glob|list_dir|search|file_read|rg|cat)$/i.test(part.name)) readCalls.add(part.id)
        if (role === 'user' && part.type === 'tool_result' && readCalls.delete(part.tool_use_id) &&
            !part.is_error && !part.error && part.content) inspected = true
      }
    }
    if (Array.isArray(content) && content.some(p => p && typeof p === 'object' && (p as { type?: string }).type === 'tool_result')) {
      continue
    }
    if (role === 'assistant') progress = appendProgress(progress, visibleActivity(content))
    const textRaw = extractTextBlocks(content).trim()
    if (!textRaw) continue

    const tsMatch = /<timestamp>([^<]+)<\/timestamp>/i.exec(textRaw)
    const parsedTs = tsMatch?.[1] ? Date.parse(tsMatch[1].trim()) : NaN
    const at = Number.isFinite(parsedTs) ? parsedTs : lastAt
    lastAt = at

    if (role === 'user') {
      const queries = [...textRaw.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)].map(m => m[1]!.trim()).filter(Boolean)
      const cleaned = queries.length
        ? queries.join('\n')
        : textRaw.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '').trim()
      if (!cleaned) continue
      readCalls.clear()
      inspected = false
      progress = ''
      turn++
      const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(cleaned)?.[1]
      messages.push({ seq: position ?? seq++, role: 'user', text: cleaned, at, turn, requestId: rhId })
    } else {
      messages.push({ seq: position ?? seq++, role: 'assistant', text: textRaw, at, turn: Math.max(1, turn), final: true, ...(inspected ? {inspected:true} : {}), ...(progress ? {progress} : {}) })
      progress = ''
    }
  }
  return offset === undefined ? messages.slice(-180) : messages
}

async function readFirstUserQueryPreview(filePath: string): Promise<string | undefined> {
  let fh
  try {
    fh = await open(filePath, 'r')
    const buf = Buffer.alloc(32 * 1024)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    if (bytesRead <= 0) return undefined
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const parsed = parseCursorTranscript(text)
    const firstUser = parsed.find(m => m.role === 'user')?.text.replace(/\s+/g, ' ').trim()
    if (!firstUser) return undefined
    return firstUser.length > 64 ? `${firstUser.slice(0, 63)}…` : firstUser
  } catch {
    return undefined
  } finally {
    await fh?.close().catch(() => {})
  }
}

async function readTailUtf8(filePath: string, maxBytes = 4 * 1024 * 1024): Promise<string> {
  let fh
  try {
    const info = await stat(filePath)
    if (info.size <= maxBytes) return await readFile(filePath, 'utf8')
    fh = await open(filePath, 'r')
    const offset = info.size - maxBytes
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, offset)
    const raw = buf.subarray(0, bytesRead).toString('utf8')
    const firstNl = raw.indexOf('\n')
    return firstNl >= 0 ? raw.slice(firstNl + 1) : raw
  } catch {
    return ''
  } finally {
    await fh?.close().catch(() => {})
  }
}

/** Native Cursor runtime adapter supporting Desktop transcripts + Grok Build Agent CLI (`--resume --output-format stream-json`). */
export class CursorConnector implements NativeRuntimeAdapter {
  readonly runtime = 'cursor' as const
  readonly label = 'Grok Build (Cursor)'

  private drafts = new Map<string, CursorDraft>()
  private active = new Map<string, { abort: AbortController; live: string; progress: string }>()
  private watched = new Set<string>()
  private sent = new Set<string>()
  private fileMap = new Map<string, GrokSession>()
  private desktopBusy = new Set<string>()
  private desktopRequests = new Map<string,Promise<void>>()
  private modelOverrides = new Map<string, { model: string; effort?: string }>()
  private auth?: { entry: string; until: number; loggedIn: boolean }
  private checking?: Promise<void>
  private modelRequest?: Promise<NativeModel[]>
  private cachedModels?: { at: number; models: NativeModel[] }

  constructor(
    private readonly home = homedir(),
    _appDataDir?: string,
    private readonly findBundle: () => { nodeExe: string; indexJs: string; version: string } | undefined = findCursorAgentBundle,
    private readonly resolveToken: () => string | undefined = resolveCursorAuthToken,
    private readonly discoverCatalog: () => Promise<CatalogGroup | undefined> = discoverCursorCatalog,
    private readonly stateDir?: string,
    private readonly desktop: GrokDesktop = grokDesktop(home),
  ) {
    for (const d of loadPersistedDrafts<CursorDraft>(this.stateDir, 'cursor')) {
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
    savePersistedDrafts(this.stateDir, 'cursor', this.drafts.values())
  }

  get capabilities(): RuntimeCapabilities {
    const bundle = this.findBundle()
    return bundle && (this.resolveToken() || (this.auth?.entry === bundle.indexJs && this.auth.loggedIn && Date.now() < this.auth.until))
      ? CURSOR_CAPABILITIES : CURSOR_DESKTOP_CAPABILITIES
  }

  private async checkLogin() {
    const bundle = this.findBundle()
    if (!bundle || this.resolveToken() || (this.auth?.entry === bundle.indexJs && Date.now() < this.auth.until)) return
    // Use only the CLI's own sign-in verdict. Never read the IDE's credential store.
    this.checking ??= execFileAsync(bundle.nodeExe, [bundle.indexJs, 'status', '--format', 'json'], {
      windowsHide: true, encoding:'utf8', timeout: 12_000, maxBuffer: 256 * 1024,
    }).then(({stdout}) => JSON.parse(stdout).isAuthenticated === true).catch(() => false)
      .then(loggedIn => { this.auth = {entry:bundle.indexJs, until:Date.now() + (loggedIn ? 60_000 : 15_000), loggedIn} })
      .finally(() => { this.checking = undefined })
    await this.checking
  }

  async probe() {
    await this.checkLogin()
    if (this.capabilities.send) return {available:true, detail:'已连接 Grok Build Agent CLI'}
    const files = await grokSessions(this.home)
    if (files.size) {
      const linked = [...(await this.desktop.panels()).keys()].some(id => files.has(id) && !files.get(id)?.archived)
      return {available:true, detail:linked ? '已连接 Grok Build 桌面端' : 'Grok Build 桌面会话只读，CLI 未安装或未登录'}
    }
    return {available:false, detail:'未检测到 Grok Build 会话或已登录的 Agent CLI'}
  }

  async index() {
    // CLI cold starts can exceed the registry's index deadline. Publish
    // desktop history now and refresh CLI capabilities on the next poll.
    void this.checkLogin()
    const files = await grokSessions(this.home)
    const caps = this.capabilities
    if (!this.findBundle() && !files.size && !this.drafts.size) {
      throw Object.assign(new Error('本机未检测到 Grok Build CLI 或新版桌面端会话库'), { notSent: true })
    }
    this.fileMap = files
    const panels = files.size ? await this.desktop.panels() : new Map<string,GrokPanel>()
    const sessions: NativeSession[] = await mapSessionFiles([...files.values()], async t => ({
      id: t.id, nativeSessionId: t.id, runtime: 'cursor' as const,
      title: t.title || (t.filePath && await readFirstUserQueryPreview(t.filePath)) || 'Grok Build · ' + t.id.slice(0, 8),
      cwd: t.cwd, ...desktopStatus(t, panels.get(t.id)),
      createdAt: t.createdAt, updatedAt: t.updatedAt,
    } satisfies NativeSession))

    const merged = new Map<string, NativeSession>()
    for (const d of this.drafts.values()) {
      const isPendingDraft = d.messages.length === 0 && !this.fileMap.has(d.id)
      merged.set(d.id, {
        id: d.id,
        nativeSessionId: d.id,
        runtime: 'cursor',
        title: d.title,
        ...(d.cwd ? { cwd: d.cwd } : {}),
        ...(d.reportedModel || d.model ? { model: d.reportedModel ?? d.model } : {}),
        running: this.active.has(d.id),
        nativeHint: isPendingDraft ? '草稿 · 发送首条消息后正式落盘' : 'Grok Build Agent CLI',
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        ...(isPendingDraft ? { empty: true } : {}),
        capabilities: caps,
      })
    }
    for (const s of sessions) {
      if (merged.has(s.id)) {
        const existing = merged.get(s.id)!
        // CLI drafts retain a single owner even if also visible in the IDE.
        existing.updatedAt = Math.max(existing.updatedAt ?? 0, s.updatedAt ?? 0)
        if (!existing.model && s.model) existing.model = s.model
      } else {
        merged.set(s.id, { ...s, running: s.running || this.active.has(s.id) })
      }
    }
    return { url: '', sessions: [...merged.values()] }
  }

  async models(): Promise<{ models: NativeModel[] }> {
    const cached = this.cachedModels
    if (cached && Date.now() - cached.at < 60_000) return { models: cached.models }
    // One CLI per device, including when creation and an existing session open together.
    this.modelRequest ??= this.refreshModels().finally(() => { this.modelRequest = undefined })
    return { models: await this.modelRequest }
  }

  private async refreshModels(): Promise<NativeModel[]> {
    const group = await this.discoverCatalog().catch(() => undefined)
    const models: NativeModel[] = (group?.models ?? []).map(m => ({
      provider: 'cursor', runtime: 'cursor', id: m.id, name: m.name, efforts: [],
    }))
    if (!models.length) {
      const cached = this.cachedModels
      return cached && Date.now() - cached.at < 10 * 60_000 ? cached.models : []
    }
    this.cachedModels = { at: Date.now(), models }
    return models
  }

  private archive = new ArchiveCache()
  async view(id: string, page?: HistoryRequest): Promise<NativeView> {
    let hasMore = false
    const draft = this.drafts.get(id)
    if (draft) void this.checkLogin()
    if (!this.fileMap.has(id) && !draft) this.fileMap = await grokSessions(this.home)
    const scanned = this.fileMap.get(id)
    if (!draft && !scanned) throw new Error('新版 Grok Build 中找不到该对话')
    let messages: NativeMessage[] = draft ? [...draft.messages] : []
    if (scanned?.database) {
      const raw = await grokStoredTranscript(scanned)
      const parsed = parseCursorTranscript(raw, scanned.updatedAt, page ? 0 : undefined)
      if (parsed.length > messages.length) messages = parsed
    } else if (scanned?.filePath) {
      const path = scanned.filePath
      if (page) {
        const {raw, offset} = await readTranscript(scanned.filePath)
        hasMore = offset > 0
        let parsed = parseCursorTranscript(raw, scanned.updatedAt, offset)
        if (hasMore && (needsArchive(page) || !parsed.length)) {
          parsed = await this.archive.get(path, () => transcriptMessages(path, (line, start) => parseCursorTranscript(line, scanned!.updatedAt, start)))
          hasMore = false
        }
        if (parsed.length >= messages.length || hasMore && parsed.length) messages = parsed
      } else {
        const raw = await readTailUtf8(scanned.filePath)
        const parsed = parseCursorTranscript(raw, scanned.updatedAt)
        if (parsed.length >= messages.length) messages = parsed
      }
    }
    const turn = this.active.get(id)
    const cwd = draft?.cwd ?? scanned?.cwd
    const title = draft?.title || scanned?.title || (scanned?.filePath && await readFirstUserQueryPreview(scanned.filePath)) || 'Grok Build · ' + id.slice(0,8)
    const last = messages.at(-1)
    // A database-only projection does not carry a terminal event.
    const lastEnd = turn || (!draft && (scanned?.database || last?.role === 'user') && !last?.cliEnd)
      ? undefined : cliEndReason(messages, draft)
    const delivered = lastEnd === 'completed' && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    const status = draft ? {running:!!turn, nativeHint:'Grok Build Agent CLI', capabilities:this.capabilities}
      : desktopStatus(scanned!, (await this.desktop.panels()).get(id))
    const ov = this.modelOverrides.get(id)
    const effectiveModel = draft?.reportedModel ?? ov?.model ?? draft?.model
    return {
      id,
      nativeSessionId: id,
      runtime: 'cursor',
      permissions: draft?.cursorMode ? {runtime:'cursor', cursorMode:draft.cursorMode} : undefined,
      ...(ov && effectiveModel !== ov.model ? {nextModel:ov} : {}),
      title,
      ...(cwd ? { cwd } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(ov?.effort ? { effort: ov.effort } : {}),
      ...status,
      createdAt: draft?.createdAt ?? scanned?.createdAt,
      updatedAt: Math.max(draft?.updatedAt ?? 0, scanned?.updatedAt ?? 0) || undefined,
      messages,
      ...(hasMore ? {hasMore:true} : {}),
      cursor: last?.seq ?? 0,
      liveProgress: turn?.progress,
      live: turn?.live ?? '',
      pending: [],
      delivered,
      lastEnd,
    }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    const bundle = this.findBundle()
    await this.checkLogin()
    const token = this.resolveToken()
    if (!bundle || !this.capabilities.send) {
      throw Object.assign(new Error('本机未检测到 Grok Build Agent CLI 或登录状态（请登录 Agent CLI）'), { notSent: true })
    }
    let id: string = randomUUID()
    try {
      const { stdout } = await execFileAsync(bundle.nodeExe, [bundle.indexJs, 'create-chat'], {
        windowsHide: true,
        timeout: 12_000,
        encoding: 'utf8',
        env: token ? { ...process.env, CURSOR_AUTH_TOKEN: token } : process.env,
      })
      const candidate = stdout.trim().split(/\r?\n/).at(-1)?.trim()
      if (candidate && UUID_RE.test(candidate)) id = candidate
    } catch {}
    const now = Date.now()
    this.drafts.set(id, {
      id,
      title: options.title?.trim() || `Grok Build · ${id.slice(0, 8)}`,
      cwd: options.cwd,
      model: options.model,
      cursorMode: options.cursorMode ?? 'normal',
      systemPrompt: options.systemPrompt?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      messages: [],
    })
    this.persistDrafts()
    return { id }
  }

  async setModel(id: string, opts: { provider?: string; model: string; effort?: string }) {
    if (!this.drafts.has(id)) throw new Error('Grok Build 桌面会话只读')
    this.modelOverrides.set(id, { model: opts.model, effort: opts.effort })
    const draft = this.drafts.get(id)
    if (draft) {
      draft.model = opts.model
      draft.updatedAt = Date.now()
      this.persistDrafts()
    }
    return { provider: opts.provider ?? 'cursor', model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) }
  }

  private async desktopControl(id: string, mode: 'steer' | 'queue' | 'stop', text?: string) {
    if (this.desktopBusy.has(id)) throw desktopError('changed')
    this.desktopBusy.add(id)
    try {
      const session = (await grokSessions(this.home)).get(id)
      const panel = session && !session.archived && (await this.desktop.panels()).get(id)
      if (!panel || panel.id !== id) {
        throw Object.assign(new Error('Grok Build 桌面会话只读，请启用桥接并在原窗口显示此对话。'), {notSent:true})
      }
      if (mode === 'stop') {
        if (!panel.running || !panel.cancel) throw desktopError('changed')
        return await this.desktop.perform(panel,'stop')
      }
      if (panel.blocked) throw desktopError('draft')
      if (mode === 'steer' && (!panel.running || !panel.steer)) throw desktopError('unsupported')
      await this.desktop.perform(panel, panel.running ? mode : 'send', text)
    } finally {
      this.desktopBusy.delete(id)
    }
  }

  async send(id: string, text: string, requestId: string, mode: 'steer' | 'queue' = 'queue', permissions?: NativePermissions): Promise<void> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return
    const draft = this.drafts.get(id)
    if (!draft) {
      const prior = this.desktopRequests.get(dedup)
      if (prior) return prior
      if (permissions) throw desktopError('unsupported')
      const task = this.desktopControl(id, mode, text)
      this.desktopRequests.set(dedup, task)
      // A timeout after Invoke is ambiguous. Never retry it on a second endpoint.
      try { await task } catch (error) {
        if ((error as {notSent?:boolean}).notSent) this.desktopRequests.delete(dedup)
        throw error
      } finally {
        if (this.desktopRequests.size > 1024) this.desktopRequests.delete(this.desktopRequests.keys().next().value!)
      }
      return
    }
    const bundle = this.findBundle()
    await this.checkLogin()
    const token = this.resolveToken()
    if (!bundle || !this.capabilities.send) {
      throw Object.assign(new Error('本机 Grok Build 当前只读，请安装并登录 Agent CLI'), { notSent: true })
    }
    if (this.sent.has(dedup)) return
    if (this.active.has(id)) throw Object.assign(new Error('Grok Build 会话正在执行中'), { notSent: true })
    if (permissions?.runtime === 'cursor' && permissions.cursorSandbox === 'enabled' && this.capabilities.supportsCursorSandbox === false) {
      throw Object.assign(new Error('此节点不支持 Cursor 沙箱。请在对话权限中改选原生默认设置。'), { notSent: true })
    }

    const turnNo = (draft.messages.at(-1)?.turn ?? 0) + 1
    const now = Date.now()
    draft.messages.push({ seq: (draft.messages.at(-1)?.seq ?? 0) + 1, role: 'user', text, at: now, turn: turnNo, requestId })
    draft.updatedAt = now
    this.persistDrafts()

    let payload = text
    if (draft.systemPrompt && !draft.systemPromptSent) {
      payload = `[System Instructions]\n${draft.systemPrompt}\n\n[User Message]\n${payload}`
      draft.systemPromptSent = true
    }
    if (this.watched.has(id) && !text.startsWith('[RH:')) {
      payload += DELIVERY_HINT
    }

    const modeFlags = cursorPermissionArgs(permissions?.runtime === 'cursor' ? permissions
      : { runtime: 'cursor', cursorMode: draft.cursorMode ?? 'agent' })

    const args = [
      bundle.indexJs,
      '--print',
      '--output-format', 'stream-json',
      '--stream-partial-output',
      '--resume', id,
      ...modeFlags,
      ...(draft.cwd ? ['--workspace', draft.cwd] : []),
      ...((this.modelOverrides.get(id)?.model ?? draft.model) ? ['--model', (this.modelOverrides.get(id)?.model ?? draft.model)!] : []),
      payload,
    ]

    const abort = new AbortController()
    const activeTurn = { abort, live: '', progress: '' }
    this.active.set(id, activeTurn)
    this.sent.add(dedup)

    const child = spawn(bundle.nodeExe, args, {
      cwd: draft.cwd || process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: abort.signal,
      env: token ? { ...process.env, CURSOR_AUTH_TOKEN: token } : process.env,
    })
    let stderrBuf = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      stderrBuf = (stderrBuf + String(chunk)).slice(-2000)
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const collector = createCursorEventCollector((type, data) => {
      if (type === 'assistant_text' && data && typeof data === 'object' && 'text' in data) {
        activeTurn.live = String((data as { text?: unknown }).text ?? '')
      }
    })
    rl.on('line', line => {
      if (!line.trim()) return
      try {
        const ev = JSON.parse(line)
        if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string' && ev.model.trim()) {
          draft!.reportedModel = ev.model.trim()
        }
        activeTurn.progress = appendProgress(activeTurn.progress, visibleActivity(ev), ev.subtype === 'delta')
        if (ev.type === 'assistant') activeTurn.progress = appendProgress(activeTurn.progress, visibleActivity(ev.message?.content))
        collector.event(ev)
      } catch {}
    })
    let settled = false
    const finish = (code: number | null, launchError?: string) => {
      if (settled) return
      settled = true
      collector.flush()
      collector.close()
      if (this.active.get(id) === activeTurn) this.active.delete(id)
      if (draft!.messages.at(-1)?.requestId !== requestId) return
      finishCliTurn(draft!, {
        label: 'Grok Build Agent CLI', turn: turnNo, code, aborted: abort.signal.aborted,
        body: collector.text || activeTurn.live, progress: activeTurn.progress,
        failure: launchError ?? collector.failure, stderr: stderrBuf,
      })
      this.persistDrafts()
    }
    child.on('close', code => finish(code))
    child.on('error', err => finish(null, err.message))
  }

  async cancel(id: string): Promise<void> {
    if (!this.drafts.has(id)) return this.desktopControl(id,'stop')
    this.active.get(id)?.abort.abort()
    this.active.delete(id)
  }

  async deleteEmpty(id: string): Promise<void> {
    if (this.active.has(id)) throw new Error('该会话正在运行中，无法删除')
    const draft = this.drafts.get(id)
    if (!draft) return
    if (draft.messages.length > 0 || this.fileMap.has(id)) {
      throw new Error('仅允许删除尚未发过任何消息的空草稿')
    }
    this.drafts.delete(id)
    this.persistDrafts()
  }

  async watch(ids: string[]): Promise<void> {
    this.watched = new Set(ids)
  }

  close(): void {
    this.desktop.close()
    for (const turn of this.active.values()) turn.abort.abort()
    this.active.clear()
  }
}
