import { reportBytes } from './diagnostic-report.ts'
import { historyRequest, type HistoryRequest } from './federation-history.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  sha256Hex,
  signOperation,
  validOperation,
  type DeviceIdentityRecord,
  type GroupClaim,
  type PeerOperation,
} from './device-group.ts'
import type { NativeCreation, NativeSendReceipt, RuntimeId } from './federation-types.ts'
import { permissionFields, permissionsSchema, type NativePermissions } from './federation-permissions.ts'
import type { SpacesSyncSnapshot } from './federation-spaces.ts'

const runtimeSchema = z.enum(['dsh', 'codex', 'antigravity', 'cursor', 'claude', 'chatgpt'])
const nativeIdSchema = z.string().min(1).max(200)
export const goalEditSchema = z.object({
  objective: z.string().trim().min(1).max(8000),
  expected: z.object({
    id: z.string().max(256).optional(),
    revision: z.number().int().nonnegative().optional(),
    updatedAt: z.number().nonnegative().optional(),
    objective: z.string().min(1).max(64000),
  }).strict().optional(),
}).strict()

const uploadedImages = z.array(z.string().min(1).max(4096)).min(1).max(12).optional()
export const peerCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('index') }),
  z.object({ kind: z.literal('diagnostic_report'), json: z.string().max(reportBytes), buildId: z.string().max(128).optional() }).strict(),
  z.object({ kind: z.literal('models'), runtime: runtimeSchema.optional() }),
  z.object({ kind: z.literal('search'), ids: z.array(z.string().min(1).max(260)).min(1).max(512), query: z.string().trim().min(1).max(180) }).strict(),
  z.object({ kind: z.literal('view'), runtime: runtimeSchema, id: nativeIdSchema, page: historyRequest.optional() }),
  z.object({
    kind: z.literal('create'),
    runtime: runtimeSchema,
    options: z.object({
      codexForkFrom: nativeIdSchema.optional(),
      title: z.string().trim().min(1).max(250).optional(),
      cwd: z.string().trim().min(1).max(4096).optional(),
      provider: z.string().trim().min(1).max(250).optional(),
      model: z.string().trim().min(1).max(250).optional(),
      effort: z.string().trim().min(1).max(250).optional(),
      ...permissionFields,
      systemPrompt: z.string().trim().min(1).max(8000).optional(),
    }).strict(),
  }),
  z.object({
    kind: z.literal('send'),
    runtime: runtimeSchema,
    id: nativeIdSchema,
    text: z.string().trim().max(100000),
    images: uploadedImages,
    requestId: z.string().min(1).max(128),
    mode: z.enum(['steer', 'queue']).default('queue'),
    allowNativeSettings: z.literal(true).optional(),
  }).refine(m => m.images ? m.runtime === 'codex' : !!m.text),
  z.object({ kind: z.literal('cancel'), runtime: runtimeSchema, id: nativeIdSchema }),
  z.object({
    kind: z.literal('codex_control'), id: nativeIdSchema, turnId: z.uuid(),
    action: z.discriminatedUnion('kind', [
      z.object({kind:z.literal('steer'), text:z.string().trim().max(100000), images:uploadedImages, requestId:z.uuid(),
        queueIfCompleted:z.literal(true).optional()}).strict().refine(m => !!m.text || !!m.images),
      z.object({kind:z.literal('interrupt')}).strict(),
    ]),
  }).strict(),
  z.object({ kind: z.literal('delete_empty'), runtime: runtimeSchema, id: nativeIdSchema }),
  z.object({ kind: z.literal('rename'), runtime: runtimeSchema, id: nativeIdSchema, title: z.string().trim().min(1).max(250) }),
  z.object({
    kind: z.literal('set_model'),
    runtime: runtimeSchema,
    id: nativeIdSchema,
    provider: z.string().trim().max(250).optional(),
    model: z.string().trim().min(1).max(250),
    effort: z.string().trim().max(250).optional(),
  }),
  z.object({ kind: z.literal('set_team_mode'), runtime: runtimeSchema, id: nativeIdSchema, enabled: z.boolean() }),
  z.object({ kind: z.literal('set_permissions'), runtime: runtimeSchema, id: nativeIdSchema, permissions: permissionsSchema }).strict(),
  z.object({ kind: z.literal('codex_approval'), id: nativeIdSchema, key: z.string().uuid(), accept: z.boolean() }).strict(),
  z.object({ kind: z.literal('codex_withdraw'), id: nativeIdSchema, queuedSubmissionId: z.uuid() }).strict(),
  z.object({ kind: z.literal('set_goal'), runtime: runtimeSchema, id: nativeIdSchema, edit: goalEditSchema }).strict(),
  z.object({ kind: z.literal('goal_action'), runtime: runtimeSchema, id: nativeIdSchema, action: z.enum(['pause', 'resume', 'complete', 'clear']) }),
  z.object({
    kind: z.literal('watch'),
    runtime: runtimeSchema,
    ids: z.array(nativeIdSchema).max(64),
  }),
  z.object({ kind: z.literal('spaces_sync'), snapshot: z.unknown() }),
  z.object({
    kind: z.literal('fs_list'),
    path: z.string().max(4096).optional(),
    showHidden: z.boolean().optional(),
    includeFiles: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('fs_mkdir'), parent: z.string().trim().min(1).max(4096), name: z.string().trim().min(1).max(255) }),
  z.object({
    kind: z.literal('fs_upload'),
    name: z.string().trim().min(1).max(255),
    dataBase64: z.string().min(1).max(46 * 1024 * 1024),
    targetDir: z.string().trim().max(4096).optional(),
  }),
  z.object({
    kind: z.literal('worktree_create'),
    repoDir: z.string().trim().min(1).max(4096),
    trackName: z.string().trim().min(1).max(120),
    branch: z.string().trim().max(128).optional(),
  }),
  z.object({
    kind: z.literal('worktree_ensure'),
    spaceCwd: z.string().trim().max(4096).optional(),
    trackName: z.string().trim().min(1).max(120),
    requestedCwd: z.string().trim().max(4096).optional(),
    branch: z.string().trim().max(128).optional(),
  }),
])

