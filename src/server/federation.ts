import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { DeviceIdentityRecord, GroupClaim } from '../app/device-group.ts'
import { sameOrigin } from '../app/http.ts'
import { FederationAudit } from '../app/federation-audit.ts'
import { createDeviceDirectory, listDeviceDirectories, type DirectoryListing } from '../app/federation-fs.ts'
import {
  callFederationPeer,
  FederationPeerReceiver,
  type FederationPeerExecutor,
} from '../app/federation-peer.ts'
import { LocalRuntimeRegistry } from '../app/federation-registry.ts'
import { FederationSpaces, type SpacesSyncSnapshot } from '../app/federation-spaces.ts'
import {
  decodeSessionRef,
  encodeSessionRef,
  type AgentRole,
  type CollaborationSpace,
  type NativeCreation,
  type NativeDeviceInfo,
  type NativeIndex,
  type NativeModel,
  type NativeSession,
  type NativeView,
  type RuntimeId,
  type RuntimeStatus,
  type SessionConnector,
  type SpaceParticipant,
} from '../app/federation-types.ts'
import { FederationMcpServer } from './federation-mcp.ts'

const sessionRefSchema = z.string().trim().min(1).max(260)
const label = z.string().trim().min(1).max(250)
const runtimeSchema = z.enum(['dsh', 'codex', 'antigravity', 'claude', 'chatgpt'])
const roleSchema = z.enum(['executor', 'auditor', 'designer', 'advisor', 'coordinator', 'assistant'])
const creation = z.object({
  title: label.optional(),
  cwd: z.string().trim().min(1).max(4096).optional(),
  provider: label.optional(),
  model: label.optional(),
  effort: label.optional(),
  runtime: runtimeSchema.optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
  approvalPolicy: z.enum(['untrusted', 'on-failure', 'on-request', 'never']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']).optional(),
  systemPrompt: z.string().trim().min(1).max(8000).optional(),
}).strict()
const message = z.object({
  id: sessionRefSchema,
  text: z.string().trim().min(1).max(100000),
  requestId: z.uuid(),
  mode: z.enum(['steer', 'queue']),
}).strict()
const binding = z.object({
  executor: sessionRefSchema,
  auditor: sessionRefSchema,
  prompt: z.string().trim().max(12000),
  auto: z.boolean(),
  maxReworks: z.int().min(0).max(999),
  unlimitedReworks: z.boolean().optional(),
  maxDurationMinutes: z.number().int().min(0).max(1440).optional(),
  maxNoProgressRounds: z.number().int().min(0).max(20).optional(),
  stopCondition: z.string().trim().max(2000).optional(),
}).strict()
const auditAction = z.object({
  executor: sessionRefSchema,
  action: z.enum(['submit', 'pause', 'resume', 'unbind', 'answer']),
  text: z.string().trim().max(12000).optional(),
}).strict()
const agentUpsertSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  role: roleSchema,
  sessionRef: sessionRefSchema,
  notes: z.string().trim().max(2000).optional(),
}).strict()
const participantInputSchema = z.object({
  sessionRef: sessionRefSchema,
  role: roleSchema,
  name: z.string().trim().min(1).max(120).optional(),
}).strict()
const spaceRulesSchema = z.object({
  autoReview: z.boolean().optional(),
  maxReworks: z.int().min(0).max(999).optional(),
  unlimitedReworks: z.boolean().optional(),
  maxDurationMinutes: z.number().int().min(0).max(1440).optional(),
  maxNoProgressRounds: z.number().int().min(0).max(20).optional(),
  stopCondition: z.string().trim().max(2000).optional(),
  syncRequirements: z.boolean().optional(),
  askOnConflict: z.boolean().optional(),
})
const spaceCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(8000),
  cwd: z.string().trim().max(4096).optional(),
  participants: z.array(participantInputSchema).min(1).max(16),
  criteria: z.array(z.string().trim().min(1).max(1000)).max(32).optional(),
  rules: spaceRulesSchema.optional(),
}).strict()
const spaceActionSchema = z.object({
  spaceId: z.string().trim().min(1).max(128),
  action: z.enum([
    'relay',
    'consult_role',
    'add_criterion',
    'update_criterion',
    'remove_criterion',
    'add_participant',
    'remove_participant',
    'update_rules',
    'submit',
    'answer',
    'pause',
    'resume',
    'delete',
  ]),
  target: z.string().trim().max(260).optional(),
  text: z.string().trim().max(20000).optional(),
  criterionId: z.string().trim().max(64).optional(),
  status: z.enum(['pending', 'met', 'waived']).optional(),
  role: roleSchema.optional(),
  sessionRef: sessionRefSchema.optional(),
  name: z.string().trim().max(120).optional(),
  rules: spaceRulesSchema.optional(),
}).strict()
const chatgptConfigSchema = z.object({
  action: z.enum(['configure', 'register', 'remove']),
  apiToken: z.string().max(1024).optional(),
  apiBase: z.string().max(512).optional(),
  id: z.string().trim().max(128).optional(),
  name: z.string().trim().max(120).optional(),
  workspaceAgentId: z.string().trim().max(256).optional(),
  conversationKey: z.string().trim().max(256).optional(),
  conversationUrl: z.string().trim().max(1024).optional(),
  notes: z.string().trim().max(2000).optional(),
}).strict()

// Evaluate BEFORE the standalone LAN handler normalizes the Host and Origin headers.
export function nativeOperator(req: IncomingMessage, port: number) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && sameOrigin(req, port) &&
    !Object.keys(req.headers).some(h => h === 'forwarded' || h.startsWith('x-forwarded-') || h === 'x-real-ip')
}

/** One-time proof from an authenticated DSH owner. Pairing never transports DSH cookies. */
export class NativeBrowserSessions {
  private readonly sessions = new Map<string, number>()
  constructor(private readonly dsh: { location(): Promise<{ url: string }>; redeem(code: string): Promise<{ ok: boolean }> }) {}
  async admit(req: IncomingMessage, res: ServerResponse, op: string, data: unknown) {
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)rh_native=([a-f0-9]{64})(?:;|$)/)?.[1]
    const path = 'HttpOnly; SameSite=Strict; Path=/orchestrator/standalone/federation/'
    for (const [key, until] of this.sessions) if (until <= Date.now()) this.sessions.delete(key)
    if (req.method === 'POST' && op === 'pair') {
      const { code } = z.object({ code: z.string().trim().toLowerCase().regex(/^[0-9a-f]{16}$/) }).strict().parse(data)
      if (!(await this.dsh.redeem(code)).ok) throw new Error('配对码无效或已过期，请重新获取')
      const token = randomBytes(32).toString('hex')
      this.sessions.set(token, Date.now() + 86400000)
      res.setHeader('Set-Cookie', `rh_native=${token}; Max-Age=86400; ${path}`)
      return { ok: true }
    }
    if (!cookie || !this.sessions.has(cookie)) {
      if (op === 'index' && req.method === 'GET') return { ...await this.dsh.location(), pairing: true, sessions: [], bindings: [] }
      throw new Error('请先配对本机 DSH')
    }
    if (req.method === 'POST' && op === 'unpair') {
      this.sessions.delete(cookie)
      res.setHeader('Set-Cookie', `rh_native=; Max-Age=0; ${path}`)
      return { ok: true }
    }
    return undefined
  }
}

