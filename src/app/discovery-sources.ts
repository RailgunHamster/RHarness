import { lstat, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { decodeZstdLog } from './dsh-log.ts'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { AssistantStoredMessage } from './claw-assistant.ts'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const handle = z.string().min(1).max(512)
const source = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('rharness'), id: handle.regex(/^(?:session|panel|teamwork):[A-Za-z0-9:._@ -]+$/) }),
  z.object({ kind: z.literal('codex'), id: handle.regex(new RegExp('^(?:codex://threads/)?' + uuid + '$', 'i')) }),
  z.object({ kind: z.literal('file'), provider: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), path: z.string().min(1).max(1024),
    format: z.enum(['messages', 'codex', 'claude', 'dsh', 'antigravity', 'cursor']).default('messages') }),
])
const platformSchema = z.object({ provider: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), root: z.string().min(1).max(1024).optional(),
  format: z.enum(['messages', 'codex', 'claude', 'dsh', 'antigravity', 'cursor', 'notes']).optional() })
const configSchema = z.object({ enabled: z.boolean().optional(), notify: z.boolean().optional(),
  includePersonalAssistant: z.boolean().default(true), includeRharnessConversations: z.boolean().default(false),
  noteFolders: z.array(z.string().min(1).max(1024)).max(12).default([]),
  platforms: z.array(platformSchema).max(12).default([]), sources: z.array(source).max(20).default([]) })
type Selection = z.infer<typeof source>
export type DiscoverySources = z.infer<typeof configSchema>
const configName = 'discovery-sources.json'
const limitBytes = 2 * 1024 * 1024
type Row = Record<string, unknown>
const obj = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : []
function humanText(content: unknown) {
  if (typeof content === 'string') return content.slice(0, 2000)
  return arr(content).filter(part => ['text', 'input_text'].includes(String(obj(part).type))).slice(0, 10)
    .map(part => typeof obj(part).text === 'string' ? String(obj(part).text).slice(0, 2000) : '').join('\n').slice(0, 2000)
}

export async function readDiscoverySources(stateDir: string): Promise<DiscoverySources> {
  const path = join(stateDir, configName)
  try { return configSchema.parse(JSON.parse(await readBounded(path, false, 64 * 1024))) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return configSchema.parse({})
    throw err
  }
}

export async function saveDiscoverySources(stateDir: string, value: unknown) {
  const config = configSchema.parse(value)
  for (const path of [...config.noteFolders, ...config.platforms.flatMap(p => p.root ? [p.root] : []),
    ...config.sources.flatMap(s => s.kind === 'file' ? [s.path] : [])]) {
    if (!localRoot(path)) throw new Error('Choose an absolute local path')
  }
  const dest = join(stateDir, configName)
  const temp = dest + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temp, dest)
  } finally { await unlink(temp).catch(() => {}) }
  return config
}

async function readBounded(path: string, tail: boolean, maxBytes = limitBytes, compressed = false): Promise<string> {
  if (!(await lstat(path)).isFile()) throw new Error('Source is not a regular file')
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || (!tail && info.size > maxBytes)) throw new Error('Invalid source size')
    const from = tail ? Math.max(0, info.size - maxBytes) : 0
    const buffer = Buffer.alloc(info.size - from)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, from)
    if (compressed) return decodeZstdLog(buffer.subarray(0, bytesRead), 16 * 1024 * 1024)
    const raw = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '')
    if (!from) return raw
    const newline = raw.indexOf('\n')
    return newline < 0 ? '' : raw.slice(newline + 1)
  } finally { await file.close() }
}