export type FederationPeerCommand = z.infer<typeof peerCommandSchema>
export type CodexControlAction = Extract<FederationPeerCommand, {kind:'codex_control'}>['action']
type WireRequest = { prepare: string } | { command: FederationPeerCommand; nonce?: string }
type Reply = { value: unknown } | { error: string }

const DOMAIN = 'federation-peer-v1'
const RECEIPT = 'federation-peer-receipt-v1'
const isWrite = (cmd: FederationPeerCommand) =>
  cmd.kind === 'diagnostic_report' ||
  cmd.kind === 'create' ||
  cmd.kind === 'send' ||
  cmd.kind === 'cancel' ||
  cmd.kind === 'codex_control' ||
  cmd.kind === 'delete_empty' ||
  cmd.kind === 'rename' ||
  cmd.kind === 'set_model' ||
  cmd.kind === 'set_permissions' ||
  cmd.kind === 'codex_approval' ||
  cmd.kind === 'codex_withdraw' ||
  cmd.kind === 'set_team_mode' ||
  cmd.kind === 'set_goal' ||
  cmd.kind === 'goal_action' ||
  cmd.kind === 'watch' ||
  cmd.kind === 'fs_mkdir' ||
  cmd.kind === 'fs_upload' ||
  cmd.kind === 'worktree_create' ||
  cmd.kind === 'worktree_ensure'
const digestOf = (cmd: FederationPeerCommand) => sha256Hex(JSON.stringify(cmd))