export interface FederationPeerContext {
  identity: () => DeviceIdentityRecord
  members: () => GroupClaim[]
  endpoints: (member: GroupClaim) => string[]
  baseUrl: () => string
}

export interface FederationOptions {
  stateDir: string
  connector?: SessionConnector
  registry?: LocalRuntimeRegistry
  peers?: FederationPeerContext
}

/**
 * First-class Cordis service & coordinator for cross-runtime, cross-device native Agent Federation.
 * Lifetime is independent of open browser tabs.
 */
export class Federation {
  readonly registry?: LocalRuntimeRegistry
  readonly spaces: FederationSpaces
  readonly mcp: FederationMcpServer
  private readonly audit: FederationAudit
  private readonly peerReceiver = new FederationPeerReceiver()
  private readonly workingEndpoints = new Map<string, string>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly heartbeat: ReturnType<typeof setInterval>
  private readonly syncTimer?: ReturnType<typeof setInterval>
  private readonly legacyConnector?: SessionConnector
  private readonly peers?: FederationPeerContext
  private renewal: Promise<void> = Promise.resolve()
  private pending?: Promise<void>
  private syncing?: Promise<void>
  private watching = ''
  private refreshedAt = 0
  private closing = false
  private readonly shutdownAbort = new AbortController()
  private lastKnownSessions = new Map<string, NativeSession>()
  private localIndexCache?: { data: { url: string; runtimes: RuntimeStatus[]; sessions: NativeSession[] }; at: number }
  private localIndexInFlight?: Promise<{ url: string; runtimes: RuntimeStatus[]; sessions: NativeSession[] }>
  private peerIndexCache = new Map<string, { online: boolean; runtimes: RuntimeStatus[]; sessions: NativeSession[]; at: number }>()
  private peerIndexInFlight = new Map<string, Promise<void>>()

  constructor(dirOrOptions: string | FederationOptions, legacyConnector?: SessionConnector) {
    const opts: FederationOptions = typeof dirOrOptions === 'string'
      ? { stateDir: dirOrOptions, connector: legacyConnector }
      : dirOrOptions
    this.peers = opts.peers
    this.legacyConnector = opts.connector
    this.registry = opts.registry ?? (opts.connector ? undefined : new LocalRuntimeRegistry(opts.stateDir, () => this.localDevice()))
    this.spaces = new FederationSpaces(opts.stateDir)

    const auditIo = {
      view: (ref: string) => this.viewSession(ref),
      send: (ref: string, text: string, requestId: string) => this.sendSession(ref, text, requestId, 'queue'),
    }
    this.audit = new FederationAudit(opts.stateDir, auditIo)
    this.mcp = new FederationMcpServer(opts.stateDir, {
      spaces: this.spaces,
      viewSession: ref => this.viewSession(ref),
      sendToSession: (ref, text, requestId, mode) => this.sendSession(ref, text, requestId, mode),
      submitSpaceDelivery: (spaceId, summary, actor) => this.submitSpaceDelivery(spaceId, summary, actor),
      submitSpaceVerdict: (spaceId, decision, text, actor) => this.submitSpaceVerdict(spaceId, decision, text, actor),
      getEvidence: spaceId => this.getSpaceEvidence(spaceId),
    })

    this.timer = setInterval(() => this.schedule(), 2000)
    this.heartbeat = setInterval(() => { void this.updateWatch().catch(() => {}) }, 10000)
    this.timer.unref()
    this.heartbeat.unref()
    if (this.peers) {
      this.syncTimer = setInterval(() => this.schedulePeerSync(), 12000)
      this.syncTimer.unref()
      this.schedulePeerSync()
    }
    void this.updateWatch().catch(() => {})
    this.schedule()
  }

  private localDevice(): { deviceId: string; deviceName: string } {
    if (this.peers) {
      const id = this.peers.identity()
      return { deviceId: id.deviceId, deviceName: id.deviceName }
    }
    return { deviceId: 'local', deviceName: '本机' }
  }

  private resolveTarget(ref: string): { local: boolean; deviceId: string; runtime: RuntimeId; nativeId: string; peer?: GroupClaim } {
    const self = this.localDevice()
    const decoded = decodeSessionRef(ref, self.deviceId, 'dsh')
    if (!decoded) throw new Error('无效的会话标识')
    if (decoded.deviceId === self.deviceId || !this.peers) {
      return { local: true, deviceId: self.deviceId, runtime: decoded.runtime, nativeId: decoded.nativeSessionId }
    }
    const peer = this.peers.members().find(m => m.deviceId === decoded.deviceId)
    if (!peer) throw new Error(`未找到所属设备：${decoded.deviceId.slice(0, 8)}`)
    return { local: false, deviceId: peer.deviceId, runtime: decoded.runtime, nativeId: decoded.nativeSessionId, peer }
  }

  private endpointsFor(peer: GroupClaim): string[] {
    if (!this.peers) return []
    const eps = [...this.peers.endpoints(peer)]
    const working = this.workingEndpoints.get(peer.deviceId)
    if (working && eps.includes(working)) eps.unshift(working)
    return eps
  }

  private async viewSession(ref: string): Promise<NativeView> {
    if (this.legacyConnector) return this.legacyConnector.view(ref)
    const target = this.resolveTarget(ref)
    if (target.local) {
      const view = await this.registry!.view(target.runtime, target.nativeId)
      return { ...view, id: encodeSessionRef(target.deviceId, target.runtime, view.nativeSessionId ?? target.nativeId) }
    }
    const raw = await callFederationPeer<NativeView>(
      this.peers!.identity(),
      target.peer!,
      this.endpointsFor(target.peer!),
      { kind: 'view', runtime: target.runtime, id: target.nativeId },
      undefined,
      ep => this.workingEndpoints.set(target.peer!.deviceId, ep),
    )
    return {
      ...raw,
      id: encodeSessionRef(target.deviceId, target.runtime, raw.nativeSessionId ?? target.nativeId),
      deviceId: target.deviceId,
      deviceName: target.peer!.deviceName,
      runtime: target.runtime,
    }
  }

  private async sendSession(ref: string, text: string, requestId: string, mode: 'steer' | 'queue' = 'queue'): Promise<void> {
    if (this.legacyConnector) return this.legacyConnector.send(ref, text, requestId, mode)
    const target = this.resolveTarget(ref)
    if (target.local) {
      await this.registry!.send(target.runtime, target.nativeId, text, requestId, mode)
      return
    }
    await callFederationPeer(
      this.peers!.identity(),
      target.peer!,
      this.endpointsFor(target.peer!),
      { kind: 'send', runtime: target.runtime, id: target.nativeId, text, requestId, mode },
      undefined,
      ep => this.workingEndpoints.set(target.peer!.deviceId, ep),
    )
  }

