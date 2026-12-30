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
  SpaceBacklogItem,
  SpaceCriterion,
  SpaceEvent,
  SpaceEventKind,
  SpaceIterationConfig,
  SpaceParticipant,
  SpaceRules,
  SpaceTrack,
  SpaceTrackAuditor,
  VisualQaReport,
} from './federation-types.ts'

const TRANSIENT_OFFLINE_LOG = '暂时无法核对会话，恢复连接后继续'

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
  sessionTitles?: Record<string, { title: string; updatedAt: number }>
}

const DEFAULT_RULES: SpaceRules = {
  autoReview: true,
  maxReworks: 2,
  checkpointEveryRounds: 5,
  checkpointEveryMinutes: 0,
  syncRequirements: true,
  askOnConflict: true,
}

export function aggregatePhase(phases: AuditState['phase'][]): AuditState['phase'] {
  if (!phases.length) return 'waiting'
  if (phases.includes('asked')) return 'asked'
  if (phases.includes('error')) return 'error'
  if (phases.includes('reworking')) return 'reworking'
  if (phases.includes('reviewing')) return 'reviewing'
  if (phases.every(p => p === 'approved')) return 'approved'
  if (phases.every(p => p === 'paused')) return 'paused'
  return 'waiting'
}

export function reviewPhase(matched: AuditState[], expected: number) {
  const phase = aggregatePhase(matched.map(m => m.phase))
  if (phase !== 'approved') return phase
  if (matched.length !== expected || new Set(matched.map(m => m.auditor)).size !== expected ||
      new Set(matched.map(m => m.deliveryDigest)).size !== 1) return 'reviewing'
  return phase
}

export function collectSpaceParticipants(space: CollaborationSpace): SpaceParticipant[] {
  const map = new Map<string, SpaceParticipant>()
  for (const p of space.participants) map.set(p.sessionRef, p)
  for (const t of space.tracks ?? []) {
    if (!map.has(t.executor.sessionRef)) map.set(t.executor.sessionRef, t.executor)
    for (const a of t.auditors) {
      if (!map.has(a.sessionRef)) {
        map.set(a.sessionRef, {
          sessionRef: a.sessionRef,
          deviceId: a.deviceId,
          deviceName: a.deviceName,
          runtime: a.runtime,
          nativeSessionId: a.nativeSessionId,
          name: a.name,
          role: 'auditor',
          model: a.model,
          nativeUrl: a.nativeUrl,
        })
      }
    }
  }
  if (space.leadRef) {
    const lead = map.get(space.leadRef)
    if (lead) map.set(space.leadRef, { ...lead, role: 'coordinator' })
  }
  return [...map.values()]
}

function iterationConfig(patch: Partial<SpaceIterationConfig>, prev?: SpaceIterationConfig): SpaceIterationConfig {
  const config = { ...prev, ...patch }
  return {
    enabled: Boolean(config.enabled),
    autoDispatchNext: Boolean(config.autoDispatchNext),
    maxIterations: Math.max(0, Math.min(100, Math.floor(config.maxIterations ?? 5))),
    completedIterations: Math.max(0, Math.floor(config.completedIterations ?? 0)),
    previewPort: Math.max(1024, Math.min(65535, Math.floor(config.previewPort ?? 4319))),
    requireVisualQa: config.requireVisualQa ?? true,
    ...(config.protectedNote?.trim() ? { protectedNote: config.protectedNote.trim() } : {}),
  }
}

// A legacy space's settings describe its existing worktrees, never a default for later members.
function readSpace(state: string): CollaborationSpace {
  const space = JSON.parse(state) as CollaborationSpace
  // Old managed spaces predate audit ownership. Every replica must choose the same
  // writer, even when the executor is offline. Never infer an owner from a loose chat.
  if (!space.auditOwnerDeviceId) {
    const exec = space.tracks?.find(t => !t.native && t.auditors.length)?.executor
    if (exec?.deviceId && exec.deviceId !== 'local' && exec.sessionRef.startsWith(exec.deviceId + ':')) {
      space.auditOwnerDeviceId = exec.deviceId
    }
  }
  if (space.iterationConfig) {
    const managed = (space.tracks ?? []).filter(t => !t.native)
    for (const track of managed) track.iterationConfig ??= iterationConfig(space.iterationConfig)
    delete space.iterationConfig
    const qa = space.lastVisualQa
    const matches = qa && managed.filter(track => track.cwd === qa.cwd)
    if (qa && matches?.length === 1) {
      matches[0]!.lastVisualQa ??= qa
      delete space.lastVisualQa
    }
  }
  return space
}

type Membership = NonNullable<CollaborationSpace['nativeMembership']>[number]

function recordMembership(space: CollaborationSpace, track: SpaceTrack, event: SpaceEvent, position = 0, present = true) {
  const sessionRef = track.executor.sessionRef
  const changes = space.nativeMembership ??= []
  const previous = changes.find(m => m.sessionRef === sessionRef)
  const at = Math.max(event.at, (previous?.at ?? 0) + 1)
  const change = { sessionRef, eventId: event.id, at, position, ...(present ? { trackId: track.id } : {}) }
  if (previous) changes.splice(changes.indexOf(previous), 1)
  changes.push(change)
}

function recordRoster(space: CollaborationSpace, trackId: string, event: SpaceEvent, removed: boolean) {
  const previous = space.trackMembership?.find(m => m.trackId === trackId)
  space.trackMembership = (space.trackMembership ?? []).filter(m => m.trackId !== trackId)
  space.trackMembership.push({trackId, at: Math.max(event.at, (previous?.at ?? 0) + 1), eventId: event.id, removed})
}

