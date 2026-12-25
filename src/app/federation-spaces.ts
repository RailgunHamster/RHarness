import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AgentIdentity,
  AgentRole,
  AuditState,
  CollaborationSpace,
  RuntimeId,
  SpaceCriterion,
  SpaceEvent,
  SpaceEventKind,
  SpaceParticipant,
  SpaceRules,
} from './federation-types.ts'

export interface SpaceRelayMessage {
  id: string
  spaceId: string
  from: string
  fromRole?: AgentRole | 'user'
  to: string
  text: string
  at: number
  read: boolean
}

export interface SpacesSyncSnapshot {
  agents: AgentIdentity[]
  spaces: CollaborationSpace[]
  tombstones: Record<string, number>
}

const DEFAULT_RULES: SpaceRules = {
  autoReview: true,
  maxReworks: 2,
  syncRequirements: true,
  askOnConflict: true,
}

/** Durable store for persistent Agent Identities, multi-role Collaboration Spaces, criteria, events, and formal inter-agent messages. */
export class FederationSpaces {
  private readonly db: DatabaseSync

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const path = join(stateDir, 'federation-spaces.sqlite')
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec(`
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS relay_messages (
          id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL,
          recipient TEXT NOT NULL,
          at INTEGER NOT NULL,
          read INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tombstones (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  // ---- Persistent Agent Identities ----

  listAgents(): AgentIdentity[] {
    return this.db
      .prepare('SELECT state FROM agents ORDER BY updated_at DESC')
      .all()
      .map(row => JSON.parse(String(row.state)) as AgentIdentity)
  }

  getAgent(id: string): AgentIdentity | undefined {
    const row = this.db.prepare('SELECT state FROM agents WHERE id=?').get(id) as { state?: string } | undefined
    return row?.state ? (JSON.parse(row.state) as AgentIdentity) : undefined
  }

  upsertAgent(input: {
    id?: string
    name: string
    role: AgentRole
    deviceId: string
    deviceName: string
    runtime: RuntimeId
    nativeSessionId: string
    sessionRef: string
    model?: string
    cwd?: string
    nativeUrl?: string
    notes?: string
    capabilities?: AgentIdentity['capabilities']
  }): AgentIdentity {
    const now = Date.now()
    const existing = input.id
      ? this.getAgent(input.id)
      : this.listAgents().find(a => a.sessionRef === input.sessionRef)
    const record: AgentIdentity = {
      id: existing?.id ?? input.id ?? `agent-${randomUUID().slice(0, 12)}`,
      name: input.name.trim(),
      role: input.role,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      runtime: input.runtime,
      nativeSessionId: input.nativeSessionId,
      sessionRef: input.sessionRef,
      ...(input.model ? { model: input.model } : existing?.model ? { model: existing.model } : {}),
      ...(input.cwd ? { cwd: input.cwd } : existing?.cwd ? { cwd: existing.cwd } : {}),
      ...(input.nativeUrl ? { nativeUrl: input.nativeUrl } : existing?.nativeUrl ? { nativeUrl: existing.nativeUrl } : {}),
      ...(input.notes !== undefined ? { notes: input.notes.trim() || undefined } : existing?.notes ? { notes: existing.notes } : {}),
      ...(input.capabilities ? { capabilities: input.capabilities } : existing?.capabilities ? { capabilities: existing.capabilities } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    this.db.prepare('INSERT INTO agents VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, state=excluded.state')
      .run(record.id, record.updatedAt, JSON.stringify(record))
    this.db.prepare('DELETE FROM tombstones WHERE key=?').run(`agent:${record.id}`)
    return record
  }

  deleteAgent(id: string): void {
    this.db.prepare('DELETE FROM agents WHERE id=?').run(id)
    this.db.prepare('INSERT INTO tombstones VALUES (?,?) ON CONFLICT(key) DO UPDATE SET deleted_at=excluded.deleted_at')
      .run(`agent:${id}`, Date.now())
  }

  // ---- Collaboration Spaces ----

  listSpaces(): CollaborationSpace[] {
    return this.db
      .prepare('SELECT state FROM spaces ORDER BY updated_at DESC')
      .all()
      .map(row => JSON.parse(String(row.state)) as CollaborationSpace)
  }

  getSpace(id: string): CollaborationSpace | undefined {
    const row = this.db.prepare('SELECT state FROM spaces WHERE id=?').get(id) as { state?: string } | undefined
    return row?.state ? (JSON.parse(row.state) as CollaborationSpace) : undefined
  }

  findSpaceBySession(sessionRef: string): CollaborationSpace | undefined {
    return this.listSpaces().find(s => s.participants.some(p => p.sessionRef === sessionRef))
  }

  private saveSpace(space: CollaborationSpace): CollaborationSpace {
    space.updatedAt = Date.now()
    space.events = space.events.slice(-120)
    this.db.prepare('INSERT INTO spaces VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, state=excluded.state')
      .run(space.id, space.updatedAt, JSON.stringify(space))
    this.db.prepare('DELETE FROM tombstones WHERE key=?').run(`space:${space.id}`)
    return space
  }

  createSpace(input: {
    id?: string
    name: string
    goal: string
    cwd?: string
    participants: SpaceParticipant[]
    criteria?: string[]
    rules?: Partial<SpaceRules>
  }): CollaborationSpace {
    const now = Date.now()
    const id = input.id ?? `space-${randomUUID().slice(0, 12)}`
    const criteria: SpaceCriterion[] = (input.criteria ?? [])
      .map(c => c.trim())
      .filter(Boolean)
      .map(text => ({ id: randomUUID().slice(0, 8), text, status: 'pending' as const, source: '用户创建', updatedAt: now }))
    const space: CollaborationSpace = {
      id,
      name: input.name.trim(),
      goal: input.goal.trim(),
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      participants: input.participants,
      criteria,
      rules: { ...DEFAULT_RULES, ...(input.rules ?? {}) },
      phase: 'waiting',
      round: 0,
      createdAt: now,
      updatedAt: now,
      events: [{
        id: randomUUID().slice(0, 12),
        at: now,
        kind: 'created',
        actor: '用户',
        role: 'user',
        text: `创建协作空间「${input.name.trim()}」，共 ${input.participants.length} 位参与者`,
      }],
    }
    return this.saveSpace(space)
  }

  updateSpace(id: string, patch: {
    name?: string
    goal?: string
    cwd?: string
    rules?: Partial<SpaceRules>
    participants?: SpaceParticipant[]
    phase?: AuditState['phase']
    round?: number
    cycleStartedAt?: number | null
    lastFindingDigest?: string | null
    consecutiveSameFindings?: number
    question?: string | null
  }, event?: Omit<SpaceEvent, 'id' | 'at'>): CollaborationSpace {
    const space = this.getSpace(id)
    if (!space) throw new Error('未找到对应的协作空间')
    if (patch.name !== undefined && patch.name.trim()) space.name = patch.name.trim()
    if (patch.goal !== undefined && patch.goal.trim()) space.goal = patch.goal.trim()
    if (patch.cwd !== undefined) space.cwd = patch.cwd.trim() || undefined
    if (patch.rules) space.rules = { ...space.rules, ...patch.rules }
    if (patch.participants) space.participants = patch.participants
    if (patch.phase !== undefined) space.phase = patch.phase
    if (patch.round !== undefined) space.round = patch.round
    if (patch.cycleStartedAt === null) delete space.cycleStartedAt
    else if (patch.cycleStartedAt !== undefined) space.cycleStartedAt = patch.cycleStartedAt
    if (patch.lastFindingDigest === null) delete space.lastFindingDigest
    else if (patch.lastFindingDigest !== undefined) space.lastFindingDigest = patch.lastFindingDigest
    if (patch.consecutiveSameFindings !== undefined) space.consecutiveSameFindings = patch.consecutiveSameFindings
    if (patch.question === null) delete space.question
    else if (patch.question !== undefined) space.question = patch.question
    if (event) {
      space.events.push({ ...event, id: randomUUID().slice(0, 12), at: Date.now() })
    }
    return this.saveSpace(space)
  }

  deleteSpace(id: string): void {
    this.db.prepare('DELETE FROM spaces WHERE id=?').run(id)
    this.db.prepare('DELETE FROM relay_messages WHERE space_id=?').run(id)
    this.db.prepare('INSERT INTO tombstones VALUES (?,?) ON CONFLICT(key) DO UPDATE SET deleted_at=excluded.deleted_at')
      .run(`space:${id}`, Date.now())
  }

  addEvent(
    spaceId: string,
    kind: SpaceEventKind,
    actor: string,
    text: string,
    extra: { role?: SpaceEvent['role']; sourceSessionRef?: string; sourceRuntime?: RuntimeId } = {},
  ): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind,
      actor,
      text,
      ...extra,
    })
    return this.saveSpace(space)
  }

  upsertCriterion(
    spaceId: string,
    input: { id?: string; text?: string; status?: SpaceCriterion['status']; source: string; actor?: string; sourceRuntime?: RuntimeId },
  ): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const now = Date.now()
    const existing = input.id ? space.criteria.find(c => c.id === input.id) : undefined
    if (existing) {
      if (input.text?.trim()) existing.text = input.text.trim()
      if (input.status) existing.status = input.status
      existing.source = input.source
      existing.updatedAt = now
    } else if (input.text?.trim()) {
      space.criteria.push({
        id: randomUUID().slice(0, 8),
        text: input.text.trim(),
        status: input.status ?? 'pending',
        source: input.source,
        updatedAt: now,
      })
    } else {
      throw new Error('验收标准内容不能为空')
    }
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: now,
      kind: 'criteria_updated',
      actor: input.actor ?? input.source,
      sourceRuntime: input.sourceRuntime,
      text: existing
        ? `更新验收标准 [${existing.status}]：${existing.text}`
        : `新增验收标准：${input.text!.trim()}`,
    })
    return this.saveSpace(space)
  }

  removeCriterion(spaceId: string, criterionId: string, actor = '用户'): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const target = space.criteria.find(c => c.id === criterionId)
    if (!target) return space
    space.criteria = space.criteria.filter(c => c.id !== criterionId)
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'criteria_updated',
      actor,
      role: 'user',
      text: `移除验收标准：${target.text}`,
    })
    return this.saveSpace(space)
  }

  addParticipant(spaceId: string, participant: SpaceParticipant): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const filtered = space.participants.filter(p => p.sessionRef !== participant.sessionRef)
    filtered.push(participant)
    space.participants = filtered
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'role_joined',
      actor: participant.name,
      role: participant.role,
      sourceSessionRef: participant.sessionRef,
      sourceRuntime: participant.runtime,
      text: `${participant.name}（${participant.runtime}）加入空间，担任 ${participant.role}`,
    })
    return this.saveSpace(space)
  }

  removeParticipant(spaceId: string, sessionRef: string): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const existing = space.participants.find(p => p.sessionRef === sessionRef)
    if (!existing) return space
    space.participants = space.participants.filter(p => p.sessionRef !== sessionRef)
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'role_removed',
      actor: existing.name,
      role: existing.role,
      sourceSessionRef: sessionRef,
      sourceRuntime: existing.runtime,
      text: `${existing.name} 移出协作空间`,
    })
    return this.saveSpace(space)
  }

  /** Keep a Space's phase/round/question in sync with an AuditState transition. */
  syncAuditState(binding: AuditState): void {
    const space = this.listSpaces().find(
      s => s.participants.some(p => p.role === 'executor' && p.sessionRef === binding.executor) &&
        s.participants.some(p => p.role === 'auditor' && p.sessionRef === binding.auditor),
    )
    if (!space) return
    const changed = space.phase !== binding.phase || space.round !== binding.round || space.question !== binding.question
    if (!changed) return
    space.phase = binding.phase
    space.round = binding.round
    if (binding.question) space.question = binding.question
    else delete space.question
    const latestLog = binding.log.at(-1)?.text
    if (latestLog && space.events.at(-1)?.text !== latestLog) {
      const kind: SpaceEventKind =
        binding.phase === 'approved' ? 'approved' :
        binding.phase === 'asked' ? 'question_asked' :
        binding.phase === 'reworking' ? 'rework_requested' :
        binding.phase === 'reviewing' ? 'review_started' :
        binding.phase === 'error' ? 'error' : 'status_changed'
      space.events.push({ id: randomUUID().slice(0, 12), at: Date.now(), kind, actor: 'RHarness', role: 'system', text: latestLog })
    }
    this.saveSpace(space)
  }

  // ---- Formal Collaboration Relay Messages (for MCP rh_send_message / rh_read_messages / rh_request_help) ----

  recordMessage(input: { spaceId: string; from: string; fromRole?: AgentRole | 'user'; to: string; text: string }): SpaceRelayMessage {
    const msg: SpaceRelayMessage = {
      id: randomUUID().slice(0, 12),
      spaceId: input.spaceId,
      from: input.from,
      fromRole: input.fromRole,
      to: input.to,
      text: input.text,
      at: Date.now(),
      read: false,
    }
    this.db.prepare('INSERT INTO relay_messages VALUES (?,?,?,?,?,?)')
      .run(msg.id, msg.spaceId, msg.to, msg.at, 0, JSON.stringify(msg))
    return msg
  }

  readMessages(spaceId: string, recipient?: string, markRead = true): SpaceRelayMessage[] {
    const rows = recipient
      ? this.db.prepare('SELECT id, payload FROM relay_messages WHERE space_id=? AND (recipient=? OR recipient=?) ORDER BY at ASC').all(spaceId, recipient, 'all')
      : this.db.prepare('SELECT id, payload FROM relay_messages WHERE space_id=? ORDER BY at ASC').all(spaceId)
    const messages = rows.map(r => JSON.parse(String(r.payload)) as SpaceRelayMessage)
    if (markRead && messages.length) {
      const stmt = this.db.prepare('UPDATE relay_messages SET read=1 WHERE id=?')
      for (const m of messages) {
        if (!m.read) {
          m.read = true
          stmt.run(m.id)
        }
      }
    }
    return messages
  }

  // ---- Device-Group Sync Snapshot ----

  exportSnapshot(): SpacesSyncSnapshot {
    const tombstones: Record<string, number> = {}
    for (const row of this.db.prepare('SELECT key, deleted_at FROM tombstones').all() as Array<{ key: string; deleted_at: number }>) {
      tombstones[row.key] = row.deleted_at
    }
    return {
      agents: this.listAgents(),
      spaces: this.listSpaces(),
      tombstones,
    }
  }

  mergeSnapshot(incoming: SpacesSyncSnapshot): void {
    const localTombstones = new Map<string, number>()
    for (const row of this.db.prepare('SELECT key, deleted_at FROM tombstones').all() as Array<{ key: string; deleted_at: number }>) {
      localTombstones.set(row.key, row.deleted_at)
    }
    for (const [key, at] of Object.entries(incoming.tombstones ?? {})) {
      const prev = localTombstones.get(key) ?? 0
      if (at > prev) {
        localTombstones.set(key, at)
        this.db.prepare('INSERT INTO tombstones VALUES (?,?) ON CONFLICT(key) DO UPDATE SET deleted_at=excluded.deleted_at').run(key, at)
        if (key.startsWith('agent:')) {
          const id = key.slice('agent:'.length)
          const existing = this.getAgent(id)
          if (existing && existing.updatedAt <= at) this.db.prepare('DELETE FROM agents WHERE id=?').run(id)
        } else if (key.startsWith('space:')) {
          const id = key.slice('space:'.length)
          const existing = this.getSpace(id)
          if (existing && existing.updatedAt <= at) this.db.prepare('DELETE FROM spaces WHERE id=?').run(id)
        }
      }
    }
    for (const agent of incoming.agents ?? []) {
      const tomb = localTombstones.get(`agent:${agent.id}`) ?? 0
      if (agent.updatedAt <= tomb) continue
      const existing = this.getAgent(agent.id)
      if (!existing || agent.updatedAt > existing.updatedAt) {
        this.db.prepare('INSERT INTO agents VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, state=excluded.state')
          .run(agent.id, agent.updatedAt, JSON.stringify(agent))
      }
    }
    for (const space of incoming.spaces ?? []) {
      const tomb = localTombstones.get(`space:${space.id}`) ?? 0
      if (space.updatedAt <= tomb) continue
      const existing = this.getSpace(space.id)
      if (!existing || space.updatedAt > existing.updatedAt) {
        this.db.prepare('INSERT INTO spaces VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, state=excluded.state')
          .run(space.id, space.updatedAt, JSON.stringify(space))
      }
    }
  }
}