  private async cancelSession(ref: string): Promise<void> {
    if (this.legacyConnector) return this.legacyConnector.cancel(ref)
    const target = this.resolveTarget(ref)
    if (target.local) {
      await this.registry!.cancel(target.runtime, target.nativeId)
      return
    }
    await callFederationPeer(
      this.peers!.identity(),
      target.peer!,
      this.endpointsFor(target.peer!),
      { kind: 'cancel', runtime: target.runtime, id: target.nativeId },
      undefined,
      ep => this.workingEndpoints.set(target.peer!.deviceId, ep),
    )
  }

  private async createSession(opts: NativeCreation): Promise<{ id: string }> {
    if (this.legacyConnector) return this.legacyConnector.create(opts)
    const self = this.localDevice()
    const runtime: RuntimeId = opts.runtime ?? 'dsh'
    const deviceId = opts.deviceId || self.deviceId
    const cleanOpts: NativeCreation = {
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(opts.approvalPolicy ? { approvalPolicy: opts.approvalPolicy } : {}),
      ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
      ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    }
    if (deviceId === self.deviceId || !this.peers) {
      const created = await this.registry!.create(runtime, cleanOpts)
      this.localIndexCache = undefined
      return created
    }
    const peer = this.peers.members().find(m => m.deviceId === deviceId)
    if (!peer) throw new Error('目标设备不存在或未配对')
    const created = await callFederationPeer<{ id: string }>(
      this.peers.identity(),
      peer,
      this.endpointsFor(peer),
      { kind: 'create', runtime, options: cleanOpts },
      undefined,
      ep => this.workingEndpoints.set(peer.deviceId, ep),
    )
    this.peerIndexCache.delete(peer.deviceId)
    const decoded = decodeSessionRef(created.id, peer.deviceId, runtime)
    return { id: encodeSessionRef(peer.deviceId, runtime, decoded?.nativeSessionId ?? created.id) }
  }

  private updateWatch() {
    const next = this.renewal.then(() => this.lease())
    this.renewal = next.catch(() => { this.refreshedAt = 0 })
    return next
  }

  private async lease() {
    const activeExecutors = this.audit.list().filter(b => b.auto && b.phase !== 'paused').map(b => b.executor)
    const nextKey = activeExecutors.join(',')
    if (nextKey === this.watching && (!nextKey || Date.now() - this.refreshedAt < 10000)) return
    if (this.legacyConnector) {
      await this.legacyConnector.watch(activeExecutors)
    } else if (this.registry) {
      const self = this.localDevice()
      const localByRuntime = new Map<RuntimeId, string[]>()
      const remoteByPeer = new Map<string, Map<RuntimeId, string[]>>()
      for (const ref of activeExecutors) {
        const d = decodeSessionRef(ref, self.deviceId, 'dsh')
        if (!d) continue
        if (d.deviceId === self.deviceId) {
          localByRuntime.set(d.runtime, [...(localByRuntime.get(d.runtime) ?? []), d.nativeSessionId])
        } else {
          const map = remoteByPeer.get(d.deviceId) ?? new Map<RuntimeId, string[]>()
          map.set(d.runtime, [...(map.get(d.runtime) ?? []), d.nativeSessionId])
          remoteByPeer.set(d.deviceId, map)
        }
      }
      await this.registry.watch(localByRuntime)
      if (this.peers) {
        for (const peer of this.peers.members()) {
          const map = remoteByPeer.get(peer.deviceId)
          if (!map) continue
          for (const [rt, ids] of map) {
            await callFederationPeer(
              this.peers.identity(),
              peer,
              this.endpointsFor(peer),
              { kind: 'watch', runtime: rt, ids },
              undefined,
              ep => this.workingEndpoints.set(peer.deviceId, ep),
            ).catch(() => {})
          }
        }
      }
    }
    this.watching = nextKey
    this.refreshedAt = Date.now()
  }

  private schedule() {
    if (this.pending || this.closing) return
    this.pending = this.audit.tick()
      .then(() => {
        for (const b of this.audit.list()) this.spaces.syncAuditState(b)
      })
      .catch(e => console.warn('RHarness review tick:', e instanceof Error ? e.message : String(e)))
      .finally(() => { this.pending = undefined })
  }

  private schedulePeerSync() {
    if (this.syncing || this.closing || !this.peers) return
    this.syncing = (async () => {
      const snapshot = this.spaces.exportSnapshot()
      for (const peer of this.peers!.members()) {
        if (this.closing) return
        try {
          const remote = await callFederationPeer<SpacesSyncSnapshot>(
            this.peers!.identity(),
            peer,
            this.endpointsFor(peer),
            { kind: 'spaces_sync', snapshot },
            undefined,
            ep => this.workingEndpoints.set(peer.deviceId, ep),
          )
          if (remote) this.spaces.mergeSnapshot(remote)
        } catch {}
      }
    })().finally(() => { this.syncing = undefined })
  }

  private peerExecutor(): FederationPeerExecutor {
    return {
      index: () => this.fetchLocalIndex(),
      models: runtime => this.registry!.models(runtime),
      view: (runtime, id) => this.registry!.view(runtime, id),
      create: (runtime, options) => this.registry!.create(runtime, options),
      send: (runtime, id, text, requestId, mode) => this.registry!.send(runtime, id, text, requestId, mode),
      cancel: (runtime, id) => this.registry!.cancel(runtime, id),
      watch: (runtime, ids) => this.registry!.adapter(runtime).watch(ids),
      syncSpaces: incoming => {
        this.spaces.mergeSnapshot(incoming)
        return this.spaces.exportSnapshot()
      },
      fsList: async (dirPath, showHidden) => {
        const self = this.localDevice()
        const knownCwds = [...this.lastKnownSessions.values()]
          .filter(s => s.deviceId === self.deviceId && s.cwd)
          .map(s => s.cwd!)
        return listDeviceDirectories(dirPath, { showHidden, extraQuickPaths: knownCwds })
      },
      fsMkdir: async (parent, name) => createDeviceDirectory(parent, name),
    }
  }

  receivePeer(envelope: Record<string, unknown>) {
    if (!this.peers || !this.registry) return Promise.resolve(undefined)
    return this.peerReceiver.receive(this.peers.identity(), this.peers.members(), this.peerExecutor(), envelope)
  }

  private fetchLocalIndex(force = false): Promise<{ url: string; runtimes: RuntimeStatus[]; sessions: NativeSession[] }> {
    const now = Date.now()
    if (!force && this.localIndexCache) {
      if (now - this.localIndexCache.at < 5000) {
        return Promise.resolve(this.localIndexCache.data)
      }
      // Stale-while-revalidate: return warm snapshot immediately and refresh in background.
      if (!this.localIndexInFlight) {
        const bg = this.registry!.index()
          .then(data => { this.localIndexCache = { data, at: Date.now() }; return data })
          .catch(() => this.localIndexCache!.data)
          .finally(() => { if (this.localIndexInFlight === bg) this.localIndexInFlight = undefined })
        this.localIndexInFlight = bg
      }
      return Promise.resolve(this.localIndexCache.data)
    }
    if (this.localIndexInFlight) return this.localIndexInFlight
    const promise = this.registry!.index()
      .then(data => {
        this.localIndexCache = { data, at: Date.now() }
        return data
      })
      .finally(() => {
        if (this.localIndexInFlight === promise) this.localIndexInFlight = undefined
      })
    this.localIndexInFlight = promise
    return promise
  }