function keepChats(space: CollaborationSpace, members: SpaceParticipant[], event: SpaceEvent) {
  const known = new Set(collectSpaceParticipants(space).map(p => p.sessionRef))
  const tracks = space.tracks ??= []
  for (const [position, member] of members.entries()) {
    if (known.has(member.sessionRef)) continue
    known.add(member.sessionRef)
    const track: SpaceTrack = {
      id: `track-${randomUUID().slice(0, 8)}`, native: true, name: member.name,
      goal: '', executor: {...member, role:'executor'}, auditors: [], criteria: [], rules: { ...space.rules, autoReview: false },
      phase: 'waiting', round: 0, createdAt: event.at, updatedAt: event.at,
    }
    tracks.push(track)
    recordMembership(space, track, event, position)
  }
}

function clearFormerRoles(space: CollaborationSpace, refs: Set<string>) {
  space.participants = space.participants.filter(p =>
    !refs.has(p.sessionRef) || (p.role !== 'executor' && p.role !== 'auditor'))
}

function releaseBacklog(space: CollaborationSpace, trackId: string) {
  for (const item of space.backlog ?? []) if (item.trackId === trackId) delete item.trackId
}

// Only explicit roster edits supersede newer audit progress, never absence in a legacy snapshot.
function mergeMembership(base: CollaborationSpace, other: CollaborationSpace): CollaborationSpace {
  if (!other.nativeMembership?.length && !other.trackMembership?.length) return base
  const latest = new Map(base.nativeMembership?.map(m => [m.sessionRef, m]))
  const imported = new Set<string>()
  const roster = new Map(base.trackMembership?.map(m => [m.trackId, m]))
  for (const change of other.trackMembership ?? []) {
    const prev = roster.get(change.trackId)
    if (prev && (prev.at > change.at || (prev.at === change.at &&
      (prev.removed !== change.removed ? prev.removed : prev.eventId >= change.eventId)))) continue
    const replacement = other.tracks?.find(t => !t.native && t.id === change.trackId)
    if (!change.removed && !replacement) continue
    roster.set(change.trackId, change)
    imported.add(change.eventId)
    const old = base.tracks?.find(t => t.id === change.trackId)
    const remaining = (base.tracks ?? []).filter(t => t.id !== change.trackId)
    if (replacement && !change.removed) remaining.push(replacement)
    base = { ...base, tracks: remaining, trackMembership: [...roster.values()] }
    if (old) clearFormerRoles(base, new Set([old.executor.sessionRef, ...old.auditors.map(a => a.sessionRef)]))
    if (change.removed) releaseBacklog(base, change.trackId)
  }
  const newer = (a: Membership, b: Membership) => a.at !== b.at ? a.at > b.at :
    Boolean(a.trackId) !== Boolean(b.trackId) ? !a.trackId : a.eventId > b.eventId
  for (const m of other.nativeMembership ?? []) {
    const current = latest.get(m.sessionRef)
    if (current && !newer(m, current)) continue
    latest.set(m.sessionRef, m)
    imported.add(m.eventId)
  }
  if (!imported.size) return base
  const changes = [...latest.values()].sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId) || a.position - b.position)
  const tracks = (base.tracks ?? []).filter(t => !t.native || !latest.has(t.executor.sessionRef))
  const candidates = [...(base.tracks ?? []), ...(other.tracks ?? [])]
  for (const m of changes) {
    if (!m.trackId) continue
    const track = candidates.find(t => t.native && t.id === m.trackId && t.executor.sessionRef === m.sessionRef)
    if (track && !tracks.some(t => t.executor.sessionRef === m.sessionRef)) tracks.push(track)
  }
  const events = base.events.concat(other.events.filter(e => imported.has(e.id) && !base.events.some(b => b.id === e.id)))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).slice(-120)
  const merged = { ...base, tracks, nativeMembership: changes, events }
  if (merged.leadRef && !tracks.some(t => t.executor.sessionRef === merged.leadRef)) delete merged.leadRef
  return merged
}

/** The UI and MCP must send to exactly the same recipients for a given destination. */
export function spaceRecipients(space: CollaborationSpace, target: string): SpaceParticipant[] {
  const members = collectSpaceParticipants(space)
  if (target === 'all') return members
  if (target.startsWith('track:')) {
    const id = target.slice('track:'.length)
    const tracks = space.tracks ?? []
    const exact = tracks.find(t => t.id === id)
    const matches = exact ? [exact] : tracks.filter(t => t.name === id)
    if (matches.length !== 1) throw new Error('任务线不存在或重名，请指定有效的 track_id')
    const t = matches[0]!
    const refs = new Set([t.executor.sessionRef, ...t.auditors.map(a => a.sessionRef)])
    return members.filter(p => refs.has(p.sessionRef))
  }
  const direct = members.find(p => p.sessionRef === target)
  if (direct) return [direct]
  const byRole = members.filter(p => p.role === target)
  if (byRole.length) return byRole
  const named = members.filter(p => p.name === target)
  if (named.length > 1) throw new Error('对话重名，请指定 sessionRef')
  return named
}

/** Durable store for persistent Agent Identities, multi-role Collaboration Spaces, criteria, events, and formal inter-agent messages. */
export class FederationSpaces {
  private readonly db: DatabaseSync