export interface FederationPeerExecutor {
  report?(source: GroupClaim, json: string, buildId?: string): Promise<{ file: string }>
  index(): Promise<unknown>
  models(runtime?: RuntimeId): Promise<unknown>
  search?(ids: string[], query: string): Promise<unknown>
  view(runtime: RuntimeId, id: string, page?: HistoryRequest): Promise<unknown>
  create(runtime: RuntimeId, options: NativeCreation): Promise<unknown>
  send(runtime: RuntimeId, id: string, text: string, requestId: string, mode: 'steer' | 'queue', allowNativeSettings?: boolean, images?: string[]): Promise<void | NativeSendReceipt>
  withdrawQueued?(id: string, queuedSubmissionId: string): Promise<unknown>
  cancel(runtime: RuntimeId, id: string): Promise<void>
  codexControl?(id: string, turnId: string, action: CodexControlAction): Promise<void | NativeSendReceipt>
  deleteEmpty?(runtime: RuntimeId, id: string): Promise<void>
  rename?(runtime: RuntimeId, id: string, title: string): Promise<void>
  setModel?(runtime: RuntimeId, id: string, opts: { provider?: string; model: string; effort?: string }): Promise<unknown>
  setTeamMode?(runtime: RuntimeId, id: string, enabled: boolean): Promise<unknown>
  setPermissions?(runtime: RuntimeId, id: string, settings: NativePermissions): Promise<unknown>
  answerApproval?(id: string, key: string, accept: boolean): Promise<unknown>
  setGoal?(runtime: RuntimeId, id: string, edit: z.infer<typeof goalEditSchema>): Promise<unknown>
  goalAction?(runtime: RuntimeId, id: string, action: 'pause' | 'resume' | 'complete' | 'clear'): Promise<unknown>
  watch(runtime: RuntimeId, ids: string[]): Promise<void>
  syncSpaces(incoming: SpacesSyncSnapshot): SpacesSyncSnapshot
  fsList?(path?: string, showHidden?: boolean, includeFiles?: boolean): Promise<unknown>
  fsMkdir?(parent: string, name: string): Promise<unknown>
  fsUpload?(name: string, dataBase64: string, targetDir?: string): Promise<unknown>
  worktreeCreate?(repoDir: string, trackName: string, branch?: string): Promise<unknown>
  worktreeEnsure?(spaceCwd: string | undefined, trackName: string, requestedCwd?: string, branch?: string): Promise<unknown>
}

/** Error indicating a remote Device Group peer could not be reached or did not acknowledge a signed RPC. */
export class FederationPeerUnavailable extends Error {}

/** Handles incoming ECDSA P-256 signed device-group RPCs with single-use challenge nonces for writes. */
export class FederationPeerReceiver {
  private challenges = new Map<string, { issuer: string; digest: string; until: number }>()