function message(row: Row, format: Extract<Selection, { kind: 'file' }>['format'], index: number, fallbackTime?: number): AssistantStoredMessage | undefined {
  let body: unknown
  const payload = obj(row.payload)
  const nested = obj(row.message)
  const data = obj(row.data)
  let when = row.at ?? row.timestamp
  if (format === 'codex') {
    if (row.type === 'event_msg' && payload.type === 'user_message') body = payload.message
    else if (row.type === 'event_msg' && payload.type === 'item_completed' && obj(payload.item).type === 'UserMessage') body = obj(payload.item).content
    else return
  } else if (format === 'claude') {
    if (row.type !== 'user' || nested.role !== 'user' || row.isSidechain || row.isMeta || row.toolUseResult !== undefined) return
    body = nested.content
  } else if (format === 'dsh') {
    if (row.type !== 'user/message' || (data.source !== undefined && obj(data.source).kind !== 'user') ||
      (data.role !== undefined && data.role !== 'user')) return
    body = data.content
    when ??= row.time
  } else if (format === 'antigravity') {
    // Supported transcript shapes must explicitly label a human message. Never infer it from an arbitrary step/result.
    if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string') {
      body = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content)?.[1]
      when ??= row.created_at
    } else if (row.role === 'user') body = row.text ?? row.content ?? nested.content
    else if (nested.role === 'user' && ['message', 'user_message'].includes(String(row.type))) body = nested.content
    else if (row.type === 'user_message') body = row.text ?? row.content
    when ??= nested.timestamp
  } else if (format === 'cursor' && nested.content !== undefined) {
    if (row.role !== 'user' || (nested.role !== undefined && nested.role !== 'user')) return
    // Cursor stores editor-provided file context next to the operator's query.
    const parts = arr(nested.content)
    if (parts.some(p => obj(p).type === 'tool_result')) return
    const queries = parts.filter(p => obj(p).type === 'text').map(p => obj(p).text)
      .flatMap(value => typeof value === 'string' ? [...value.matchAll(/<user_query>([\s\S]*?)<\/user_query>/g)].map(m => m[1]) : [])
    if (!queries.length) return
    body = queries.join('\n')
  } else {
    if (row.role !== 'user') return
    body = row.text ?? row.content
  }
  if (Array.isArray(body) && body.some(part => obj(part).type === 'tool_result')) return
  const text = humanText(body)
  const at = typeof when === 'string' ? Date.parse(when) : typeof when === 'number' ? when : fallbackTime ?? NaN
  return text.trim() && Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? { id: String(index), at: new Date(at).toISOString(), sender: 'operator', text } : undefined
}

async function fileMessages(path: string, format: Extract<Selection, { kind: 'file' }>['format'], fallbackTime?: number) {
  const ext = extname(path).toLowerCase()
  const compressed = format === 'dsh' && /\.jsonl\.zst(?:d)?$/i.test(path)
  if (!isAbsolute(path) || (!compressed && !['.json', '.jsonl'].includes(ext)) || /^(?:[/\\]{2}|[a-z]:[/\\]{2})/i.test(path) ||
      (process.platform === 'win32' && !/^[a-z]:[/\\][^:]+$/i.test(path))) throw new Error('Use an exact local transcript file')
  const raw = await readBounded(resolve(path), ext === '.jsonl', compressed ? 8 * 1024 * 1024 : limitBytes, compressed)
  const rows = ext === '.jsonl' || compressed ? raw.split(/\r?\n/).slice(-6000).map(line => {
    try { return JSON.parse(line) as unknown } catch { return undefined }
  }) : (() => {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : arr(obj(parsed)[format === 'dsh' ? 'events' : 'messages'])
  })()
  const list = rows.slice(-6000).filter(row => row !== undefined)
  let modified = fallbackTime ?? (format === 'cursor' ? (await lstat(path)).mtimeMs : undefined)
  const messages: AssistantStoredMessage[] = []
  for (let index = list.length - 1; index >= 0 && messages.length < 40; index--) {
    const value = message(obj(list[index]), format, index, modified)
    if (!value) continue
    messages.push(value)
    modified = undefined
  }
  return messages.reverse()
}

async function codexFiles(id: string, home: string): Promise<string[]> {
  const root = process.env.CODEX_HOME || join(home, '.codex')
  const wanted = id.replace(/^codex:\/\/threads\//i, '').toLowerCase()
  const matches: string[] = []
  const dirs = [join(root, 'sessions'), join(root, 'archived_sessions')]
  for (let scanned = 0; dirs.length && scanned < 4000; scanned++) {
    const dir = dirs.shift()!
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    for (const entry of entries) {
      if (entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) dirs.push(join(dir, entry.name))
      if (entry.isFile() && new RegExp('^rollout-[^_]+-' + wanted + '(?:_' + uuid + ')?\\.jsonl$', 'i').test(entry.name))
        matches.push(join(dir, entry.name))
    }
  }
  if (dirs.length || !matches.length) throw new Error('Codex thread not available locally')
  return matches.sort().slice(-32)
}

export async function readSelectedDiscoveryMessages(
  config: DiscoverySources,
  readRharness: (id: string) => Promise<AssistantStoredMessage[]>,
  home = homedir(),
): Promise<{ messages: AssistantStoredMessage[]; unavailable: number }> {
  const results = await Promise.allSettled(config.sources.map(async item => {
    if (item.kind === 'rharness') return readRharness(item.id)
    if (item.kind === 'codex') {
      const messages: AssistantStoredMessage[] = []
      for (const path of await codexFiles(item.id, home)) messages.push(...await fileMessages(path, 'codex'))
      return messages
    }
    return fileMessages(item.path, item.provider.toLowerCase() === 'cursor' && item.format === 'messages' ? 'cursor' : item.format)
  }))
  return {
    messages: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
    unavailable: results.filter(result => result.status === 'rejected').length,
  }
}

type Platform = DiscoverySources['platforms'][number]
type Format = Extract<Selection, { kind: 'file' }>['format'] | 'notes'
const horizon = 30 * 24 * 60 * 60_000

function localRoot(path: string): boolean {
  return isAbsolute(path) && !/^(?:[/\\]{2}|[a-z]:[/\\]{2})/i.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:[/\\][^:]+$/i.test(path))
}