  constructor(stateDir: string, private readonly deviceId?: () => string) {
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
        CREATE TABLE IF NOT EXISTS session_titles (
          session_ref TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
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
      .map(row => readSpace(String(row.state)))
  }

  getSpace(id: string): CollaborationSpace | undefined {
    const row = this.db.prepare('SELECT state FROM spaces WHERE id=?').get(id) as { state?: string } | undefined
    return row?.state ? readSpace(row.state) : undefined
  }

  findSpaceBySession(sessionRef: string): CollaborationSpace | undefined {
    return this.listSpaces().find(s =>
      s.participants.some(p => p.sessionRef === sessionRef) ||
      (s.tracks ?? []).some(t => t.executor.sessionRef === sessionRef || t.auditors.some(a => a.sessionRef === sessionRef)),
    )
  }

  private recomputeSpaceFromTracks(space: CollaborationSpace): void {
    const all = space.tracks ?? []
    const tracks = all.some(t => !t.native) ? all.filter(t => !t.native) : all
    if (!tracks.length) return
    space.phase = aggregatePhase(tracks.map(t => t.phase))
    space.round = tracks.reduce((sum, t) => sum + (t.round || 0), 0)
    const asked = tracks.find(t => t.phase === 'asked' && t.question)
    if (asked) space.question = tracks.length > 1 ? `[${asked.name}] ${asked.question}` : asked.question
    else delete space.question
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
    auditOwnerDeviceId?: string
    id?: string
    name: string
    goal: string
    cwd?: string
    participants: SpaceParticipant[]
    tracks?: Array<{
      native?: boolean
      iterationConfig?: Partial<SpaceIterationConfig>
      id?: string
      name: string
      goal?: string
      cwd?: string
      executor: SpaceParticipant
      auditors: SpaceTrackAuditor[]
      criteria?: string[]
      rules?: Partial<SpaceRules>
    }>
    criteria?: string[]
    rules?: Partial<SpaceRules>
    iterationConfig?: Partial<SpaceIterationConfig>
    backlog?: Array<{ title: string; detail?: string; priority?: SpaceBacklogItem['priority']; trackId?: string }>
  }): CollaborationSpace {
    const now = Date.now()
    const id = input.id ?? `space-${randomUUID().slice(0, 12)}`
    const spaceRules: SpaceRules = { ...DEFAULT_RULES, ...(input.rules ?? {}) }
    const criteria: SpaceCriterion[] = (input.criteria ?? [])
      .map(c => c.trim())
      .filter(Boolean)
      .map(text => ({ id: randomUUID().slice(0, 8), text, status: 'pending' as const, source: '用户创建', updatedAt: now }))
    const backlog: SpaceBacklogItem[] | undefined = input.backlog?.length
      ? input.backlog.filter(b => b.title.trim()).map(b => ({
          id: `item-${randomUUID().slice(0, 8)}`,
          title: b.title.trim(),
          detail: (b.detail ?? '').trim(),
          priority: b.priority ?? 'normal',
          status: 'queued' as const,
          ...(b.trackId ? { trackId: b.trackId } : {}),
          addedBy: '用户',
          createdAt: now,
          updatedAt: now,
        }))
      : undefined
    let tracks: SpaceTrack[] | undefined
    if (input.tracks !== undefined) {
      tracks = input.tracks.map(t => ({
        ...(t.native ? { native: true } : {}),
        ...(!t.native && (t.iterationConfig || input.iterationConfig)
          ? {iterationConfig: iterationConfig(t.iterationConfig ?? input.iterationConfig!)} : {}),
        id: t.id ?? `track-${randomUUID().slice(0, 8)}`,
        name: t.name.trim(),
        goal: (t.goal?.trim() || input.goal.trim()),
        ...(t.cwd?.trim() ? { cwd: t.cwd.trim() } : input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
        executor: { ...t.executor, role: 'executor' },
        auditors: t.auditors,
        criteria: (t.criteria ?? []).map(c => c.trim()).filter(Boolean).map(text => ({
          id: randomUUID().slice(0, 8), text, status: 'pending' as const, source: '用户创建', updatedAt: now,
        })),
        rules: { ...spaceRules, ...t.rules, autoReview: !!t.auditors.length && (t.rules?.autoReview ?? spaceRules.autoReview) },
        phase: 'waiting',
        round: 0,
        createdAt: now,
        updatedAt: now,
      }))
    } else {
      // Auto-materialize a default track when legacy participants contain an executor
      const exec = input.participants.find(p => p.role === 'executor')
      if (exec) {
        const auditors: SpaceTrackAuditor[] = input.participants
          .filter(p => p.role === 'auditor')
          .map(a => ({
            sessionRef: a.sessionRef,
            deviceId: a.deviceId,
            deviceName: a.deviceName,
            runtime: a.runtime,
            nativeSessionId: a.nativeSessionId,
            name: a.name,
            model: a.model,
            nativeUrl: a.nativeUrl,
          }))
        tracks = [{
          ...(input.iterationConfig ? {iterationConfig: iterationConfig(input.iterationConfig)} : {}),
          id: `track-${randomUUID().slice(0, 8)}`,
          name: input.name.trim(),
          goal: input.goal.trim(),
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          executor: exec,
          auditors,
          criteria: [],
          rules: { ...spaceRules, autoReview: auditors.length > 0 && spaceRules.autoReview },
          phase: 'waiting',
          round: 0,
          createdAt: now,
          updatedAt: now,
        }]
      }
    }
    const totalMembers = collectSpaceParticipants({
      id, name: input.name.trim(), goal: input.goal.trim(),
      participants: input.participants, tracks, criteria, rules: spaceRules,
      phase: 'waiting', round: 0, createdAt: now, updatedAt: now, events: [],
    }).length
    const space: CollaborationSpace = {
      ...(input.auditOwnerDeviceId ? { auditOwnerDeviceId: input.auditOwnerDeviceId } : {}),
      id,
      name: input.name.trim(),
      goal: input.goal.trim(),
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      participants: input.participants,
      ...(tracks ? { tracks } : {}),
      ...(backlog ? { backlog } : {}),
      criteria,
      rules: spaceRules,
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
        text: `创建协作空间「${input.name.trim()}」${tracks?.length ? `，共 ${tracks.length} 条任务线` : ''}，${totalMembers} 位参与者`,
      }],
    }
    return this.saveSpace(space)
  }

  updateSpace(id: string, patch: {
    leadRef?: string | null
    shareHistory?: boolean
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
    if (patch.goal !== undefined) space.goal = patch.goal.trim()
    if (patch.shareHistory !== undefined) space.shareHistory = patch.shareHistory
    if (patch.leadRef === null) delete space.leadRef
    else if (patch.leadRef !== undefined) {
      if (!space.tracks?.some(t => t.executor.sessionRef === patch.leadRef)) throw new Error('请从组内对话中指定总负责人')
      if (space.participants.some(p => p.role === 'coordinator')) throw new Error('请先移除原总负责人')
      space.leadRef = patch.leadRef
    }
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

  // ---- Parallel Task Tracks (N x 1:1 or M x 1:N within a Space) ----

  /** Attach in a single snapshot without touching a session, worktree or audit request. */
  addNativeSessions(spaceId: string, members: SpaceParticipant[]): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const tracks = space.tracks ??= []
    const now = Date.now()
    if (tracks.length + members.length > 32) throw new Error('每个空间最多 32 条任务线')
    if (!members.length) return space
    const event: SpaceEvent = {
      id: randomUUID().slice(0, 12), at: now, kind: 'track_added', actor: '用户', role: 'user',
      text: `加入对话：${members.map(p => p.name).join('、')}`,
    }
    keepChats(space, members, event)
    space.events.push(event)
    return this.saveSpace(space)
  }

  /** Break review links without touching the underlying harness, worktree or other tracks. */
  releaseTrack(spaceId: string, trackId: string, auditor?: string, nativeAuditors?: SpaceTrackAuditor[]) {
    const space = this.getSpace(spaceId)
    const track = space?.tracks?.find(t => t.id === trackId)
    if (!space || !track) throw new Error('任务线已变更，请刷新后重试')
    const roster = track.native ? nativeAuditors ?? [] : track.auditors
    const leaving = roster.filter(a => !auditor || a.sessionRef === auditor)
    if ((auditor || track.native) && !leaving.length) throw new Error('审计绑定已变更，请刷新后重试')
    const former: SpaceParticipant[] = leaving.map(({focus: _focus, ...a}) => ({...a, role:'auditor'}))
    const event: SpaceEvent = {
      id: randomUUID().slice(0, 12), at: Date.now(), actor: '用户', role: 'user',
      kind: auditor ? 'track_updated' : 'track_removed',
      text: auditor ? `解除「${track.name}」的审计员「${leaving[0]!.name}」，保留对话` : `拆散任务线「${track.name}」，保留组内对话`,
    }
    if (!track.native) {
      if (!auditor) {
        space.tracks = space.tracks!.filter(t => t !== track)
        former.unshift(track.executor)
        releaseBacklog(space, trackId)
      } else {
        track.auditors = roster.filter(a => a.sessionRef !== auditor)
        if (!track.auditors.length) track.rules.autoReview = false
        delete track.review
        delete track.approvedDigest
        delete track.question
        delete track.questionAuditor
        if (track.phase !== 'paused' || !track.auditors.length) track.phase = 'waiting'
        track.updatedAt = event.at
      }
      clearFormerRoles(space, new Set(former.map(p => p.sessionRef)))
      recordRoster(space, trackId, event, !auditor)
    }
    keepChats(space, former, event)
    this.recomputeSpaceFromTracks(space)
    space.events.push(event)
    return this.saveSpace(space)
  }
  addTrack(
    spaceId: string,
    input: {
      auditOwnerDeviceId?: string
      id?: string
      iterationConfig?: Partial<SpaceIterationConfig>
      name: string
      goal?: string
      cwd?: string
      executor: SpaceParticipant
      auditors: SpaceTrackAuditor[]
      criteria?: string[]
      rules?: Partial<SpaceRules>
    },
  ): { space: CollaborationSpace; track: SpaceTrack } {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const now = Date.now()
    const track: SpaceTrack = {
      ...(input.iterationConfig ? {iterationConfig: iterationConfig(input.iterationConfig)} : {}),
      id: input.id ?? `track-${randomUUID().slice(0, 8)}`,
      name: input.name.trim(),
      goal: input.goal?.trim() || space.goal,
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : space.cwd ? { cwd: space.cwd } : {}),
      executor: { ...input.executor, role: 'executor' },
      auditors: input.auditors,
      criteria: (input.criteria ?? []).map(c => c.trim()).filter(Boolean).map(text => ({
        id: randomUUID().slice(0, 8), text, status: 'pending' as const, source: '用户创建', updatedAt: now,
      })),
      rules: { ...space.rules, ...input.rules, autoReview: !!input.auditors.length && (input.rules?.autoReview ?? space.rules.autoReview) },
      phase: 'waiting',
      round: 0,
      createdAt: now,
      updatedAt: now,
    }
    const refs = new Set([track.executor.sessionRef, ...track.auditors.map(a => a.sessionRef)])
    if (input.auditOwnerDeviceId) space.auditOwnerDeviceId ??= input.auditOwnerDeviceId
    const members = (space.tracks ?? []).filter(t => t.native && refs.has(t.executor.sessionRef))
    space.tracks = [...(space.tracks ?? []).filter(t => !members.includes(t)), track]
    this.recomputeSpaceFromTracks(space)
    const event: SpaceEvent = {
      id: randomUUID().slice(0, 12),
      at: now,
      kind: 'track_added',
      actor: '用户',
      role: 'user',
      text: `新增任务线「${track.name}」（执行：${track.executor.name}，审计：${track.auditors.map(a => a.name).join('、') || '暂无'}）`,
    }
    for (const member of members) recordMembership(space, member, event, 0, false)
    recordRoster(space, track.id, event, false)
    space.events.push(event)
    return { space: this.saveSpace(space), track }
  }

  updateTrack(
    spaceId: string,
    trackId: string,
    patch: {
      review?: SpaceTrack['review']
      iterationConfig?: Partial<SpaceIterationConfig>
      name?: string
      goal?: string
      cwd?: string
      executor?: SpaceParticipant
      auditors?: SpaceTrackAuditor[]
      rules?: Partial<SpaceRules>
      phase?: AuditState['phase']
      round?: number
      cycleStartedAt?: number | null
      lastFindingDigest?: string | null
      consecutiveSameFindings?: number
      question?: string | null
      questionAuditor?: string | null
    },
    event?: Omit<SpaceEvent, 'id' | 'at'>,
  ): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const track = (space.tracks ?? []).find(t => t.id === trackId)
    if (!track) throw new Error('未找到对应的任务线')
    if (patch.iterationConfig) {
      if (track.native) throw new Error('原生对话不能启用自举')
      track.iterationConfig = iterationConfig(patch.iterationConfig, track.iterationConfig)
    }
    if (patch.name !== undefined && patch.name.trim()) track.name = patch.name.trim()
    if (patch.goal !== undefined && patch.goal.trim()) track.goal = patch.goal.trim()
    if (patch.cwd !== undefined) track.cwd = patch.cwd.trim() || undefined
    if (patch.executor) {
      if (space.leadRef === track.executor.sessionRef && patch.executor.sessionRef !== space.leadRef) delete space.leadRef
      track.executor = { ...patch.executor, role: 'executor' }
    }
    if (patch.auditors || patch.executor || patch.goal || patch.rules || patch.review) {
      delete track.review
      delete track.approvedDigest
      if (track.phase === 'approved' || track.phase === 'reviewing') track.phase = 'waiting'
    }
    if (patch.review) track.review = patch.review
    if (patch.auditors) track.auditors = patch.auditors
    if (patch.rules) track.rules = { ...track.rules, ...patch.rules }
    if (!track.auditors.length) track.rules.autoReview = false
    if (patch.phase !== undefined) track.phase = patch.phase
    if (patch.round !== undefined) track.round = patch.round
    if (patch.cycleStartedAt === null) delete track.cycleStartedAt
    else if (patch.cycleStartedAt !== undefined) track.cycleStartedAt = patch.cycleStartedAt
    if (patch.lastFindingDigest === null) delete track.lastFindingDigest
    else if (patch.lastFindingDigest !== undefined) track.lastFindingDigest = patch.lastFindingDigest
    if (patch.consecutiveSameFindings !== undefined) track.consecutiveSameFindings = patch.consecutiveSameFindings
    if (patch.question === null) delete track.question
    else if (patch.question !== undefined) track.question = patch.question
    if (patch.questionAuditor === null) delete track.questionAuditor
    else if (patch.questionAuditor !== undefined) track.questionAuditor = patch.questionAuditor
    track.updatedAt = Date.now()
    this.recomputeSpaceFromTracks(space)
    if (event) {
      const entry = { ...event, id: randomUUID().slice(0, 12), at: Date.now() }
      if (patch.auditors || patch.executor) recordRoster(space, track.id, entry, false)
      space.events.push(entry)
    }
    return this.saveSpace(space)
  }

  removeTrack(spaceId: string, trackId: string): { space: CollaborationSpace; removed?: SpaceTrack } {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const removed = (space.tracks ?? []).find(t => t.id === trackId)
    if (!removed) return { space }
    space.tracks = (space.tracks ?? []).filter(t => t.id !== trackId)
    if (space.leadRef === removed.executor.sessionRef) delete space.leadRef
    if (!space.tracks.length) {
      space.phase = 'waiting'
      space.round = 0
      delete space.question
    }
    this.recomputeSpaceFromTracks(space)
    const event: SpaceEvent = {
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'track_removed',
      actor: '用户',
      role: 'user',
      text: `移除任务线「${removed.name}」`,
    }
    if (removed.native) recordMembership(space, removed, event, 0, false)
    else recordRoster(space, trackId, event, true)
    space.events.push(event)
    return { space: this.saveSpace(space), removed }
  }

  upsertTrackCriterion(
    spaceId: string,
    trackId: string,
    input: { id?: string; text?: string; status?: SpaceCriterion['status']; source: string; actor?: string },
  ): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const track = (space.tracks ?? []).find(t => t.id === trackId)
    if (!track) throw new Error('未找到对应的任务线')
    const now = Date.now()
    const existing = input.id ? track.criteria.find(c => c.id === input.id) : undefined
    if (existing) {
      if (input.text?.trim()) existing.text = input.text.trim()
      if (input.status) existing.status = input.status
      existing.source = input.source
      existing.updatedAt = now
    } else if (input.text?.trim()) {
      track.criteria.push({
        id: randomUUID().slice(0, 8),
        text: input.text.trim(),
        status: input.status ?? 'pending',
        source: input.source,
        updatedAt: now,
      })
    } else {
      throw new Error('验收标准内容不能为空')
    }
    track.updatedAt = now
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: now,
      kind: 'criteria_updated',
      actor: input.actor ?? input.source,
      text: existing
        ? `[${track.name}] 更新验收标准 [${existing.status}]：${existing.text}`
        : `[${track.name}] 新增验收标准：${input.text!.trim()}`,
    })
    return this.saveSpace(space)
  }

  removeTrackCriterion(spaceId: string, trackId: string, criterionId: string, actor = '用户'): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const track = (space.tracks ?? []).find(t => t.id === trackId)
    if (!track) throw new Error('未找到对应的任务线')
    const target = track.criteria.find(c => c.id === criterionId)
    if (!target) return space
    track.criteria = track.criteria.filter(c => c.id !== criterionId)
    track.updatedAt = Date.now()
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'criteria_updated',
      actor,
      role: 'user',
      text: `[${track.name}] 移除验收标准：${target.text}`,
    })
    return this.saveSpace(space)
  }

  // ---- Self-Bootstrap Backlog, Iteration Config & Visual QA ----

  updateIterationConfig(spaceId: string, trackId: string, patch: Partial<SpaceIterationConfig>, cwd?: string): CollaborationSpace {
    return this.updateTrack(spaceId, trackId, { iterationConfig: patch, cwd }, {
      kind: 'track_updated', actor: 'RHarness', role: 'system',
      text: `更新任务线 ${trackId} 的自举配置`,
    })
  }

  recordVisualQa(spaceId: string, report: VisualQaReport, actor = '视觉回归门禁', trackId?: string): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    if (trackId) {
      const track = space.tracks?.find(t => t.id === trackId)
      if (!track || track.native) throw new Error('请选择工程任务线')
      track.lastVisualQa = report
      track.updatedAt = Date.now()
    } else space.lastVisualQa = report
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: report.at,
      kind: 'visual_qa',
      actor,
      role: 'system',
      text: report.markdown,
    })
    return this.saveSpace(space)
  }

  addBacklogItem(
    spaceId: string,
    input: { title: string; detail?: string; priority?: SpaceBacklogItem['priority']; trackId?: string; addedBy?: string },
  ): { space: CollaborationSpace; item: SpaceBacklogItem } {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const title = input.title.trim()
    if (!title) throw new Error('待办标题不能为空')
    const now = Date.now()
    const item: SpaceBacklogItem = {
      id: `item-${randomUUID().slice(0, 8)}`,
      title,
      detail: (input.detail ?? '').trim(),
      priority: input.priority ?? 'normal',
      status: 'queued',
      ...(input.trackId?.trim() ? { trackId: input.trackId.trim() } : {}),
      addedBy: input.addedBy?.trim() || '用户',
      createdAt: now,
      updatedAt: now,
    }
    space.backlog = [...(space.backlog ?? []), item]
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: now,
      kind: 'backlog_updated',
      actor: item.addedBy,
      text: `新增迭代待办 [${item.priority}]：${item.title}`,
    })
    return { space: this.saveSpace(space), item }
  }

  updateBacklogItem(
    spaceId: string,
    itemId: string,
    patch: { title?: string; detail?: string; priority?: SpaceBacklogItem['priority']; status?: SpaceBacklogItem['status']; trackId?: string | null },
    actor = '用户',
  ): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const item = (space.backlog ?? []).find(b => b.id === itemId)
    if (!item) throw new Error('未找到对应的迭代待办')
    if (patch.title !== undefined && patch.title.trim()) item.title = patch.title.trim()
    if (patch.detail !== undefined) item.detail = patch.detail.trim()
    if (patch.priority !== undefined) item.priority = patch.priority
    if (patch.status !== undefined) item.status = patch.status
    if (patch.trackId === null) delete item.trackId
    else if (patch.trackId !== undefined) item.trackId = patch.trackId.trim() || undefined
    item.updatedAt = Date.now()
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: item.updatedAt,
      kind: 'backlog_updated',
      actor,
      text: `更新迭代待办 [${item.status}]：${item.title}`,
    })
    return this.saveSpace(space)
  }

  removeBacklogItem(spaceId: string, itemId: string, actor = '用户'): CollaborationSpace {
    const space = this.getSpace(spaceId)
    if (!space) throw new Error('未找到对应的协作空间')
    const target = (space.backlog ?? []).find(b => b.id === itemId)
    if (!target) return space
    space.backlog = (space.backlog ?? []).filter(b => b.id !== itemId)
    space.events.push({
      id: randomUUID().slice(0, 12),
      at: Date.now(),
      kind: 'backlog_updated',
      actor,
      text: `移除迭代待办：${target.title}`,
    })
    return this.saveSpace(space)
  }

  pickNextBacklogItem(spaceId: string, trackId?: string): SpaceBacklogItem | undefined {
    const space = this.getSpace(spaceId)
    if (!space?.backlog?.length) return undefined
    const priorityRank = { high: 0, normal: 1, low: 2 } as const
    const candidates = space.backlog
      .filter(b => b.status === 'queued' && (!trackId || !b.trackId || b.trackId === trackId))
      .sort((a, b) => {
        const trackMatchA = trackId && a.trackId === trackId ? 0 : 1
        const trackMatchB = trackId && b.trackId === trackId ? 0 : 1
        return trackMatchA - trackMatchB || priorityRank[a.priority] - priorityRank[b.priority] || a.createdAt - b.createdAt
      })
    return candidates[0]
  }

  /** Keep every Space's tracks and aggregate phase/round/question in sync with live AuditState bindings.
   *  Returns tracks that newly transitioned to 'approved' so the iteration driver can advance automatically. */
  syncAuditStates(bindings: AuditState[]): Array<{ spaceId: string; trackId: string }> {
    const newlyApproved: Array<{ spaceId: string; trackId: string }> = []
    const byPair = new Map<string, AuditState>()
    for (const b of bindings) byPair.set(`${b.executor}\0${b.auditor}`, b)

    for (const space of this.listSpaces()) {
      if (space.auditOwnerDeviceId && this.deviceId && space.auditOwnerDeviceId !== this.deviceId()) continue
      let dirty = false
      const tracks = space.tracks
      if (tracks && tracks.length) {
        if (space.phase === 'paused') continue
        for (const track of tracks) {
          if (track.native || track.phase === 'paused') continue
          const matched = track.auditors
            .map(a => byPair.get(`${track.executor.sessionRef}\0${a.sessionRef}`))
            .filter((x): x is AuditState => Boolean(x))
          if (!matched.length) continue
          const prevPhase = track.phase
          if (track.review) {
            // Idle bindings must not overwrite an explicit MCP ballot on the next watch tick.
            if (!matched.some(m => m.deliveryDigest && !track.review!.baseline.includes(m.deliveryDigest))) continue
            delete track.review
            dirty = true
          }
          const nextPhase = reviewPhase(matched, track.auditors.length)
          const approvedDigest = nextPhase === 'approved' ? matched[0]?.deliveryDigest : undefined
          const nextRound = matched.reduce((max, m) => Math.max(max, m.round), 0)
          const asked = matched.find(m => m.phase === 'asked' && m.question)
          const nextQ = asked?.question
          const nextQA = asked?.auditor
          if (
            track.phase !== nextPhase ||
            track.approvedDigest !== approvedDigest ||
            track.round !== nextRound ||
            track.question !== nextQ ||
            track.questionAuditor !== nextQA
          ) {
            track.phase = nextPhase
            track.approvedDigest = approvedDigest
            track.round = nextRound
            if (nextQ) track.question = nextQ
            else delete track.question
            if (nextQA) track.questionAuditor = nextQA
            else delete track.questionAuditor
            track.updatedAt = Date.now()
            dirty = true
            if (prevPhase !== 'approved' && nextPhase === 'approved') {
              newlyApproved.push({ spaceId: space.id, trackId: track.id })
            }
            const latestLog = nextPhase === 'approved' && matched.length > 1
              ? `会签通过（${matched.length}/${track.auditors.length}）\n` + matched.map((m, i) =>
                  `${track.auditors[i]!.name}：${m.approvalText ?? '通过'}`).join('\n')
              : matched
              .map(m => m.log.at(-1))
              .filter((x): x is { at: number; text: string } => Boolean(x))
              .sort((a, b) => b.at - a.at)[0]?.text
            const recent = space.events.slice(-3)
            const skipTransient = latestLog === TRANSIENT_OFFLINE_LOG
            const skipRedundantPause = latestLog === '已暂停审计' && recent.some(e => e.text.includes('已暂停任务线') || e.text.includes('已暂停协作空间'))
            const labeled = latestLog && !skipTransient && !skipRedundantPause
              ? (tracks.length > 1 ? `[${track.name}] ${latestLog}` : latestLog)
              : undefined
            if (labeled && !recent.some(e => e.text === labeled)) {
              const kind: SpaceEventKind =
                nextPhase === 'approved' ? 'approved' :
                nextPhase === 'asked' ? 'question_asked' :
                nextPhase === 'reworking' ? 'rework_requested' :
                nextPhase === 'reviewing' ? 'review_started' :
                nextPhase === 'error' ? 'error' : 'status_changed'
              space.events.push({ id: randomUUID().slice(0, 12), at: Date.now(), kind, actor: 'RHarness', role: 'system', text: labeled })
            }
          }
        }
        if (dirty) {
          this.recomputeSpaceFromTracks(space)
          this.saveSpace(space)
        }
      } else {
        if (space.phase === 'paused') continue
        const exec = space.participants.find(p => p.role === 'executor')
        const auditors = space.participants.filter(p => p.role === 'auditor')
        if (!exec || !auditors.length) continue
        const matched = auditors
          .map(a => byPair.get(`${exec.sessionRef}\0${a.sessionRef}`))
          .filter((x): x is AuditState => Boolean(x))
        if (!matched.length) continue
        const nextPhase = reviewPhase(matched, auditors.length)
        const nextRound = matched.reduce((max, m) => Math.max(max, m.round), 0)
        const nextQ = matched.find(m => m.phase === 'asked' && m.question)?.question
        if (space.phase !== nextPhase || space.round !== nextRound || space.question !== nextQ) {
          space.phase = nextPhase
          space.round = nextRound
          if (nextQ) space.question = nextQ
          else delete space.question
          const latestLog = matched
            .map(m => m.log.at(-1))
            .filter((x): x is { at: number; text: string } => Boolean(x))
            .sort((a, b) => b.at - a.at)[0]?.text
          const recent = space.events.slice(-3)
          const skipTransient = latestLog === TRANSIENT_OFFLINE_LOG
          const skipRedundantPause = latestLog === '已暂停审计' && recent.some(e => e.text.includes('已暂停协作空间') || e.text.includes('已暂停任务线'))
          if (latestLog && !skipTransient && !skipRedundantPause && !recent.some(e => e.text === latestLog)) {
            const kind: SpaceEventKind =
              nextPhase === 'approved' ? 'approved' :
              nextPhase === 'asked' ? 'question_asked' :
              nextPhase === 'reworking' ? 'rework_requested' :
              nextPhase === 'reviewing' ? 'review_started' :
              nextPhase === 'error' ? 'error' : 'status_changed'
            space.events.push({ id: randomUUID().slice(0, 12), at: Date.now(), kind, actor: 'RHarness', role: 'system', text: latestLog })
          }
          this.saveSpace(space)
        }
      }
    }
    return newlyApproved
  }

  /** Backward-compatible single-binding sync helper. */
  syncAuditState(binding: AuditState): void {
    this.syncAuditStates([binding])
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

  // ---- Native Session Title Overrides ----

  getSessionTitle(sessionRef: string): { title: string; updatedAt: number } | undefined {
    const row = this.db
      .prepare('SELECT title, updated_at FROM session_titles WHERE session_ref=?')
      .get(sessionRef) as { title?: string; updated_at?: number } | undefined
    if (!row?.title || typeof row.updated_at !== 'number') return undefined
    return { title: row.title, updatedAt: row.updated_at }
  }

  listSessionTitles(): Record<string, { title: string; updatedAt: number }> {
    const out: Record<string, { title: string; updatedAt: number }> = {}
    for (const row of this.db.prepare('SELECT session_ref, title, updated_at FROM session_titles').all() as Array<{ session_ref: string; title: string; updated_at: number }>) {
      out[row.session_ref] = { title: row.title, updatedAt: row.updated_at }
    }
    return out
  }

  dismissEmptySession(sessionRef: string): void {
    const now = Date.now()
    this.db.prepare('INSERT INTO tombstones VALUES (?,?) ON CONFLICT(key) DO UPDATE SET deleted_at=excluded.deleted_at')
      .run(`dismissed:${sessionRef}`, now)
    this.db.prepare('DELETE FROM session_titles WHERE session_ref=?').run(sessionRef)
  }

  listDismissedSessions(): Set<string> {
    const out = new Set<string>()
    for (const row of this.db.prepare("SELECT key FROM tombstones WHERE key LIKE 'dismissed:%'").all() as Array<{ key: string }>) {
      out.add(row.key.slice('dismissed:'.length))
    }
    return out
  }

  setSessionTitle(sessionRef: string, rawTitle: string): { title: string; updatedAt: number } | undefined {
    const title = rawTitle.trim()
    const now = Date.now()
    if (!title) {
      this.db.prepare('DELETE FROM session_titles WHERE session_ref=?').run(sessionRef)
      this.db.prepare('INSERT INTO tombstones VALUES (?,?) ON CONFLICT(key) DO UPDATE SET deleted_at=excluded.deleted_at')
        .run(`title:${sessionRef}`, now)
      return undefined
    }
    this.db.prepare('INSERT INTO session_titles VALUES (?,?,?) ON CONFLICT(session_ref) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at')
      .run(sessionRef, title, now)
    this.db.prepare('DELETE FROM tombstones WHERE key=?').run(`title:${sessionRef}`)
    return { title, updatedAt: now }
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
      sessionTitles: this.listSessionTitles(),
    }
  }

  mergeSnapshot(incoming: SpacesSyncSnapshot): string[] {
    const updatedSpaceIds: string[] = []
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
        } else if (key.startsWith('title:')) {
          const ref = key.slice('title:'.length)
          const existing = this.getSessionTitle(ref)
          if (existing && existing.updatedAt <= at) this.db.prepare('DELETE FROM session_titles WHERE session_ref=?').run(ref)
        }
      }
    }
    for (const [ref, entry] of Object.entries(incoming.sessionTitles ?? {})) {
      if (!entry?.title || typeof entry.updatedAt !== 'number') continue
      const tomb = localTombstones.get(`title:${ref}`) ?? 0
      if (entry.updatedAt <= tomb) continue
      const existing = this.getSessionTitle(ref)
      if (!existing || entry.updatedAt > existing.updatedAt) {
        this.db.prepare('INSERT INTO session_titles VALUES (?,?,?) ON CONFLICT(session_ref) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at')
          .run(ref, entry.title, entry.updatedAt)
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
      const merged = !existing ? space : space.updatedAt > existing.updatedAt
        ? mergeMembership(space, existing) : mergeMembership(existing, space)
      if (merged === existing) continue
      if (merged.trackMembership?.length) this.recomputeSpaceFromTracks(merged)
      // A merge is not a local edit. Keep the chosen revision to avoid a sync loop.
      this.db.prepare('INSERT INTO spaces VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, state=excluded.state')
        .run(merged.id, merged.updatedAt, JSON.stringify(merged))
      updatedSpaceIds.push(merged.id)
    }
    return updatedSpaceIds
  }
}