  private refreshPeerIndex(peer: GroupClaim): Promise<void> {
    const existing = this.peerIndexInFlight.get(peer.deviceId)
    if (existing) return existing
    const promise = (async () => {
      try {
        const remote = await callFederationPeer<{ url: string; runtimes: RuntimeStatus[]; sessions: NativeSession[] }>(
          this.peers!.identity(),
          peer,
          this.endpointsFor(peer),
          { kind: 'index' },
          this.shutdownAbort.signal,
          ep => this.workingEndpoints.set(peer.deviceId, ep),
        )
        const runtimes: RuntimeStatus[] = (remote.runtimes ?? []).map(rt => ({
          ...rt,
          deviceId: peer.deviceId,
          deviceName: peer.deviceName,
        }))
        const sessions: NativeSession[] = (remote.sessions ?? []).map(s => {
          const decoded = decodeSessionRef(s.id, peer.deviceId, s.runtime ?? 'dsh')
          const nativeId = s.nativeSessionId ?? decoded?.nativeSessionId ?? s.id
          const rt = s.runtime ?? decoded?.runtime ?? 'dsh'
          return {
            ...s,
            id: encodeSessionRef(peer.deviceId, rt, nativeId),
            nativeSessionId: nativeId,
            runtime: rt,
            deviceId: peer.deviceId,
            deviceName: peer.deviceName,
          }
        })
        this.peerIndexCache.set(peer.deviceId, { online: true, runtimes, sessions, at: Date.now() })
      } catch {
        const prev = this.peerIndexCache.get(peer.deviceId)
        this.peerIndexCache.set(peer.deviceId, {
          online: false,
          runtimes: prev?.runtimes ?? [],
          sessions: prev?.sessions ?? [],
          at: Date.now(),
        })
      }
    })().finally(() => {
      if (this.peerIndexInFlight.get(peer.deviceId) === promise) {
        this.peerIndexInFlight.delete(peer.deviceId)
      }
    })
    this.peerIndexInFlight.set(peer.deviceId, promise)
    return promise
  }

  private warmPeerIndexCache(): void {
    if (!this.peers || this.closing) return
    for (const peer of this.peers.members()) {
      void this.refreshPeerIndex(peer)
    }
  }

  private async aggregatedIndex(): Promise<NativeIndex> {
    if (this.legacyConnector) {
      return { ...await this.legacyConnector.index(), bindings: this.audit.list(), spaces: this.spaces.listSpaces(), agents: this.spaces.listAgents() }
    }
    const self = this.localDevice()
    const localRes = await this.fetchLocalIndex()
    const devices: NativeDeviceInfo[] = [{ deviceId: self.deviceId, deviceName: self.deviceName, online: true, local: true }]
    const runtimes: RuntimeStatus[] = [...localRes.runtimes]
    const sessions: NativeSession[] = [...localRes.sessions]

    if (this.peers) {
      const members = this.peers.members()
      const coldWaiters: Promise<void>[] = []
      const now = Date.now()
      for (const peer of members) {
        const cached = this.peerIndexCache.get(peer.deviceId)
        if (!cached) {
          coldWaiters.push(this.refreshPeerIndex(peer))
        } else if (now - cached.at > 8000) {
          void this.refreshPeerIndex(peer)
        }
      }
      if (coldWaiters.length) {
        await Promise.race([
          Promise.allSettled(coldWaiters),
          new Promise<void>(resolve => setTimeout(resolve, 2500).unref()),
        ])
      }
      for (const peer of members) {
        const cached = this.peerIndexCache.get(peer.deviceId)
        if (cached) {
          devices.push({ deviceId: peer.deviceId, deviceName: peer.deviceName, online: cached.online, local: false })
          if (cached.online) {
            runtimes.push(...cached.runtimes)
            sessions.push(...cached.sessions)
          }
        } else {
          devices.push({ deviceId: peer.deviceId, deviceName: peer.deviceName, online: false, local: false })
        }
      }
    }

    const uniqueDevices = new Map<string, NativeDeviceInfo>()
    for (const d of devices) uniqueDevices.set(d.deviceId, d)
    const uniqueRuntimes = new Map<string, RuntimeStatus>()
    for (const r of runtimes) uniqueRuntimes.set(`${r.deviceId}:${r.runtime}`, r)
    const uniqueSessions = new Map<string, NativeSession>()
    for (const s of sessions) {
      const prev = uniqueSessions.get(s.id)
      if (!prev || (s.updatedAt ?? 0) > (prev.updatedAt ?? 0) || (s.running && !prev.running)) {
        uniqueSessions.set(s.id, s)
      }
    }
    const dedupedSessions = [...uniqueSessions.values()]
    for (const s of dedupedSessions) this.lastKnownSessions.set(s.id, s)
    dedupedSessions.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

    return {
      url: localRes.url,
      localDeviceId: self.deviceId,
      localDeviceName: self.deviceName,
      devices: [...uniqueDevices.values()],
      runtimes: [...uniqueRuntimes.values()],
      sessions: dedupedSessions,
      bindings: this.audit.list(),
      spaces: this.spaces.listSpaces(),
      agents: this.spaces.listAgents(),
      mcp: this.mcp.info(this.peers?.baseUrl() ?? 'http://127.0.0.1:4318'),
      chatgpt: this.registry!.chatgpt.summary(),
    }
  }

  private async listDirectories(deviceId?: string, dirPath?: string, showHidden = false): Promise<DirectoryListing & { deviceId: string; deviceName: string }> {
    const self = this.localDevice()
    const targetId = deviceId?.trim() || self.deviceId
    if (targetId === self.deviceId || !this.peers) {
      const knownCwds = [...this.lastKnownSessions.values()]
        .filter(s => (!s.deviceId || s.deviceId === self.deviceId) && s.cwd)
        .map(s => s.cwd!)
      const listing = listDeviceDirectories(dirPath, { showHidden, extraQuickPaths: knownCwds })
      return { ...listing, deviceId: self.deviceId, deviceName: self.deviceName }
    }
    const peer = this.peers.members().find(m => m.deviceId === targetId)
    if (!peer) throw new Error('目标设备不存在或未配对')
    const listing = await callFederationPeer<DirectoryListing>(
      this.peers.identity(),
      peer,
      this.endpointsFor(peer),
      { kind: 'fs_list', ...(dirPath ? { path: dirPath } : {}), ...(showHidden ? { showHidden: true } : {}) },
      undefined,
      ep => this.workingEndpoints.set(peer.deviceId, ep),
    )
    return { ...listing, deviceId: peer.deviceId, deviceName: peer.deviceName }
  }

  private async makeDirectory(deviceId: string | undefined, parent: string, name: string): Promise<{ path: string; deviceId: string }> {
    const self = this.localDevice()
    const targetId = deviceId?.trim() || self.deviceId
    if (targetId === self.deviceId || !this.peers) {
      const res = createDeviceDirectory(parent, name)
      return { ...res, deviceId: self.deviceId }
    }
    const peer = this.peers.members().find(m => m.deviceId === targetId)
    if (!peer) throw new Error('目标设备不存在或未配对')
    const res = await callFederationPeer<{ path: string }>(
      this.peers.identity(),
      peer,
      this.endpointsFor(peer),
      { kind: 'fs_mkdir', parent, name },
      undefined,
      ep => this.workingEndpoints.set(peer.deviceId, ep),
    )
    return { ...res, deviceId: peer.deviceId }
  }

