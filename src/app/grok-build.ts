import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mapSessionFiles } from './federation-index.ts'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export interface GrokSession {
  id: string
  title?: string
  cwd?: string
  archived?: boolean
  createdAt: number
  updatedAt: number
  filePath?: string
  database?: string
}

const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => [])
const file = (path: string) => lstat(path).then(s => s.isFile() ? s : undefined, () => undefined)

// Grok Build 3.37 writes the session catalogue and the user-visible transcript
// separately. The catalogue may arrive first, and archived chats can lack JSONL.
export async function grokSessions(home: string): Promise<Map<string, GrokSession>> {
  const root = join(home, '.grok', 'agent-host-daemon')
  const projects = join(root, 'projects')
  const sessions = join(root, 'sessions')
  const children = new Set<string>()
  const result = new Map<string, GrokSession>()
  const [folders, records] = await Promise.all([entries(projects), entries(sessions)])
  const groups = await mapSessionFiles(folders.filter(d => d.isDirectory()), async folder => {
    const path = join(projects, folder.name, 'agent-transcripts')
    return (await entries(path)).filter(e => e.isDirectory() || e.isFile()).map(e => ({ path, entry: e }))
  })
  await mapSessionFiles(groups.flat(), async ({ path, entry }) => {
    const nested = entry.isDirectory()
    const id = nested ? entry.name : entry.name.endsWith('.jsonl') ? entry.name.slice(0, -6) : ''
    if (!uuid.test(id)) return
    const base = nested ? join(path, id) : path
    if (nested) {
      for (const child of await entries(join(base, 'subagents'))) {
        if (child.isFile() && child.name.endsWith('.jsonl')) children.add(child.name.slice(0, -6))
      }
    }
    const filePath = join(base, id + '.jsonl')
    const info = await file(filePath)
    if (!info?.size || (result.get(id)?.updatedAt ?? -1) >= info.mtimeMs) return
    result.set(id, { id, filePath, createdAt: Math.round(info.birthtimeMs || info.ctimeMs), updatedAt: Math.round(info.mtimeMs) })
  })
  // task-<uuid> entries are internal task copies. Keep native UUIDs unchanged
  // so that existing cursor session references and audit bindings still work.
  await mapSessionFiles(records.filter(r => r.isDirectory() && uuid.test(r.name) && !children.has(r.name)), async record => {
    const id = record.name
    const base = join(sessions, id)
    const path = join(base, 'meta.json')
    const meta = await file(path)
    if (!meta || meta.size > 256 * 1024) return
    try {
      const data = JSON.parse(await readFile(path, 'utf8'))
      if (data?.schemaVersion !== 1 || data.sessionId !== id) return
      const transcript = result.get(id)
      const database = join(base, 'session.sqlite')
      if (!transcript && !(await file(database))) return
      const cwd = Array.isArray(data.workspacePaths) ? data.workspacePaths.find((p: unknown) => typeof p === 'string' && p.trim()) : undefined
      result.set(id, {
        id, cwd, archived: data.isArchived === true,
        title: typeof data.title === 'string' ? data.title.trim() : undefined,
        createdAt: Number.isSafeInteger(data.createdAtMs) ? data.createdAtMs : transcript?.createdAt ?? Math.round(meta.birthtimeMs),
        updatedAt: Number.isSafeInteger(data.updatedAtMs) ? data.updatedAtMs : transcript?.updatedAt ?? Math.round(meta.mtimeMs),
        ...(transcript ? {filePath: transcript.filePath} : {database}),
      })
    } catch { /* The daemon can be in the middle of publishing an update. */ }
  })
  for (const id of children) result.delete(id)
  return result
}

// Only use the current manifest's ordered references. The blob store also
// contains unrelated snapshots, tool output, and instructions, never display it.
export async function grokStoredTranscript(session: GrokSession): Promise<string> {
  if (!session.database || !await file(session.database)) return ''
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(session.database, {readOnly:true, allowExtension:false})
    db.exec('BEGIN')
    const raw = db.prepare("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest' AND length(value)<65536").get()?.value
    if (typeof raw !== 'string') return ''
    const manifest = JSON.parse(raw)
    const length = manifest?.listHeads?.prompt
    if (manifest?.manifestVersion !== 2 || manifest.sessionId !== session.id || !Number.isSafeInteger(length) || length < 1 || length > 1000000) return ''
    const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? AND length(value) = 32 ORDER BY key")
    const lookup = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ? AND length(value) <= 1048576")
    const prefix = 'agentHost:prompt:'
    const key = (n: number) => prefix + String(n).padStart(12, '0')
    const output: string[] = []
    let bytes = 0
    for (const row of rows.iterate(key(Math.max(0, length - 4096)), key(length))) {
      if (!(row.value instanceof Uint8Array) || !/^agentHost:prompt:\d{12}$/.test(String(row.key))) continue
      const value = lookup.get('agentKv:blob:' + Buffer.from(row.value).toString('hex'))?.value
      if (!(value instanceof Uint8Array)) continue
      if ((bytes += value.length) > 24 * 1024 * 1024) break
      const buf = Buffer.from(value)
      if (buf[0] !== 123) continue
      let msg
      try { msg = JSON.parse(buf.toString('utf8')) } catch { continue }
      if (msg?.private || msg?.hidden || msg?.redacted || !Array.isArray(msg?.content)) continue
      const texts = (msg.content as unknown[]).filter((item): item is {text:string} => {
        const p = item as Record<string,unknown> | null
        return p?.type === 'text' && !p.private && !p.hidden && !p.redacted && typeof p.text === 'string'
      })
      if (msg.role === 'user') {
        const queries = texts.flatMap(p => [...p.text.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)].map(m => m[0]))
        if (queries.length) output.push(JSON.stringify({role:'user',content:queries.join('\n')}))
      } else if (msg.role === 'assistant' && texts.length && output.length) {
        output.push(JSON.stringify({role:'assistant',content:texts.map(p => p.text).join('\n')}))
      }
    }
    return output.join('\n')
  } catch { return '' } finally { db?.close() }
}