  async receive(
    identity: DeviceIdentityRecord,
    members: GroupClaim[],
    executor: FederationPeerExecutor,
    envelope: Record<string, unknown>,
  ): Promise<{ result: Reply; proof: PeerOperation } | undefined> {
    const proof = envelope.proof as PeerOperation | undefined
    const request = envelope.request as WireRequest | undefined
    if (!proof || !request || !validOperation(proof, DOMAIN, [identity.deviceId, request], members.map(m => m.publicKeyB64))) {
      return undefined
    }
    let result: Reply
    try {
      if ('prepare' in request) {
        if (!/^[a-f0-9]{64}$/.test(request.prepare)) throw new Error('Invalid Federation operation digest')
        for (const [k, v] of this.challenges) if (v.until < Date.now()) this.challenges.delete(k)
        const nonce = randomUUID()
        this.challenges.set(nonce, { issuer: proof.issuer, digest: request.prepare, until: Date.now() + 30_000 })
        result = { value: nonce }
      } else {
        const command = peerCommandSchema.parse(request.command)
        if (isWrite(command)) {
          const nonce = request.nonce ?? ''
          const check = this.challenges.get(nonce)
          if (!check || check.issuer !== proof.issuer || check.until < Date.now() || check.digest !== digestOf(command)) {
            throw new Error('Expired or mismatched Federation write challenge')
          }
          this.challenges.delete(nonce)
        }
        switch (command.kind) {
          case 'diagnostic_report': {
            const source = members.find(member => member.publicKeyB64 === proof.issuer)
            if (!source || !executor.report) throw Error('Report receiver unavailable')
            result = { value: await executor.report(source, command.json, command.buildId) }
            break
          }
          case 'index': result = { value: await executor.index() }; break
          case 'models': result = { value: await executor.models(command.runtime) }; break
          case 'search':
            if (!executor.search) throw new Error('设备不支持内容搜索')
            result = { value: await executor.search(command.ids, command.query) }
            break
          case 'view': result = { value: await executor.view(command.runtime, command.id, command.page) }; break
          case 'create': result = { value: await executor.create(command.runtime, command.options) }; break
          case 'send': {
            const receipt = await executor.send(command.runtime, command.id, command.text, command.requestId, command.mode, command.allowNativeSettings, command.images)
            result = {value: {ok:true, ...receipt}}
            break
          }
          case 'codex_withdraw':
            if (!executor.withdrawQueued) throw new Error('远程设备不支持撤回 Codex 消息')
            result = {value: await executor.withdrawQueued(command.id, command.queuedSubmissionId)}
            break
          case 'codex_control':
            if (!executor.codexControl) throw new Error('该设备不支持共享 Codex 控制')
            result = {value:{ok:true, ...await executor.codexControl(command.id, command.turnId, command.action)}}
            break
          case 'cancel': await executor.cancel(command.runtime, command.id); result = { value: { ok: true } }; break
          case 'delete_empty': await executor.deleteEmpty?.(command.runtime, command.id); result = { value: { ok: true } }; break
          case 'rename': await executor.rename?.(command.runtime, command.id, command.title); result = { value: { ok: true } }; break
          case 'set_model':
            if (!executor.setModel) throw new Error('远程设备不支持会话内切换模型')
            result = { value: await executor.setModel(command.runtime, command.id, { ...(command.provider ? { provider: command.provider } : {}), model: command.model, ...(command.effort ? { effort: command.effort } : {}) }) }
            break
          case 'codex_approval':
            if (!executor.answerApproval) throw new Error('远程设备不支持手动审批')
            result = { value: await executor.answerApproval(command.id, command.key, command.accept) }
            break
          case 'set_permissions':
            if (!executor.setPermissions) throw new Error('远程设备尚不支持切换权限预设')
            if (command.permissions.runtime !== command.runtime) throw new Error('权限预设与平台不匹配')
            result = { value: await executor.setPermissions(command.runtime, command.id, command.permissions) }
            break
          case 'set_team_mode':
            if (!executor.setTeamMode) throw new Error('远程设备不支持智能体团队协作开关')
            result = { value: await executor.setTeamMode(command.runtime, command.id, command.enabled) }
            break
          case 'set_goal':
            if (!executor.setGoal) throw new Error('远程设备不支持编辑原生目标')
            result = { value: await executor.setGoal(command.runtime, command.id, command.edit) }
            break
          case 'goal_action':
            if (!executor.goalAction) throw new Error('远程设备不支持原生目标控制')
            result = { value: await executor.goalAction(command.runtime, command.id, command.action) }
            break
          case 'watch': await executor.watch(command.runtime, command.ids); result = { value: { ok: true } }; break
          case 'spaces_sync': result = { value: executor.syncSpaces(command.snapshot as SpacesSyncSnapshot) }; break
          case 'fs_list':
            if (!executor.fsList) throw new Error('远程设备不支持目录浏览')
            result = { value: await executor.fsList(command.path, command.showHidden, command.includeFiles) }
            break
          case 'fs_mkdir':
            if (!executor.fsMkdir) throw new Error('远程设备不支持新建目录')
            result = { value: await executor.fsMkdir(command.parent, command.name) }
            break
          case 'fs_upload':
            if (!executor.fsUpload) throw new Error('远程设备不支持上传文件')
            result = { value: await executor.fsUpload(command.name, command.dataBase64, command.targetDir) }
            break
          case 'worktree_create':
            if (!executor.worktreeCreate) throw new Error('远程设备不支持创建隔离 Worktree')
            result = { value: await executor.worktreeCreate(command.repoDir, command.trackName, command.branch) }
            break
          case 'worktree_ensure':
            if (!executor.worktreeEnsure) throw new Error('远程设备不支持校验/创建隔离 Worktree')
            result = { value: await executor.worktreeEnsure(command.spaceCwd, command.trackName, command.requestedCwd, command.branch) }
            break
        }
      }
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) }
    }
    return { result, proof: signOperation(identity, proof.key, RECEIPT, result) }
  }
}