  private async aggregatedModels(deviceId?: string, runtime?: RuntimeId): Promise<{ models: NativeModel[] }> {
    if (this.legacyConnector) return this.legacyConnector.models()
    const self = this.localDevice()
    if (!deviceId || deviceId === self.deviceId || !this.peers) {
      return this.registry!.models(runtime)
    }
    const peer = this.peers.members().find(m => m.deviceId === deviceId)
    if (!peer) throw new Error('目标设备不存在或未配对')
    return callFederationPeer<{ models: NativeModel[] }>(
      this.peers.identity(),
      peer,
      this.endpointsFor(peer),
      { kind: 'models', ...(runtime ? { runtime } : {}) },
      undefined,
      ep => this.workingEndpoints.set(peer.deviceId, ep),
    )
  }

  private buildParticipant(input: { sessionRef: string; role: AgentRole; name?: string }): SpaceParticipant {
    const self = this.localDevice()
    const decoded = decodeSessionRef(input.sessionRef, self.deviceId, 'dsh')
    if (!decoded) throw new Error('无效的参与者会话标识')
    const canonicalRef = encodeSessionRef(decoded.deviceId, decoded.runtime, decoded.nativeSessionId)
    const known = this.lastKnownSessions.get(canonicalRef) ?? this.lastKnownSessions.get(input.sessionRef)
    const peer = this.peers?.members().find(m => m.deviceId === decoded.deviceId)
    const deviceName = known?.deviceName ?? (decoded.deviceId === self.deviceId ? self.deviceName : peer?.deviceName ?? decoded.deviceId.slice(0, 8))
    return {
      sessionRef: canonicalRef,
      deviceId: decoded.deviceId,
      deviceName,
      runtime: decoded.runtime,
      nativeSessionId: decoded.nativeSessionId,
      name: input.name?.trim() || known?.title || `${decoded.runtime.toUpperCase()} · ${decoded.nativeSessionId.slice(0, 8)}`,
      role: input.role,
      model: known?.model,
      nativeUrl: known?.url,
    }
  }

  private spaceRoleRosterLine(space: CollaborationSpace): string {
    const others = space.participants.filter(p => p.role !== 'executor' && p.role !== 'auditor')
    if (!others.length) return ''
    return `空间内其他协作角色（可通过 MCP rh_request_help / rh_send_message 协同）：${others.map(p => `${p.role}=${p.name}(${p.runtime}@${p.deviceName})`).join('、')}`
  }

