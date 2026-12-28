import { ArchiveCache, needsArchive, readTranscript, transcriptMessages, type HistoryRequest } from './federation-history.ts'
import { appendProgress, visibleActivity } from './federation-activity.ts'
import { mapSessionFiles } from './federation-index.ts'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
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

interface ScannedCursorTranscript {
  id: string
  projSlug: string
  filePath: string
  createdAt: number
  updatedAt: number
  size: number
}

interface ComposerMeta {
  name?: string
  createdAt?: number
  lastUpdatedAt?: number
  model?: string
  mode?: 'ask' | 'plan' | 'normal'
}

function normalizeCursorSlug(rawPath: string): string {
  return rawPath
    .replace(/\s+@\s+[^@]+$/, '')
    .replace(/[:\\/ ]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}

export function decodeCursorProjectCwd(
  slug: string,
  knownDisplayPaths: Iterable<string>,
): string | undefined {
  const target = slug.toLowerCase()
  for (const raw of knownDisplayPaths) {
    const cleaned = raw.replace(/\s+@\s+[^@]+$/, '').trim()
    if (!cleaned) continue
    if (normalizeCursorSlug(cleaned) === target) return cleaned
  }
  return undefined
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
    const role = row.role
    if (role !== 'user' && role !== 'assistant') continue
    const msgObj = (row.message && typeof row.message === 'object' ? row.message : row) as Record<string, unknown>
    const content = msgObj.content
    if (Array.isArray(content) && !row.private && !row.hidden && !row.redacted) {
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

function readKnownCursorPaths(home: string): string[] {
  const paths: string[] = []
  try {
    const cliState = join(home, '.cursor', 'agent-cli-state.json')
    if (existsSync(cliState)) {
      const parsed = JSON.parse(readFileSync(cliState, 'utf8')) as {
        workerIdsByDisplayName?: Record<string, string>
      }
      for (const k of Object.keys(parsed.workerIdsByDisplayName ?? {})) {
        paths.push(k)
      }
    }
  } catch {}
  try {
    const repoList = join(home, '.cursor', 'unified_repo_list.json')
    if (existsSync(repoList)) {
      const raw = JSON.parse(readFileSync(repoList, 'utf8')) as unknown
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === 'string') paths.push(item)
          else if (item && typeof item === 'object') {
            const p = (item as { path?: unknown; fsPath?: unknown; workspacePath?: unknown }).path
              ?? (item as { fsPath?: unknown }).fsPath
              ?? (item as { workspacePath?: unknown }).workspacePath
            if (typeof p === 'string') paths.push(p)
          }
        }
      }
    }
  } catch {}
  return paths
}

async function readKnownCursorPathsAsync(home: string): Promise<string[]> {
  const paths: string[] = []
  try {
    const cliState = join(home, '.cursor', 'agent-cli-state.json')
    if (existsSync(cliState)) {
      const parsed = JSON.parse(await readFile(cliState, 'utf8')) as {
        workerIdsByDisplayName?: Record<string, string>
      }
      for (const k of Object.keys(parsed.workerIdsByDisplayName ?? {})) {
        paths.push(k)
      }
    }
  } catch {}
  try {
    const repoList = join(home, '.cursor', 'unified_repo_list.json')
    if (existsSync(repoList)) {
      const raw = JSON.parse(await readFile(repoList, 'utf8')) as unknown
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === 'string') paths.push(item)
          else if (item && typeof item === 'object') {
            const rec = item as { path?: unknown; fsPath?: unknown; workspacePath?: unknown }
            const p = rec.path ?? rec.fsPath ?? rec.workspacePath
            if (typeof p === 'string') paths.push(p)
          }
        }
      }
    }
  } catch {}
  return paths
}