function platformPaths(platform: Platform, home: string): { roots: string[]; format: Format; matches: (file: string) => boolean } {
  const by = platform.provider.toLowerCase()
  const format = platform.format ?? (by === 'codex' || by === 'claude' || by === 'antigravity' || by === 'dsh' || by === 'cursor' ? by : 'messages')
  const transcript = (p: string) => /\.(?:json|jsonl)$/i.test(p) || format === 'dsh' && /\.jsonl\.zst(?:d)?$/i.test(p)
  if (platform.root) {
    // A custom root is a dedicated directory of transcripts for that provider.
    if (!localRoot(platform.root)) throw new Error('A transcript root must be an absolute local path')
    const matches = format === 'notes' ? (p: string) => /\.(?:md|markdown|txt)$/i.test(p) &&
      !/^(?:agents|index)\./i.test(basename(p)) && !(!p.slice(platform.root!.length).replace(/^[/\\]+/, '').match(/[/\\]/) && /^readme\./i.test(basename(p))) : transcript
    return { roots: [platform.root], format, matches }
  }
  if (by === 'codex') {
    const base = process.env.CODEX_HOME || join(home, '.codex')
    return { roots: [join(base, 'sessions'), join(base, 'archived_sessions')], format,
      matches: p => /^rollout-.*\.jsonl$/i.test(basename(p)) }
  }
  if (by === 'claude') return { roots: [join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects')],
    format, matches: p => new RegExp('^' + uuid + '\\.jsonl$', 'i').test(basename(p)) }
  if (by === 'antigravity') return { roots: ['antigravity', 'antigravity-cli', 'antigravity-ide'].map(name => join(home, '.gemini', name, 'brain')),
    format, matches: p => /[/\\]\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$/i.test(p) }
  if (by === 'dsh') return { roots: [join(home, '.dsh', 'sessions')], format,
    matches: p => /^session(?:\.v\d+)?\.jsonl(?:\.zst(?:d)?)?$/i.test(basename(p)) }
  if (by === 'cursor') return { roots: [join(home, '.cursor', 'projects')], format,
    matches: p => /[/\\]agent-transcripts[/\\]/i.test(p) && /\.jsonl$/i.test(p) }
  throw new Error('This history provider needs a dedicated transcript root')
}


async function noteMessages(path: string, modified: number): Promise<AssistantStoredMessage[]> {
  const raw = await readBounded(path, false, 256 * 1024)
  const front = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(raw)
  const topic = front?.[1]?.match(/^topic:\s*["']?(.+?)["']?\s*$/m)?.[1]
  const date = front?.[1]?.match(/^updated_at:\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*$/m)?.[1]
  const when = date ? Date.parse(date) : modified
  const body = raw.slice(front?.[0].length ?? 0)
  // Treat repository text as evidence only. Keep prose, not embedded code, front matter, or links.
  const chunks: string[] = []
  let fence: string | undefined
  for (const line of body.split(/\r?\n/)) {
    const mark = /^\s{0,3}([~`]{3,})/.exec(line)?.[1]?.[0]
    if (mark) { if (!fence) fence = mark; else if (fence === mark) fence = undefined; continue }
    if (fence || /^(?: {4}|\t)|^\s*(?:>|<!--|!\[)/.test(line)) continue
    const prose = line.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(?:#{1,6}\s+|[-*]\s+)/, '').trim()
    if (prose.length >= 4) chunks.push(prose.slice(0, 300))
    if (chunks.length >= 16) break
  }
  const text = [topic, ...chunks].filter(Boolean).join('\n').slice(0, 2200)
  return text ? [{ id: path, sender: 'operator', at: new Date(when).toISOString(), text }] : []
}
type CachedConversation = { signature: string; messages: AssistantStoredMessage[] }

/** Keeps a bounded, node-local cache of selected transcript and note excerpts. */
export class DiscoveryPlatformReader {
  private cache = new Map<string, CachedConversation>()

  async read(platforms: Platform[], now: number, signal: AbortSignal, home = homedir()) {
    const seen = new Set<string>()
    const messages: AssistantStoredMessage[] = []
    let unavailable = 0
    let limited = false
    const coverage: Array<{ provider: string; files: number; messages: number; unavailable: number; limited: boolean }> = []
    const minTime = now - horizon
    for (const platform of platforms) {
      if (signal.aborted) break
      const before = { messages: messages.length, unavailable }
      let files = 0
      let capped = false
      try {
        const profile = platformPaths(platform, home)
        const due: Array<{path: string; signature: string; modified: number}> = []
        let foundRoot = false
        let visited = 0
        for (const root of new Set(profile.roots)) {
          if (!localRoot(root)) throw new Error('Cannot inventory a non-local transcript root')
          try { if (!(await lstat(root)).isDirectory()) continue }
          catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; throw err }
          foundRoot = true
          const dirs = [{ path: root, depth: 0 }]
          while (dirs.length && !signal.aborted) {
            if (++visited > 6000) { capped = true; break }
            const dir = dirs.pop()!
            for (const entry of await readdir(dir.path, { withFileTypes: true })) {
              const path = join(dir.path, entry.name)
              if (!platform.root && profile.format === 'antigravity' && entry.isDirectory() &&
                !(dir.depth === 0 || (dir.depth === 1 && entry.name === '.system_generated') || (dir.depth === 2 && entry.name === 'logs'))) continue
              if (entry.isDirectory() && dir.depth < 8 && !['subagents', '.git', 'node_modules'].includes(entry.name) &&
                (profile.format !== 'notes' || (!/^[._]/.test(entry.name) && entry.name.toLowerCase() !== 'assets')))
                dirs.push({ path, depth: dir.depth + 1 })
              if (!entry.isFile() || !profile.matches(path)) continue
              try {
                const info = await lstat(path)
                if (info.isFile() && (profile.format === 'notes' ? info.size <= 256 * 1024 : info.mtimeMs >= minTime)) due.push({
                  path, signature: [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size].join(':'), modified: info.mtimeMs,
                })
              } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
            }
          }
        }
        if (!foundRoot) throw new Error('No local transcript directory found')
        due.sort((a, b) => b.modified - a.modified)
        const cap = profile.format === 'notes' ? 100 : 250
        if (due.length > cap) capped = true
        for (const item of due.slice(0, cap)) {
          if (signal.aborted) break
          const key = profile.format + '\0' + item.path
          if (seen.has(key)) continue
          seen.add(key)
          try {
            let entry = this.cache.get(key)
            if (!entry || entry.signature !== item.signature) {
              const rows = profile.format === 'notes' ? await noteMessages(item.path, item.modified)
                : await fileMessages(item.path, profile.format, platform.provider.toLowerCase() === 'cursor' ? item.modified : undefined)
              entry = { signature: item.signature, messages: rows.slice(-4) }
              this.cache.set(key, entry)
            }
            messages.push(...entry.messages)
            files++
          } catch { unavailable++ }
        }
      } catch { unavailable++ }
      coverage.push({ provider: platform.provider, files, messages: messages.length - before.messages,
        unavailable: unavailable - before.unavailable, limited: capped })
      limited ||= capped
    }
    for (const key of this.cache.keys()) if (!seen.has(key)) this.cache.delete(key)
    while (this.cache.size > 600) this.cache.delete(this.cache.keys().next().value!)
    return { messages, unavailable, limited, coverage }
  }
}

/** Check one unsaved folder locally and return counts only, without invoking the discovery model. */
export async function inspectDiscoverySource(input: unknown, signal: AbortSignal) {
  const platform = platformSchema.parse(input)
  if (platform.root && !localRoot(platform.root)) throw new Error('Choose an absolute local directory')
  const result = await new DiscoveryPlatformReader().read([platform], Date.now(), signal)
  const counts = result.coverage[0]
  return { provider: platform.provider, files: counts?.files ?? 0, messages: counts?.messages ?? 0,
    unavailable: counts?.unavailable ?? 0, limited: result.limited || signal.aborted }
}