  private async notifyRequirementSync(space: CollaborationSpace, summary: string): Promise<void> {
    if (!space.rules.syncRequirements) return
    const watchers = space.participants.filter(p => p.role === 'coordinator' || p.role === 'designer')
    if (!watchers.length) return
    const criteriaLines = space.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`).join('\n') || '（暂无）'
    const text = [
      `[RH:SYNC:${space.id}] 协作空间「${space.name}」验收标准已更新：${summary}`,
      `最新验收标准：\n${criteriaLines}`,
      '请同步知悉；如有需要可通过 RHarness MCP（rh_send_message / rh_update_criteria）介入协调。',
    ].join('\n\n')
    await Promise.allSettled(watchers.map(w => this.sendSession(w.sessionRef, text, randomUUID(), 'queue')))
  }

  private async consultSpaceRole(space: CollaborationSpace, targetSessionRef: string, customPrompt?: string): Promise<CollaborationSpace> {
    const participant = space.participants.find(p => p.sessionRef === targetSessionRef || p.role === targetSessionRef)
    if (!participant) throw new Error('空间内未找到目标角色或参与者')
    const evidence = await this.getSpaceEvidence(space.id)
    const latestDelivery = String(evidence.latest_delivery ?? '').slice(0, 4000)
    const criteriaText = space.criteria.length
      ? space.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`).join('\n')
      : '（暂未设置具体验收标准）'
    const roleTaskMap: Record<AgentRole, string> = {
      designer: '请以「设计师」身份评审当前架构、交互或技术方案，指出潜在设计隐患并给出可落地的优化建议。',
      advisor: '请以「顾问」身份给出独立诊断与第二意见，帮助判断当前卡点、权衡利弊并提供决策建议。',
      coordinator: '请以「协调员」身份汇总当前多成员进展、未决验收标准与阻塞项，梳理清晰的下阶段分工建议。',
      assistant: '请以「助理」身份整理当前协作空间的目标、验收结论与关键动态，输出结构化纪要以便归档。',
      executor: '请以「执行者」身份继续推进当前任务目标并在完成后提交验收。',
      auditor: '请以「审计员」身份独立核对最新交付与验收标准，给出正式结论。',
    }
    const prompt = [
      `[RH:CONSULT:${space.id}:${participant.role}]`,
      `协作空间「${space.name}」（space_id: ${space.id}）邀请你（角色：${participant.role}）介入协作。`,
      customPrompt?.trim() ? `本次邀请说明：${customPrompt.trim()}` : roleTaskMap[participant.role],
      `原始目标：${space.goal}`,
      ...(space.cwd ? [`工作目录：${space.cwd}`] : []),
      `当前阶段：${space.phase}（已返工 ${space.round} 次）`,
      `验收标准：\n${criteriaText}`,
      ...(latestDelivery ? [`执行者最新进展摘要：\n${latestDelivery}`] : []),
      '回复后，如需向空间内其他成员转发意见，可调用 RHarness MCP 工具 rh_send_message / rh_update_criteria。',
    ].join('\n\n')
    this.spaces.recordMessage({ spaceId: space.id, from: '用户', fromRole: 'user', to: participant.sessionRef, text: customPrompt?.trim() || roleTaskMap[participant.role] })
    this.spaces.addEvent(space.id, 'help_requested', '用户', `邀请 ${participant.name}（${participant.role}）介入：${customPrompt?.trim() || roleTaskMap[participant.role]}`, { role: 'user' })
    await this.sendSession(participant.sessionRef, prompt, randomUUID(), 'queue')
    return this.spaces.getSpace(space.id)!
  }

  private async syncSpaceAuditBinding(space: CollaborationSpace): Promise<void> {
    const executor = space.participants.find(p => p.role === 'executor')
    const auditor = space.participants.find(p => p.role === 'auditor')
    if (!executor || !auditor) return
    const roster = this.spaceRoleRosterLine(space)
    const promptLines = [
      `协作空间：${space.name}`,
      `原始目标：${space.goal}`,
      ...(roster ? [roster] : []),
      ...(space.criteria.length
        ? ['验收标准：', ...space.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`)]
        : []),
    ]
    await this.audit.bind({
      executor: executor.sessionRef,
      auditor: auditor.sessionRef,
      prompt: promptLines.join('\n'),
      auto: space.rules.autoReview,
      maxReworks: space.rules.maxReworks,
      ...(space.rules.unlimitedReworks ? { unlimitedReworks: true } : {}),
      ...(space.rules.maxDurationMinutes ? { maxDurationMinutes: space.rules.maxDurationMinutes } : {}),
      ...(space.rules.maxNoProgressRounds ? { maxNoProgressRounds: space.rules.maxNoProgressRounds } : {}),
      ...(space.rules.stopCondition ? { stopCondition: space.rules.stopCondition } : {}),
    })
    await this.updateWatch().catch(() => {})
  }

  private async submitSpaceDelivery(spaceId: string, summary: string, actor = '执行者'): Promise<CollaborationSpace> {
    const space = this.spaces.getSpace(spaceId)
    if (!space) throw new Error('未找到协作空间')
    this.spaces.addEvent(spaceId, 'delivery_submitted', actor, summary, { role: 'executor' })
    const auditor = space.participants.find(p => p.role === 'auditor')
    if (!auditor) {
      return this.spaces.updateSpace(spaceId, { phase: 'approved' }, {
        kind: 'approved', actor: 'RHarness', role: 'system', text: '无绑定审计员，交付已记录完成',
      })
    }
    this.spaces.updateSpace(spaceId, { phase: 'reviewing', ...(!space.cycleStartedAt ? { cycleStartedAt: Date.now() } : {}) }, {
      kind: 'review_started', actor: 'RHarness', role: 'system', text: `已提交交付给审计员 ${auditor.name}`,
    })
    const criteriaText = space.criteria.length
      ? space.criteria.map((c, i) => `${i + 1}. [${c.status}] ${c.text}`).join('\n')
      : '检查目标是否达成、证据是否充分、有无遗漏或回归。'
    const roster = this.spaceRoleRosterLine(space)
    const reqId = randomUUID()
    await this.sendSession(
      auditor.sessionRef,
      [
        `[RH:AUDIT:${reqId}]`,
        `协作空间「${space.name}」（space_id: ${space.id}）提交了新交付，请独立验收。`,
        `原始目标：${space.goal}`,
        ...(roster ? [roster] : []),
        `当前验收标准：\n${criteriaText}`,
        ...(space.rules.stopCondition?.trim()
          ? [`人工升级/终止条件（触发时直接 ask_user）：${space.rules.stopCondition.trim()}`]
          : []),
        `执行者提交摘要：\n${summary}`,
        '请通过 RHarness MCP 工具 rh_submit_verdict 提交结论，或直接回复 JSON {"id":"' + reqId + '","decision":"approve|rework|ask_user","text":"..."}。',
      ].join('\n\n'),
      reqId,
      'queue',
    ).catch(() => {})
    return this.spaces.getSpace(spaceId)!
  }

  private async submitSpaceVerdict(
    spaceId: string,
    decision: 'approve' | 'rework' | 'ask_user',
    text: string,
    actor = '审计员',
  ): Promise<CollaborationSpace> {
    const space = this.spaces.getSpace(spaceId)
    if (!space) throw new Error('未找到协作空间')
    const executor = space.participants.find(p => p.role === 'executor')
    const auditor = space.participants.find(p => p.role === 'auditor')
    if (auditor?.runtime === 'chatgpt' && this.registry) {
      this.registry.chatgpt.recordReply(auditor.nativeSessionId, `[${decision}] ${text}`)
    }
    if (decision === 'approve') {
      return this.spaces.updateSpace(spaceId, { phase: 'approved', question: null, cycleStartedAt: null, lastFindingDigest: null, consecutiveSameFindings: 0 }, {
        kind: 'approved', actor, role: 'auditor', text: `已通过：${text}`,
      })
    }
    if (decision === 'ask_user') {
      return this.spaces.updateSpace(spaceId, { phase: 'asked', question: text }, {
        kind: 'question_asked', actor, role: 'auditor', text: `请用户确认：${text}`,
      })
    }
    const elapsedMinutes = space.cycleStartedAt ? Math.floor((Date.now() - space.cycleStartedAt) / 60_000) : 0
    const digest = createHash('sha256').update(text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 400)).digest('hex').slice(0, 16)
    const sameCount = space.lastFindingDigest === digest ? (space.consecutiveSameFindings ?? 1) + 1 : 1

    if (!space.rules.unlimitedReworks && space.round >= space.rules.maxReworks) {
      return this.spaces.updateSpace(spaceId, { phase: 'waiting', question: null, lastFindingDigest: digest, consecutiveSameFindings: sameCount }, {
        kind: 'status_changed', actor, role: 'auditor', text: `已达最大返工次数上限（${space.rules.maxReworks} 次），修改建议：${text}`,
      })
    }
    if (space.rules.maxDurationMinutes && space.rules.maxDurationMinutes > 0 && elapsedMinutes >= space.rules.maxDurationMinutes) {
      return this.spaces.updateSpace(spaceId, {
        phase: 'asked',
        question: `本轮返工已耗时 ${elapsedMinutes} 分钟，达到设定上限（${space.rules.maxDurationMinutes} 分钟）。请决定是否继续返工或人工介入。\n\n最新审计意见：\n${text}`,
        lastFindingDigest: digest,
        consecutiveSameFindings: sameCount,
      }, {
        kind: 'question_asked', actor, role: 'auditor', text: `已达最长耗时上限（${space.rules.maxDurationMinutes} 分钟），暂停并请用户确认`,
      })
    }
    if (space.rules.maxNoProgressRounds && space.rules.maxNoProgressRounds > 0 && sameCount >= space.rules.maxNoProgressRounds) {
      return this.spaces.updateSpace(spaceId, {
        phase: 'asked',
        question: `审计员已连续 ${sameCount} 轮报告相似缺陷（触发无进展熔断），请人工确认下一步。\n\n最新审计意见：\n${text}`,
        lastFindingDigest: digest,
        consecutiveSameFindings: sameCount,
      }, {
        kind: 'question_asked', actor, role: 'auditor', text: `连续 ${sameCount} 轮相似缺陷触发熔断，暂停并请用户确认`,
      })
    }
    const nextRound = space.round + 1
    const updated = this.spaces.updateSpace(spaceId, {
      phase: 'reworking',
      round: nextRound,
      question: null,
      lastFindingDigest: digest,
      consecutiveSameFindings: sameCount,
      ...(!space.cycleStartedAt ? { cycleStartedAt: Date.now() } : {}),
    }, {
      kind: 'rework_requested', actor, role: 'auditor', text: `第 ${nextRound} 次返工：${text}`,
    })
    if (executor) {
      const reqId = randomUUID()
      await this.sendSession(
        executor.sessionRef,
        [
          `[RH:REWORK:${reqId}]`,
          `协作空间「${space.name}」审计员（${actor}）要求第 ${nextRound} 次返工：`,
          text,
          '完成后请通过 rh_submit_delivery 或在最终回复末尾单独一行写 [RH:DELIVER] 重新提交验收。',
        ].join('\n\n'),
        reqId,
        'queue',
      ).catch(() => {})
    }
    return updated
  }

  private async getSpaceEvidence(spaceId: string): Promise<Record<string, unknown>> {
    const space = this.spaces.getSpace(spaceId)
    if (!space) throw new Error('未找到协作空间')
    const executor = space.participants.find(p => p.role === 'executor')
    let latestDelivery = ''
    if (executor) {
      try {
        const view = await this.viewSession(executor.sessionRef)
        const lastAssistant = view.messages.findLast(m => m.role === 'assistant')
        latestDelivery = lastAssistant?.text ?? ''
      } catch {}
    }
    return {
      space_id: space.id,
      name: space.name,
      goal: space.goal,
      cwd: space.cwd,
      criteria: space.criteria,
      phase: space.phase,
      round: space.round,
      latest_delivery: latestDelivery,
      recent_events: space.events.slice(-15),
    }
  }

  /** Streams live Federation view or index deltas over SSE, pushing only when state actually changes. */
  async streamSession(
    sessionId: string,
    emit: (event: string, payload: unknown) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const sleep = (ms: number) => new Promise<void>(resolve => {
      if (signal.aborted || this.closing) { resolve(); return }
      const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
      t.unref()
      const onAbort = () => { clearTimeout(t); resolve() }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    let lastSig = ''
    while (!signal.aborted && !this.closing) {
      let delay = sessionId ? 2000 : 4000
      try {
        if (sessionId) {
          const view = await this.viewSession(sessionId)
          if (signal.aborted || this.closing) return
          const lastMsg = view.messages.at(-1)
          const sig = `${view.cursor}:${view.running ? 1 : 0}:${view.live.length}:${view.live.slice(-24)}:${view.pending.length}:${view.lastEnd ?? ''}:${view.messages.length}:${lastMsg?.seq ?? 0}:${lastMsg?.text.length ?? 0}`
          if (sig !== lastSig) {
            lastSig = sig
            emit('view', view)
          }
          if (view.running || view.live) delay = 350
        } else {
          const idx = await this.aggregatedIndex()
          if (signal.aborted || this.closing) return
          const sig = [
            idx.sessions.length,
            idx.sessions.filter(s => s.running).map(s => s.id).join(','),
            (idx.devices ?? []).map(d => `${d.deviceId}:${d.online ? 1 : 0}`).join(','),
            (idx.spaces ?? []).map(s => `${s.id}:${s.updatedAt}:${s.phase}:${s.round}`).join(','),
            idx.bindings.map(b => `${b.executor}:${b.phase}:${b.round}:${b.log.length}`).join(','),
          ].join('|')
          if (sig !== lastSig) {
            lastSig = sig
            emit('index', idx)
          }
        }
      } catch (err) {
        if (signal.aborted || this.closing) return
        emit('err', { error: err instanceof Error ? err.message : String(err) })
        delay = 3000
      }
      await sleep(delay)
    }
  }

  async call(method: string, op: string, data: unknown): Promise<unknown> {
    if (this.closing) throw new Error('服务正在停止')
    if (method === 'GET') {
      if (op === 'index') return this.aggregatedIndex()
      if (op === 'view') return this.viewSession(z.object({ id: sessionRefSchema }).parse(data).id)
      if (op === 'models') {
        const q = z.object({ deviceId: z.string().optional(), runtime: runtimeSchema.optional() }).parse(data)
        return this.aggregatedModels(q.deviceId || undefined, q.runtime)
      }
      if (op === 'fs/list') {
        const q = z.object({
          deviceId: z.string().optional(),
          path: z.string().max(4096).optional(),
          showHidden: z.string().optional(),
        }).parse(data)
        return this.listDirectories(q.deviceId || undefined, q.path || undefined, q.showHidden === '1' || q.showHidden === 'true')
      }
      if (op === 'mcp-config') {
        return {
          ...this.mcp.info(this.peers?.baseUrl() ?? 'http://127.0.0.1:4318'),
          token: this.mcp.revealToken(),
        }
      }
    }
    if (method !== 'POST') throw new Error('不支持的请求方式')
    switch (op) {
      case 'create': return this.createSession(creation.parse(data))
      case 'fs/mkdir': {
        const m = z.object({
          deviceId: z.string().trim().max(128).optional(),
          parent: z.string().trim().min(1).max(4096),
          name: z.string().trim().min(1).max(255),
        }).strict().parse(data)
        return this.makeDirectory(m.deviceId || undefined, m.parent, m.name)
      }
      case 'send': {
        const m = message.parse(data)
        await this.sendSession(m.id, m.text, m.requestId, m.mode)
        break
      }
      case 'cancel': await this.cancelSession(z.object({ id: sessionRefSchema }).strict().parse(data).id); break
      case 'bind': {
        const cfg = binding.parse(data)
        await this.audit.bind(cfg)
        await this.updateWatch()
        break
      }
      case 'action': {
        const a = auditAction.parse(data)
        await this.audit.action(a.executor, a.action, a.text)
        await this.updateWatch().catch(() => { this.refreshedAt = 0 })
        break
      }
      case 'agent-upsert': {
        const a = agentUpsertSchema.parse(data)
        const p = this.buildParticipant({ sessionRef: a.sessionRef, role: a.role, name: a.name })
        const known = this.lastKnownSessions.get(p.sessionRef)
        const saved = this.spaces.upsertAgent({
          id: a.id,
          name: a.name,
          role: a.role,
          deviceId: p.deviceId,
          deviceName: p.deviceName,
          runtime: p.runtime,
          nativeSessionId: p.nativeSessionId,
          sessionRef: p.sessionRef,
          model: p.model,
          cwd: known?.cwd,
          nativeUrl: p.nativeUrl,
          notes: a.notes,
          capabilities: known?.capabilities,
        })
        this.schedulePeerSync()
        return { ok: true, agent: saved }
      }
      case 'agent-delete': {
        const { id } = z.object({ id: z.string().trim().min(1).max(128) }).strict().parse(data)
        this.spaces.deleteAgent(id)
        this.schedulePeerSync()
        break
      }
      case 'space-create': {
        const input = spaceCreateSchema.parse(data)
        const participants = input.participants.map(p => this.buildParticipant(p))
        const space = this.spaces.createSpace({
          name: input.name,
          goal: input.goal,
          cwd: input.cwd,
          participants,
          criteria: input.criteria,
          rules: input.rules,
        })
        await this.syncSpaceAuditBinding(space).catch(() => {})
        this.schedulePeerSync()
        return { ok: true, space }
      }
      case 'space-action': {
        const a = spaceActionSchema.parse(data)
        const space = this.spaces.getSpace(a.spaceId)
        if (!space) throw new Error('未找到对应的协作空间')
        if (a.action === 'delete') {
          const exec = space.participants.find(p => p.role === 'executor')
          if (exec) await this.audit.action(exec.sessionRef, 'unbind').catch(() => {})
          this.spaces.deleteSpace(a.spaceId)
          this.schedulePeerSync()
          return { ok: true }
        }
        if (a.action === 'add_criterion') {
          const updated = this.spaces.upsertCriterion(a.spaceId, { text: a.text, status: a.status ?? 'pending', source: '用户' })
          await this.syncSpaceAuditBinding(updated).catch(() => {})
          void this.notifyRequirementSync(updated, `新增标准「${a.text ?? ''}」`)
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'update_criterion') {
          const updated = this.spaces.upsertCriterion(a.spaceId, { id: a.criterionId, text: a.text, status: a.status, source: '用户' })
          await this.syncSpaceAuditBinding(updated).catch(() => {})
          void this.notifyRequirementSync(updated, `更新标准状态为 ${a.status ?? 'pending'}`)
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'remove_criterion') {
          const updated = this.spaces.removeCriterion(a.spaceId, a.criterionId ?? '')
          await this.syncSpaceAuditBinding(updated).catch(() => {})
          void this.notifyRequirementSync(updated, '移除了 1 条验收标准')
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'consult_role') {
          const targetRef = a.sessionRef || a.target || a.role
          if (!targetRef) throw new Error('请选择要邀请介入的角色或参与者')
          const updated = await this.consultSpaceRole(space, targetRef, a.text)
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'add_participant') {
          if (!a.sessionRef || !a.role) throw new Error('请选择参与者会话和角色')
          const p = this.buildParticipant({ sessionRef: a.sessionRef, role: a.role, name: a.name })
          const updated = this.spaces.addParticipant(a.spaceId, p)
          await this.syncSpaceAuditBinding(updated).catch(() => {})
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'remove_participant') {
          if (!a.sessionRef) throw new Error('缺少参与者会话标识')
          const updated = this.spaces.removeParticipant(a.spaceId, a.sessionRef)
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'update_rules') {
          const updated = this.spaces.updateSpace(a.spaceId, { rules: a.rules }, {
            kind: 'status_changed', actor: '用户', role: 'user', text: '更新了协作空间规则',
          })
          await this.syncSpaceAuditBinding(updated).catch(() => {})
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        if (a.action === 'relay') {
          const text = a.text?.trim()
          if (!text) throw new Error('消息内容不能为空')
          const target = a.target || 'all'
          const recipients = target === 'all'
            ? space.participants
            : space.participants.filter(p => p.role === target || p.sessionRef === target)
          if (!recipients.length) throw new Error('空间内没有匹配的目标参与者')
          this.spaces.recordMessage({ spaceId: space.id, from: '用户', fromRole: 'user', to: target, text })
          this.spaces.addEvent(space.id, 'message_relayed', '用户', `@${target}：${text}`, { role: 'user' })
          await Promise.all(
            recipients.map(r =>
              this.sendSession(r.sessionRef, text, randomUUID(), 'queue'),
            ),
          )
          this.schedulePeerSync()
          return { ok: true, space: this.spaces.getSpace(a.spaceId) }
        }
        if (a.action === 'submit') {
          const exec = space.participants.find(p => p.role === 'executor')
          if (exec && this.audit.list().some(b => b.executor === exec.sessionRef)) {
            await this.audit.action(exec.sessionRef, 'submit')
            const updated = this.audit.list().find(b => b.executor === exec.sessionRef)
            if (updated) this.spaces.syncAuditState(updated)
          } else {
            await this.submitSpaceDelivery(a.spaceId, a.text?.trim() || '用户手动触发当前交付验收', '用户')
          }
          this.schedulePeerSync()
          return { ok: true, space: this.spaces.getSpace(a.spaceId) }
        }
        if (a.action === 'answer') {
          const answer = a.text?.trim()
          if (!answer) throw new Error('请输入答复内容')
          const exec = space.participants.find(p => p.role === 'executor')
          if (exec && this.audit.list().some(b => b.executor === exec.sessionRef && b.phase === 'asked')) {
            await this.audit.action(exec.sessionRef, 'answer', answer)
            const updated = this.audit.list().find(b => b.executor === exec.sessionRef)
            if (updated) this.spaces.syncAuditState(updated)
          } else {
            this.spaces.updateSpace(a.spaceId, { phase: 'reviewing', question: null }, {
              kind: 'user_answered', actor: '用户', role: 'user', text: `用户答复：${answer}`,
            })
            const auditor = space.participants.find(p => p.role === 'auditor')
            if (auditor) {
              await this.sendSession(auditor.sessionRef, `用户针对你的问题答复如下：\n${answer}\n请继续验收并给出结论。`, randomUUID(), 'queue').catch(() => {})
            }
          }
          this.schedulePeerSync()
          return { ok: true, space: this.spaces.getSpace(a.spaceId) }
        }
        if (a.action === 'pause' || a.action === 'resume') {
          const exec = space.participants.find(p => p.role === 'executor')
          if (exec && this.audit.list().some(b => b.executor === exec.sessionRef)) {
            await this.audit.action(exec.sessionRef, a.action)
          }
          const updated = this.spaces.updateSpace(a.spaceId, { phase: a.action === 'pause' ? 'paused' : 'waiting' }, {
            kind: 'status_changed', actor: '用户', role: 'user', text: a.action === 'pause' ? '已暂停协作空间' : '已恢复协作空间',
          })
          this.schedulePeerSync()
          return { ok: true, space: updated }
        }
        throw new Error('未知协作空间操作')
      }
      case 'mcp-rotate': {
        return { ok: true, ...this.mcp.rotateToken(), url: this.mcp.info(this.peers?.baseUrl() ?? 'http://127.0.0.1:4318').url }
      }
      case 'chatgpt': {
        if (!this.registry) throw new Error('当前模式不支持 ChatGPT Workspace 配置')
        const cfg = chatgptConfigSchema.parse(data)
        if (cfg.action === 'configure') return { ok: true, chatgpt: this.registry.chatgpt.configure({ apiToken: cfg.apiToken, apiBase: cfg.apiBase }) }
        if (cfg.action === 'register') {
          if (!cfg.name || !cfg.workspaceAgentId) throw new Error('请填写代理名称和 Workspace Agent ID')
          const agent = this.registry.chatgpt.registerAgent({
            id: cfg.id,
            name: cfg.name,
            workspaceAgentId: cfg.workspaceAgentId,
            conversationKey: cfg.conversationKey,
            conversationUrl: cfg.conversationUrl,
            notes: cfg.notes,
          })
          return { ok: true, agent, chatgpt: this.registry.chatgpt.summary() }
        }
        if (cfg.action === 'remove') {
          if (!cfg.id) throw new Error('缺少代理 ID')
          this.registry.chatgpt.removeAgent(cfg.id)
          return { ok: true, chatgpt: this.registry.chatgpt.summary() }
        }
        break
      }
      default: throw new Error('未知会话操作')
    }
    return { ok: true }
  }

  async close() {
    this.closing = true
    this.shutdownAbort.abort()
    clearInterval(this.timer)
    clearInterval(this.heartbeat)
    if (this.syncTimer) clearInterval(this.syncTimer)
    await Promise.all([this.pending, this.renewal, this.syncing])
    if (this.watching) {
      if (this.legacyConnector) await this.legacyConnector.watch([]).catch(() => {})
      else if (this.registry) await this.registry.watch(new Map()).catch(() => {})
    }
    await this.registry?.close()
    this.audit.close()
    this.spaces.close()
  }
}

/** First-class Cordis plugin mounting `Federation` onto a Cordis `Context` with automatic disposal. */
export const federationPlugin = {
  name: 'dsh-federation',
  apply(ctx: Context, config: FederationOptions) {
    const service = new Federation(config)
    ctx.reflect.provide('federation', service)
    ctx.effect(() => async () => { await service.close() })
  },
}