export function readCursorComposerMeta(ids: string[], appDataDir?: string): Map<string, ComposerMeta> {
  const out = new Map<string, ComposerMeta>()
  if (!appDataDir || !ids.length) return out
  const dbPath = join(appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
  if (!existsSync(dbPath)) return out
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    const keys = ids.map(id => `composerData:${id}`)
    const chunkSize = 80
    for (let i = 0; i < keys.length; i += chunkSize) {
      const slice = keys.slice(i, i + chunkSize)
      const placeholders = slice.map(() => '?').join(',')
      const rows = db.prepare(`SELECT key, value FROM cursorDiskKV WHERE key IN (${placeholders})`).all(...slice) as Array<{ key?: string; value?: string }>
      for (const row of rows) {
        if (!row.key || !row.value) continue
        const id = row.key.slice('composerData:'.length)
        try {
          const parsed = JSON.parse(String(row.value)) as {
            name?: unknown
            createdAt?: unknown
            lastUpdatedAt?: unknown
            unifiedMode?: unknown
            modelConfig?: { modelName?: unknown }
          }
          out.set(id, {
            ...(parsed.unifiedMode === 'agent' ? {mode:'normal' as const}
              : parsed.unifiedMode === 'plan' || parsed.unifiedMode === 'ask' ? {mode:parsed.unifiedMode} : {}),
            ...(typeof parsed.name === 'string' && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
            ...(typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? { createdAt: parsed.createdAt } : {}),
            ...(typeof parsed.lastUpdatedAt === 'number' && Number.isFinite(parsed.lastUpdatedAt) ? { lastUpdatedAt: parsed.lastUpdatedAt } : {}),
            ...(typeof parsed.modelConfig?.modelName === 'string' && parsed.modelConfig.modelName.trim()
              ? { model: parsed.modelConfig.modelName.trim() }
              : {}),
          })
        } catch {}
      }
    }
  } catch {
    // state.vscdb may be missing or locked while Cursor Desktop updates it; degrade cleanly.
  } finally {
    try { db?.close() } catch {}
  }
  return out
}

async function scanCursorTranscripts(home: string, limit?: number): Promise<ScannedCursorTranscript[]> {
  const root = join(home, '.cursor', 'projects')
  let projects
  try { projects = await readdir(root, { withFileTypes: true }) } catch { return [] }
  const found: ScannedCursorTranscript[] = []
  await Promise.all(projects.map(async proj => {
    if (!proj.isDirectory()) return
    const trDir = join(root, proj.name, 'agent-transcripts')
    let entries
    try { entries = await readdir(trDir, { withFileTypes: true }) } catch { return }
    await Promise.all(entries.map(async entry => {
      const full = join(trDir, entry.name)
      try {
        if (entry.isDirectory() && UUID_RE.test(entry.name)) {
          const inner = join(full, `${entry.name}.jsonl`)
          const st = await stat(inner)
          if (st.isFile() && st.size > 0) {
            found.push({
              id: entry.name,
              projSlug: proj.name,
              filePath: inner,
              createdAt: Math.round(st.birthtimeMs || st.ctimeMs),
              updatedAt: Math.round(st.mtimeMs),
              size: st.size,
            })
          }
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const id = entry.name.slice(0, -6)
          if (!UUID_RE.test(id)) return
          const st = await stat(full)
          if (st.size > 0) {
            found.push({
              id,
              projSlug: proj.name,
              filePath: full,
              createdAt: Math.round(st.birthtimeMs || st.ctimeMs),
              updatedAt: Math.round(st.mtimeMs),
              size: st.size,
            })
          }
        }
      } catch {}
    }))
  }))
  found.sort((a, b) => b.updatedAt - a.updatedAt)
  return found.slice(0, limit)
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

/** Native Cursor runtime adapter supporting Desktop transcripts + Cursor Agent CLI (`--resume --output-format stream-json`). */
export class CursorConnector implements NativeRuntimeAdapter {
  readonly runtime = 'cursor' as const
  readonly label = 'Cursor'

  private drafts = new Map<string, CursorDraft>()
  private active = new Map<string, { abort: AbortController; live: string; progress: string }>()
  private watched = new Set<string>()
  private sent = new Set<string>()
  private fileMap = new Map<string, ScannedCursorTranscript>()
  private modelOverrides = new Map<string, { model: string; effort?: string }>()
  private knownPathsCache?: { at: number; paths: string[] }
  private metaCache?: { at: number; map: Map<string, ComposerMeta> }
  private cachedIndex?: { at: number; sessions: NativeSession[] }
  private modelRequest?: Promise<NativeModel[]>
  private cachedModels?: { at: number; models: NativeModel[] }

  constructor(
    private readonly home = homedir(),
    private readonly appDataDir = process.env.APPDATA,
    private readonly findBundle: () => { nodeExe: string; indexJs: string; version: string } | undefined = findCursorAgentBundle,
    private readonly resolveToken: () => string | undefined = resolveCursorAuthToken,
    private readonly discoverCatalog: () => Promise<CatalogGroup | undefined> = discoverCursorCatalog,
    private readonly stateDir?: string,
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
    return this.findBundle() && this.resolveToken() ? CURSOR_CAPABILITIES : CURSOR_DESKTOP_CAPABILITIES
  }

  private async getKnownPaths(): Promise<string[]> {
    if (this.knownPathsCache && Date.now() - this.knownPathsCache.at < 30_000) return this.knownPathsCache.paths
    const paths = await readKnownCursorPathsAsync(this.home)
    this.knownPathsCache = { at: Date.now(), paths }
    return paths
  }

  private getMeta(ids: string[]): Map<string, ComposerMeta> {
    if (this.metaCache && Date.now() - this.metaCache.at < 8_000 && ids.every(id => this.metaCache!.map.has(id))) {
      return this.metaCache.map
    }
    const map = readCursorComposerMeta(ids, this.appDataDir)
    this.metaCache = { at: Date.now(), map }
    return map
  }

  async probe() {
    const bundle = this.findBundle()
    const token = this.resolveToken()
    if (bundle && token) {
      return { available: true, detail: `已连接 Cursor Agent CLI (${bundle.version})` }
    }
    const transcripts = await scanCursorTranscripts(this.home, 1)
    if (transcripts.length > 0) {
      return {
        available: true,
        detail: bundle
          ? '已连接 Cursor 桌面端会话库（只读；登录 Cursor Desktop 或设置 CURSOR_API_KEY 后可双向发消息）'
          : '已连接 Cursor 桌面端会话库（只读；未检测到 Cursor Agent CLI）',
      }
    }
    return { available: false, detail: '本机未检测到 Cursor Agent CLI 或桌面端会话库 (~/.cursor/projects)' }
  }

  async index() {
    const bundle = this.findBundle()
    const token = this.resolveToken()
    const caps = bundle && token ? CURSOR_CAPABILITIES : CURSOR_DESKTOP_CAPABILITIES
    const transcripts = await scanCursorTranscripts(this.home)
    if (!bundle && !transcripts.length && !this.drafts.size) {
      throw Object.assign(new Error('本机未检测到 Cursor Agent CLI 或桌面端会话库'), { notSent: true })
    }
    for (const t of transcripts) this.fileMap.set(t.id, t)

    let sessions: NativeSession[]
    if (this.cachedIndex && Date.now() - this.cachedIndex.at < 4_000) {
      sessions = this.cachedIndex.sessions
    } else {
      const knownPaths = await this.getKnownPaths()
      const metaMap = this.getMeta(transcripts.map(t => t.id))
      sessions = await mapSessionFiles(transcripts, async t => {
        const meta = metaMap.get(t.id)
        const title = meta?.name || await readFirstUserQueryPreview(t.filePath) || `Cursor · ${t.id.slice(0, 8)}`
        const cwd = decodeCursorProjectCwd(t.projSlug, knownPaths)
        return {
          id: t.id,
          nativeSessionId: t.id,
          runtime: 'cursor' as const,
          title,
          ...(cwd ? { cwd } : {}),
          ...(meta?.model ? { model: meta.model } : {}),
          running: this.active.has(t.id),
          nativeHint: caps.send ? 'Cursor Agent CLI' : 'Cursor Desktop（只读）',
          createdAt: meta?.createdAt ?? t.createdAt,
          updatedAt: Math.max(meta?.lastUpdatedAt ?? 0, t.updatedAt) || t.updatedAt,
          capabilities: caps,
        } satisfies NativeSession
      })
      this.cachedIndex = { at: Date.now(), sessions }
    }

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
        nativeHint: isPendingDraft ? '草稿 · 发送首条消息后正式落盘' : 'Cursor Agent CLI',
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        ...(isPendingDraft ? { empty: true } : {}),
        capabilities: caps,
      })
    }
    for (const s of sessions) {
      if (merged.has(s.id)) {
        const existing = merged.get(s.id)!
        existing.running = existing.running || s.running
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
    let scanned = this.fileMap.get(id)
    if (!scanned) {
      const list = await scanCursorTranscripts(this.home)
      for (const item of list) this.fileMap.set(item.id, item)
      scanned = this.fileMap.get(id)
    }
    const meta = this.getMeta([id]).get(id)
    let messages: NativeMessage[] = draft ? [...draft.messages] : []
    if (scanned) {
      if (page) {
        const {raw, offset} = await readTranscript(scanned.filePath)
        hasMore = offset > 0
        let parsed = parseCursorTranscript(raw, scanned.updatedAt, offset)
        if (hasMore && (needsArchive(page) || !parsed.length)) {
          parsed = await this.archive.get(scanned.filePath, () => transcriptMessages(scanned.filePath, (line, start) => parseCursorTranscript(line, scanned!.updatedAt, start)))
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
    const knownPaths = await this.getKnownPaths()
    const cwd = draft?.cwd ?? (scanned ? decodeCursorProjectCwd(scanned.projSlug, knownPaths) : undefined)
    const title = draft?.title
      ?? meta?.name
      ?? (scanned ? await readFirstUserQueryPreview(scanned.filePath) : undefined)
      ?? `Cursor · ${id.slice(0, 8)}`
    const last = messages.at(-1)
    const lastEnd = turn ? undefined : cliEndReason(messages, draft)
    const delivered = lastEnd === 'completed' && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    const caps = this.capabilities
    const ov = this.modelOverrides.get(id)
    const effectiveModel = meta?.model ?? draft?.reportedModel ?? ov?.model ?? draft?.model
    return {
      id,
      nativeSessionId: id,
      runtime: 'cursor',
      permissions: meta?.mode ? {runtime:'cursor', cursorMode:meta.mode}
        : draft?.cursorMode ? {runtime:'cursor', cursorMode:draft.cursorMode} : undefined,
      ...(ov && effectiveModel !== ov.model ? {nextModel:ov} : {}),
      title,
      ...(cwd ? { cwd } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(ov?.effort ? { effort: ov.effort } : {}),
      running: !!turn,
      nativeHint: caps.send ? 'Cursor Agent CLI' : 'Cursor Desktop（只读）',
      createdAt: draft?.createdAt ?? meta?.createdAt ?? scanned?.createdAt,
      updatedAt: Math.max(draft?.updatedAt ?? 0, meta?.lastUpdatedAt ?? 0, scanned?.updatedAt ?? 0) || undefined,
      capabilities: caps,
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
    const token = this.resolveToken()
    if (!bundle || !token) {
      throw Object.assign(new Error('本机未检测到 Cursor Agent CLI 或登录令牌（请登录 Cursor Desktop 或设置 CURSOR_API_KEY）'), { notSent: true })
    }
    let id: string = randomUUID()
    try {
      const { stdout } = await execFileAsync(bundle.nodeExe, [bundle.indexJs, 'create-chat'], {
        windowsHide: true,
        timeout: 12_000,
        encoding: 'utf8',
        env: { ...process.env, CURSOR_AUTH_TOKEN: token },
      })
      const candidate = stdout.trim().split(/\r?\n/).at(-1)?.trim()
      if (candidate && UUID_RE.test(candidate)) id = candidate
    } catch {}
    const now = Date.now()
    this.drafts.set(id, {
      id,
      title: options.title?.trim() || `Cursor · ${id.slice(0, 8)}`,
      cwd: options.cwd,
      model: options.model,
      cursorMode: options.cursorMode ?? 'normal',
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
    this.modelOverrides.set(id, { model: opts.model, effort: opts.effort })
    const draft = this.drafts.get(id)
    if (draft) {
      draft.model = opts.model
      draft.updatedAt = Date.now()
      this.persistDrafts()
    }
    return { provider: opts.provider ?? 'cursor', model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) }
  }

  async send(id: string, text: string, requestId: string, _mode?: 'steer' | 'queue', permissions?: NativePermissions): Promise<void> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return
    const bundle = this.findBundle()
    const token = this.resolveToken()
    if (!bundle || !token) {
      throw Object.assign(new Error('本机 Cursor 当前为桌面端只读模式（未检测到 Cursor Agent CLI 或登录令牌）'), { notSent: true })
    }
    if (this.active.has(id)) throw Object.assign(new Error('Cursor 会话正在执行中'), { notSent: true })
    if (permissions?.runtime === 'cursor' && permissions.cursorSandbox === 'enabled' && this.capabilities.supportsCursorSandbox === false) {
      throw Object.assign(new Error('此节点不支持 Cursor 沙箱。请在对话权限中改选原生默认设置。'), { notSent: true })
    }

    let draft = this.drafts.get(id)
    if (!draft) {
      const scanned = this.fileMap.get(id)
      const knownPaths = await this.getKnownPaths()
      const cwd = scanned ? decodeCursorProjectCwd(scanned.projSlug, knownPaths) : undefined
      draft = {
        id,
        title: `Cursor · ${id.slice(0, 8)}`,
        cwd,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      }
      this.drafts.set(id, draft)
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
    this.cachedIndex = undefined

    const child = spawn(bundle.nodeExe, args, {
      cwd: draft.cwd || process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: abort.signal,
      env: { ...process.env, CURSOR_AUTH_TOKEN: token },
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
        label: 'Cursor Agent CLI', turn: turnNo, code, aborted: abort.signal.aborted,
        body: collector.text || activeTurn.live, progress: activeTurn.progress,
        failure: launchError ?? collector.failure, stderr: stderrBuf,
      })
      this.persistDrafts()
      this.cachedIndex = undefined
    }
    child.on('close', code => finish(code))
    child.on('error', err => finish(null, err.message))
  }

  async cancel(id: string): Promise<void> {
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
    this.cachedIndex = undefined
  }

  async watch(ids: string[]): Promise<void> {
    this.watched = new Set(ids)
  }

  close(): void {
    for (const turn of this.active.values()) turn.abort.abort()
    this.active.clear()
  }
}

export { readKnownCursorPaths }
