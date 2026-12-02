import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { KV } from '../kv.ts'
import { key as sourceKey } from '../core/ids.ts'
import { workerSessionId } from '../executor/dsh.ts'
import { ASSISTANT_SESSION_ID, type AssistantStoredMessage } from '../app/claw-assistant.ts'
import { projectLiveTrace } from '../app/session-events.ts'
import { json } from '../app/http.ts'
import type { Store } from '../app/store.ts'
import type { StandaloneSessionRecord } from '../app/standalone-host.ts'
import type { PanelStoredMessage } from '../sources/panel.ts'
import type { BridgeEvent, BridgeThread } from '../app/bridge-team.ts'

const base = '/orchestrator/standalone/conversations'
const sources = ['assistant', 'panel', 'session', 'teamwork'] as const
type Source = (typeof sources)[number]
type Scope = 'personal' | 'engineering'
type Summary = {
  id: string
  source: Source
  scope: Scope
  title: string
  updatedAt: string | null
  project?: string
  href: string
  unreadable?: boolean
}
type Message = {
  id: string
  at: string
  role: 'user' | 'assistant' | 'system'
  actor: string
  kind: string
  text: string
  jobId?: string
  replyTo?: string
  streaming?: boolean
  tool?: string
  related?: string[]
  attachments?: { type: 'image' | 'sticker'; name?: string; mediaType?: string; id?: string }[]
}

function messagesUrl(id: string) {
  return base + '/' + encodeURIComponent(id) + '/messages'
}

function summary(source: Source, key: string, title: string, updatedAt?: string, project?: string): Summary {
  const id = source + ':' + key
  return {
    id,
    source,
    scope: source === 'assistant' ? 'personal' : 'engineering',
    title,
    updatedAt: updatedAt || null,
    ...(project && { project }),
    href: messagesUrl(id),
  }
}

function chatMessage(m: AssistantStoredMessage | PanelStoredMessage): Message {
  const attachments: NonNullable<Message['attachments']> = []
  for (const part of m.content ?? []) {
    if (part.type === 'image' && part.image)
      attachments.push({
        type: 'image',
        id: part.image.id,
        mediaType: part.image.mediaType,
        ...(part.image.name && { name: part.image.name }),
      })
  }
  if ('sticker' in m && m.sticker) attachments.push({ type: 'sticker', id: m.sticker.id, name: m.sticker.name })
  return {
    id: m.id,
    at: m.at,
    actor: m.sender,
    role: m.bot || m.sender === 'claw-assistant' ? 'assistant' : 'user',
    text: m.text,
    kind: 'message',
    ...(attachments.length && { attachments }),
    ...('replyTo' in m && m.replyTo && { replyTo: m.replyTo }),
    ...('handoff' in m && m.handoff && { related: [messagesUrl('panel:' + m.handoff.conversation)] }),
  }
}

function sessionMessages(record: StandaloneSessionRecord): Message[] {
  const messages: Message[] = []
  for (const [seq, event] of record.events.entries()) {
    if (event.type === 'tool/call') {
      const call = event.data as {
        tool?: string
        arguments?: { text?: string; summary?: string; human_action?: string }
      } | null
      if (call?.tool === 'orchestrator_reply' || call?.tool === 'orchestrator_report') {
        const args = call.arguments
        const text = [call.tool === 'orchestrator_reply' ? args?.text : args?.summary, args?.human_action]
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .join('\n\n')
        if (text)
          messages.push({
            id: String(seq),
            at: event.at,
            actor: 'assistant',
            role: 'assistant',
            kind: 'tool/call',
            tool: call.tool,
            text,
          })
      }
    }
    if (event.type !== 'user/message') continue
    const data = event.data as { content?: { type: string; text?: string; mediaType?: string }[] } | null
    const parts = Array.isArray(data?.content) ? data.content : []
    const attachments = parts
      .filter((p) => p.type === 'image')
      .map((p) => ({ type: 'image' as const, ...(p.mediaType && { mediaType: p.mediaType }) }))
    messages.push({
      id: String(seq),
      at: event.at,
      actor: 'user',
      role: 'user',
      kind: 'message',
      text: parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n'),
      ...(attachments.length && { attachments }),
    })
  }
  // Use the console's stream reconciliation for both historical and live sessions.
  for (const step of projectLiveTrace(record.events, { includeTools: false })) {
    if (step.kind === 'assistant')
      messages.push({
        id: String(step.seq),
        at: step.at,
        role: 'assistant',
        actor: 'assistant',
        kind: 'message',
        text: step.detail ?? '',
        ...(step.streaming && { streaming: true }),
      })
    else if (record.events[step.seq]?.type === 'turn/error')
      messages.push({
        id: String(step.seq),
        at: step.at,
        role: 'system',
        actor: 'system',
        kind: 'error',
        text: step.detail ?? step.title,
      })
  }
  return messages.sort((a, b) => Number(a.id) - Number(b.id))
}