export async function callFederationPeer<T = unknown>(
  identity: DeviceIdentityRecord,
  peer: GroupClaim,
  endpoints: string[],
  command: FederationPeerCommand,
  signal?: AbortSignal,
  onEndpoint?: (endpoint: string) => void,
): Promise<T> {
  const parsed = peerCommandSchema.parse(command)
  // Native model catalogs can take up to 20s on a cold CLI launch.
  const archive = parsed.kind === 'view' && parsed.page && !['latest', 'preview'].includes(parsed.page.mode)
  const readTimeoutMs = parsed.kind === 'search' || archive ? 28_000
    : parsed.kind === 'models' ? 22_000 : parsed.kind === 'view' ? 12_000 : 4_000
  const sendOnce = async (endpoint: string, request: WireRequest, cancel: AbortSignal) => {
    const proof = signOperation(identity, randomUUID(), DOMAIN, [peer.deviceId, request])
    const signals = [cancel, AbortSignal.timeout('nonce' in request ? 30_000 : readTimeoutMs)]
    if (signal) signals.push(signal)
    const response = await fetch(`${endpoint.replace(/\/+$/, '')}/orchestrator/standalone/federation/peer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({ proof, request }),
      signal: AbortSignal.any(signals),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json() as { proof: PeerOperation; result: Reply }
    if (data.proof?.key !== proof.key || !validOperation(data.proof, RECEIPT, data.result, [peer.publicKeyB64])) {
      throw new Error('Invalid Federation peer response signature')
    }
    return { endpoint, result: data.result }
  }

  const write = isWrite(parsed)
  const initial: WireRequest = write ? { prepare: digestOf(parsed) } : { command: parsed }
  const probing = new AbortController()
  const unique = [...new Set(endpoints.filter(ep => /^https?:\/\//i.test(ep)))]
  const [first, ...rest] = unique
  let accepted: Awaited<ReturnType<typeof sendOnce>>
  try {
    if (!first) throw new Error('No endpoint')
    try { accepted = await sendOnce(first, initial, probing.signal) }
    catch { accepted = await Promise.any(rest.map(ep => sendOnce(ep, initial, probing.signal))) }
  } catch {
    throw Object.assign(new FederationPeerUnavailable(`暂时无法连接设备 ${peer.deviceName}`), { notSent: true })
  } finally {
    probing.abort()
  }
  onEndpoint?.(accepted.endpoint)
  if ('error' in accepted.result) throw new Error(accepted.result.error)
  if (!write) return accepted.result.value as T
  const nonce = z.uuid().parse(accepted.result.value)
  let reply: Reply
  const writeTimeoutMs = parsed.kind === 'fs_upload' ? 60_000 : 30_000
  try {
    reply = (await sendOnce(accepted.endpoint, { command: parsed, nonce }, AbortSignal.timeout(writeTimeoutMs))).result
  } catch {
    throw new FederationPeerUnavailable(`尚未收到设备 ${peer.deviceName} 的投递回执，请先核对状态`)
  }
  if ('error' in reply) throw new Error(reply.error)
  return reply.value as T
}