// Only durable conversation turns and assignment receipts. Raw driver inputs may contain assembled prompts.
const publicTeamEvents =
  "kind IN ('message','progress','preflight','assigned','amended','report','accept','accepted','rework','blocked','status','error')"

function withTeamHistory<T>(stateDir: string, read: (db: DatabaseSync) => T): T | undefined {
  const path = join(stateDir, 'bridge-teams.sqlite')
  if (!existsSync(path)) return undefined
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function hasTeamReplicas(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='replica_teams'").get()
}

function teamMessage(e: BridgeEvent): Message {
  return {
    id: String(e.seq),
    at: e.at,
    role: e.role === 'user' ? 'user' : e.role === 'system' ? 'system' : 'assistant',
    actor: e.role,
    kind: e.kind,
    text: e.text,
    ...(e.job && { jobId: e.job }),
  }
}

function panelSummary(key: string, messages: PanelStoredMessage[]) {
  const title = messages
    .find((m) => !m.bot && m.text)
    ?.text.split('\n')[0]
    ?.slice(0, 80)
  return summary('panel', key, title || key, messages.at(-1)?.at)
}

function sessionSummary(rec: StandaloneSessionRecord) {
  return summary('session', rec.id, rec.title || rec.id, rec.events.at(-1)?.at, rec.cwd)
}

function isSessionConversation(id: string) {
  return id.length > 0 && id !== ASSISTANT_SESSION_ID && !id.startsWith('btw-')
}

function authorizedScopes(req: IncomingMessage, local: boolean): Scope[] {
  const tokens = {
    personal: process.env.RHARNESS_CONVERSATIONS_PERSONAL_TOKEN,
    engineering: process.env.RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN,
  }
  const scopes: Scope[] = ['personal', 'engineering']
  if (!req.headers.authorization && !tokens.personal && !tokens.engineering && local) return scopes
  const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
  if (!bearer) return []
  const digest = (s: string) => createHash('sha256').update(s).digest()
  return scopes.filter((s) => tokens[s] && timingSafeEqual(digest(tokens[s]!), digest(bearer)))
}

function nextPage(url: URL, cursor: string | undefined) {
  if (cursor === undefined) return null
  const next = new URL(url)
  next.searchParams.set('after', cursor)
  return next.pathname + next.search
}

function markdown(conversation: Summary, messages: Message[]) {
  const heading = '# ' + conversation.title.replace(/[\r\n]+/g, ' ')
  return (
    [
      heading,
      ...messages.map((m) =>
        [
          '## ' +
            m.at +
            ' · ' +
            m.actor +
            (m.kind === 'message' ? '' : ' · ' + (m.tool ?? m.kind)) +
            (m.jobId ? ' · ' + m.jobId : ''),
          m.text,
          ...(m.attachments ?? []).map((a) => '[' + a.type + '] ' + (a.name ?? a.id ?? a.mediaType ?? '')),
        ]
          .filter(Boolean)
          .join('\n\n'),
      ),
    ].join('\n\n') + '\n'
  )
}

/** Reads existing node histories without activating agents, recovering workgroups or copying chat data. */
export class ConversationHistory {
  private readonly sessionDir: string
  private readonly summaries = new Map<string, { modified: number; size: number; item: Summary }>()
  constructor(
    private readonly stateDir: string,
    private readonly resident: (id: string) => StandaloneSessionRecord | undefined,
    private readonly replicaOwners: () => string[] = () => [],
  ) {
    this.sessionDir = join(stateDir, 'sessions')
  }

  private async sessionFiles() {
    const files = new Map<string, string>()
    for (const entry of await readdir(this.sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      let id: string
      try {
        id = decodeURIComponent(entry.name.slice(0, -5))
      } catch {
        continue
      }
      if (!isSessionConversation(id) || entry.name !== encodeURIComponent(id) + '.json') continue
      files.set(id, join(this.sessionDir, entry.name))
    }
    return files
  }

  private async readSession(file: string, id: string) {
    const resident = this.resident(id)
    if (resident) return resident
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    // An archived session can become active while the file read is outstanding.
    const record = this.resident(id) ?? (JSON.parse(raw) as StandaloneSessionRecord)
    if (record?.id === id && Array.isArray(record.events)) return record
  }

  private async list(store: Store, allowed: Source[]) {
    const items: Summary[] = []
    if (allowed.includes('assistant')) {
      const messages = store.get(KV.assistant.messages) ?? []
      items.push(summary('assistant', 'main', '个人助理', messages.at(-1)?.at))
    }
    if (allowed.includes('panel')) {
      const keys = store.keys(KV.panel.messages).map((key) => key.slice(KV.panel.messages.prefix.length))
      for (const key of new Set(['main', ...keys]))
        items.push(panelSummary(key, store.get(KV.panel.messages(key)) ?? []))
    }
    if (allowed.includes('session')) {
      const files = await this.sessionFiles()
      for (const key of this.summaries.keys()) if (!files.has(key)) this.summaries.delete(key)
      for (const [id, path] of files) {
        const resident = this.resident(id)
        if (resident) {
          items.push(sessionSummary(resident))
          continue
        }
        let meta
        try {
          meta = await lstat(path)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw e
        }
        const cached = this.summaries.get(id)
        if (cached && cached.modified === meta.mtimeMs && cached.size === meta.size) {
          items.push(cached.item)
          continue
        }
        let record
        try {
          record = await this.readSession(path, id)
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e
          items.push({ ...summary('session', id, id, meta.mtime.toISOString()), unreadable: true })
          continue
        }
        if (!record) continue
        const item = sessionSummary(record)
        this.summaries.set(id, { item, modified: meta.mtimeMs, size: meta.size })
        items.push(item)
      }
    }
    if (allowed.includes('teamwork')) {
      const teams = withTeamHistory(this.stateDir, (db) => {
        const rows = db
          .prepare(
            `SELECT id, json_extract(state,'$.title') title,
        json_extract(state,'$.root') root, (SELECT at FROM events WHERE team=teams.id ORDER BY seq DESC LIMIT 1) at FROM teams`,
          )
          .all()
        const owners = this.replicaOwners()
        if (owners.length && hasTeamReplicas(db)) {
          const used = new Set(rows.map(r => r.id))
          for (const row of db.prepare(`SELECT id,owner,json_extract(state,'$.title') title,json_extract(state,'$.root') root,
            (SELECT at FROM replica_events e WHERE e.owner=t.owner AND e.team=t.id ORDER BY seq DESC LIMIT 1) at
            FROM replica_teams t WHERE owner IN (SELECT value FROM json_each(?)) ORDER BY owner`).all(JSON.stringify(owners))) {
            rows.push({ ...row, id: used.has(row.id) ? row.owner + ':' + row.id : String(row.id) })
            used.add(row.id)
          }
        }
        return rows
      })
      for (const row of teams ?? [])
        items.push(
          summary('teamwork', String(row.id), String(row.title), row.at ? String(row.at) : undefined, String(row.root)),
        )
    }
    return items
  }

  private async read(
    store: Store,
    source: Source,
    key: string,
    after: string | null,
    limit: number,
    descending: boolean,
    query: string,
  ) {
    if (source === 'teamwork') {
      return withTeamHistory(this.stateDir, (db) => {
        let state = db.prepare('SELECT state FROM teams WHERE id=?').get(key)
        let table = 'events', filter = 'team=?', bindings = [key]
        if (!state && hasTeamReplicas(db)) {
          const scoped = /^([a-f0-9]{64}):(.+)$/.exec(key)
          const id = scoped?.[2] ?? key
          const owners = this.replicaOwners().filter(owner => !scoped || owner === scoped[1])
          state = db.prepare('SELECT state,owner FROM replica_teams WHERE id=? AND owner IN (SELECT value FROM json_each(?)) ORDER BY owner LIMIT 1')
            .get(id, JSON.stringify(owners))
          if (state) { table = 'replica_events'; filter = 'team=? AND owner=?'; bindings = [id, String(state.owner)] }
        }
        if (!state) return
        const t: BridgeThread = JSON.parse(String(state.state))
        const latest = db.prepare(`SELECT at FROM ${table} WHERE ${filter} ORDER BY seq DESC LIMIT 1`).get(...bindings)
        if (
          after !== null &&
          (!/^\d+$/.test(after) ||
            !Number.isSafeInteger(Number(after)) ||
            !db.prepare(`SELECT 1 FROM ${table} WHERE ${filter} AND seq=? AND ${publicTeamEvents}`).get(...bindings, Number(after)))
        )
          return 'stale' as const
        const boundary = descending ? 'seq < ?' : 'seq > ?'
        const rows = db
          .prepare(
            `SELECT seq,at,role,kind,job,text FROM ${table} WHERE ${filter} AND ${boundary} AND ${publicTeamEvents}
          AND instr(lower(text),lower(?)) > 0 ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`,
          )
          .all(
            ...bindings,
            Number(after ?? (descending ? Number.MAX_SAFE_INTEGER : 0)),
            query,
            limit + 1,
          ) as unknown as BridgeEvent[]
        return {
          conversation: summary(source, key, t.title, latest ? String(latest.at) : undefined, t.root),
          messages: rows.map(teamMessage),
          jobs: t.jobs.map(({ id, title, stage, repository }) => ({ id, title, stage, ...(repository && {repository}) })),
        }
      })
    }
    let conversation: Summary
    let all: Message[]
    if (source === 'assistant') {
      if (key !== 'main') return
      const raw = store.get(KV.assistant.messages) ?? []
      conversation = summary(source, key, '个人助理', raw.at(-1)?.at)
      all = raw.map(chatMessage)
    } else if (source === 'panel') {
      const raw = store.get(KV.panel.messages(key))
      if (!raw && key !== 'main') return
      conversation = panelSummary(key, raw ?? [])
      all = (raw ?? []).map(chatMessage)
    } else {
      if (!isSessionConversation(key)) return
      const file = join(this.sessionDir, encodeURIComponent(key) + '.json')
      let rec
      try {
        if (!(await lstat(file)).isFile()) return
        rec = await this.readSession(file, key)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
        if (e instanceof SyntaxError) return 'unreadable' as const
        throw e
      }
      if (!rec) return
      conversation = sessionSummary(rec)
      all = sessionMessages(rec)
    }
    if (descending) all.reverse()
    const offset = after === null ? 0 : all.findIndex((m) => m.id === after) + 1
    if (after !== null && !offset) return 'stale' as const
    const needle = query.toLowerCase()
    const messages = []
    for (let i = offset; i < all.length && messages.length <= limit; i++) {
      const m = all[i]!
      if (needle && !m.text.toLowerCase().includes(needle)) continue
      if (source === 'panel' && m.role === 'user') {
        const receipt = store.triggers.disposition(sourceKey('panel', m.id))
        const ticket = receipt?.decisionId && store.decisions.get(receipt.decisionId)?.ticketId
        const tickets = new Set([...(ticket ? [ticket] : []), ...(receipt?.fanout ?? [])])
        if (tickets.size) m.related = [...tickets].map((id) => messagesUrl('session:' + workerSessionId(id)))
      }
      messages.push(m)
    }
    return { conversation, messages }
  }

  async discoveryRecentHumanMessages(store: Store, now: number, signal: AbortSignal) {
    const since = now - 30 * 24 * 60 * 60_000
    const listed = (await this.list(store, ['panel', 'session', 'teamwork']))
      .filter(item => !item.unreadable && Date.parse(item.updatedAt ?? '') >= since)
      .sort((a, b) => Date.parse(b.updatedAt!) - Date.parse(a.updatedAt!))
    const messages: AssistantStoredMessage[] = []
    let unavailable = 0
    for (const item of listed.slice(0, 250)) {
      if (signal.aborted) break
      try { messages.push(...(await this.discoveryHumanMessages(item.id, store)).slice(-4)) }
      catch { unavailable++ }
    }
    return { messages, unavailable, limited: listed.length > 250 }
  }

  /** Read only the one locally configured discovery thread; do not use HTTP or bypass its scopes. */
  async discoveryHumanMessages(id: string, store: Store): Promise<AssistantStoredMessage[]> {
    const selected = /^(session|panel|teamwork):(.+)$/.exec(id)
    if (!selected) throw new Error('Unknown RHarness conversation source')
    const result = await this.read(store, selected[1] as Source, selected[2]!, null, 120, true, '')
    if (!result || typeof result === 'string') throw new Error('Selected RHarness conversation unavailable')
    return result.messages.filter(m => m.role === 'user' && m.kind === 'message' && m.text.trim()).slice(0, 40).map(m => ({
      id: m.id, sender: 'operator' as const, at: m.at, text: m.text,
    })).reverse()
  }

  async serve(req: IncomingMessage, res: ServerResponse, url: URL, local: boolean, store: Store) {
    const access = authorizedScopes(req, local)
    if (!access.length) return json(res, 401, { error: 'A read token for this node is required' })
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET')
      return json(res, 405, { error: 'Read-only endpoint' })
    }
    const params = url.searchParams
    const limit = Number(params.get('limit') ?? 50)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      return json(res, 400, { error: 'limit must be between 1 and 200' })
    const after = params.get('after')
    if (url.pathname === base) {
      const scope = params.get('scope'),
        source = params.get('source')
      if ((scope && scope !== 'personal' && scope !== 'engineering') || (source && !sources.includes(source as Source)))
        return json(res, 400, { error: 'Unknown scope or source' })
      if (scope && !access.includes(scope as Scope)) return json(res, 403, { error: 'Scope unavailable' })
      const allowed = sources.filter((s) => {
        const area = s === 'assistant' ? 'personal' : 'engineering'
        return access.includes(area) && (!scope || area === scope) && (!source || source === s)
      })
      const q = (params.get('q') ?? '').trim()
      const match = params.get('match') ?? 'metadata'
      if ((match !== 'metadata' && match !== 'text') || (match === 'text' && !q))
        return json(res, 400, { error: 'Use match=metadata or supply q with match=text' })
      const items = (await this.list(store, allowed)).filter(
        (i) => match === 'text' || [i.id, i.title, i.project].some((v) => v?.toLowerCase().includes(q.toLowerCase())),
      )
      const sortKey = (item: Summary) => [item.updatedAt ?? '', item.id]
      const order = (a: string[], b: string[]) =>
        b[0]!.localeCompare(a[0]!) || (a[1]! < b[1]! ? -1 : a[1] === b[1] ? 0 : 1)
      let remaining = items.sort((a, b) => order(sortKey(a), sortKey(b)))
      if (after !== null) {
        let cursor: unknown
        try {
          cursor = JSON.parse(Buffer.from(after, 'base64url').toString())
        } catch {}
        if (!Array.isArray(cursor) || cursor.length !== 2 || !cursor.every((x) => typeof x === 'string'))
          return json(res, 400, { error: 'Invalid catalog cursor' })
        remaining = remaining.filter((i) => order(sortKey(i), cursor) > 0)
      }
      const hits: (Summary & { matchesHref?: string })[] = []
      for (const item of remaining) {
        if (match === 'text') {
          const key = item.id.slice(item.source.length + 1)
          const result = await this.read(store, item.source, key, null, 1, true, q)
          if (!result || typeof result === 'string' || !result.messages.length) continue
          hits.push({ ...item, matchesHref: item.href + '?' + new URLSearchParams({ q, order: 'desc' }) })
        } else hits.push(item)
        if (hits.length > limit) break
      }
      const conversations = hits.slice(0, limit)
      const cursor =
        hits.length > limit
          ? Buffer.from(JSON.stringify(sortKey(conversations.at(-1)!))).toString('base64url')
          : undefined
      return json(res, 200, { conversations, next: nextPage(url, cursor) })
    }
    const route = /^\/orchestrator\/standalone\/conversations\/([^/]+)\/messages$/.exec(url.pathname)
    if (!route) return json(res, 404, { error: 'Unknown conversation endpoint' })
    const id = decodeURIComponent(route[1]!)
    const split = id.indexOf(':')
    const source = id.slice(0, split) as Source
    if (split < 1 || !sources.includes(source) || !access.includes(source === 'assistant' ? 'personal' : 'engineering'))
      return json(res, 404, { error: 'Conversation not found' })
    const format = params.get('format') ?? 'json'
    if (!['json', 'markdown'].includes(format)) return json(res, 400, { error: 'Unknown format' })
    const order = params.get('order') ?? 'asc'
    if (order !== 'asc' && order !== 'desc') return json(res, 400, { error: 'Unknown message order' })
    const result = await this.read(
      store,
      source,
      id.slice(split + 1),
      after,
      limit,
      order === 'desc',
      params.get('q') ?? '',
    )
    if (!result) return json(res, 404, { error: 'Conversation not found' })
    if (result === 'unreadable') return json(res, 422, { error: 'Saved session is unreadable' })
    if (result === 'stale')
      return json(res, 409, { error: 'Cursor is no longer present. Restart with the first page.' })
    const messages = result.messages.slice(0, limit)
    const next = nextPage(url, result.messages.length > limit ? messages.at(-1)!.id : undefined)
    if (format === 'markdown') {
      if (next) res.setHeader('link', '<' + next + '>; rel="next"')
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      return res.end(markdown(result.conversation, messages))
    }
    return json(res, 200, { ...result, messages, next })
  }
}
