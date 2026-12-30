import { historyPage, type HistoryRequest } from './federation-history.ts'
import type {
  GoalEdit,
  NativeCreation,
  NativeModel,
  NativePermissions,
  PermissionPreset,
  NativeRuntimeAdapter,
  NativeSession,
  NativeView,
  RuntimeId,
  RuntimeStatus,
} from './federation-types.ts'
import { encodeSessionRef } from './federation-types.ts'
import { initialPermissions, permissionsSchema, SessionPermissions } from './federation-permissions.ts'
import { DshConnector } from './federation-dsh.ts'
import { CodexConnector } from './federation-codex.ts'
import type { CodexControlAction } from './federation-peer.ts'
import { AntigravityConnector } from './federation-antigravity.ts'
import { CursorConnector } from './federation-cursor.ts'
import { ClaudeConnector } from './federation-claude.ts'
import { ChatGptWorkspaceConnector } from './federation-chatgpt.ts'
import { codexBridgeStatus, grokBridgeStatus } from './desktop-status.ts'

const indexPending = Symbol('index pending')

export interface LocalDeviceIdentity {
  deviceId: string
  deviceName: string
}

/** Coordinates every native runtime installed on this single device. */
export class LocalRuntimeRegistry {
  readonly dsh: DshConnector
  readonly codex: CodexConnector
  readonly antigravity: AntigravityConnector
  readonly cursor: CursorConnector
  readonly claude: ClaudeConnector
  readonly chatgpt: ChatGptWorkspaceConnector
  private readonly adapters: Map<RuntimeId, NativeRuntimeAdapter>
  private readonly permissions: SessionPermissions
  private readonly lastGoodIndex = new Map<RuntimeId, { url: string; sessions: NativeSession[]; at: number }>()
  private readonly scans = new Map<RuntimeId, ReturnType<NativeRuntimeAdapter['index']>>()

  constructor(
    stateDir: string,
    private readonly device: () => LocalDeviceIdentity,
    overrides: Partial<Record<RuntimeId, NativeRuntimeAdapter>> = {},
  ) {
    this.permissions = new SessionPermissions(stateDir)
    this.dsh = (overrides.dsh as DshConnector | undefined) ?? new DshConnector()
    this.codex = (overrides.codex as CodexConnector | undefined) ?? new CodexConnector(undefined, stateDir)
    this.antigravity = (overrides.antigravity as AntigravityConnector | undefined) ?? new AntigravityConnector(undefined, undefined, stateDir)
    this.cursor = (overrides.cursor as CursorConnector | undefined) ?? new CursorConnector(undefined, undefined, undefined, undefined, undefined, stateDir)
    this.claude = (overrides.claude as ClaudeConnector | undefined) ?? new ClaudeConnector(undefined, undefined, stateDir)
    this.chatgpt = (overrides.chatgpt as ChatGptWorkspaceConnector | undefined) ?? new ChatGptWorkspaceConnector(stateDir)
    this.adapters = new Map<RuntimeId, NativeRuntimeAdapter>([
      ['dsh', this.dsh],
      ['codex', this.codex],
      ['antigravity', this.antigravity],
      ['cursor', this.cursor],
      ['claude', this.claude],
      ['chatgpt', this.chatgpt],
    ])
  }

  adapter(runtime: RuntimeId): NativeRuntimeAdapter {
    const found = this.adapters.get(runtime)
    if (!found) throw new Error(`不支持的运行时：${runtime}`)
    return found
  }

  private tagSession(dev: LocalDeviceIdentity, runtime: RuntimeId, session: NativeSession): NativeSession {
    const nativeSessionId = session.nativeSessionId ?? session.id
    const aliases = session.aliases?.length
      ? [...new Set(session.aliases.filter(Boolean).map(a => encodeSessionRef(dev.deviceId, runtime, a)))]
      : undefined
    return {
      ...session,
      id: encodeSessionRef(dev.deviceId, runtime, nativeSessionId),
      nativeSessionId,
      ...(aliases?.length ? { aliases } : {}),
      runtime,
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      capabilities: session.capabilities ?? this.adapter(runtime).capabilities,
    }
  }

  // A peer waits 4s for the whole index. Give slow scans a shorter foreground
  // budget and collect the same promise next time, even if it finished late.
  private async scan(runtime: RuntimeId, adapter: NativeRuntimeAdapter) {
    const scan = this.scans.get(runtime) ?? adapter.index()
    this.scans.set(runtime, scan)
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = false
    try {
      return await Promise.race([
        scan,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { pending = true; reject(indexPending) }, 2500)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
      if (!pending && this.scans.get(runtime) === scan) this.scans.delete(runtime)
    }
  }

  async index(): Promise<{ url: string; runtimes: RuntimeStatus[]; sessions: NativeSession[] }> {
    // Resolve once per refresh. Looking up a device can enumerate the OS network
    // interfaces synchronously, blocking video streams and other adapters' RPCs.
    const dev = this.device()
    const runtimes: RuntimeStatus[] = []
    const desktop = codexBridgeStatus()
    const sessions: NativeSession[] = []
    let dshUrl = ''

    await Promise.all(
      [...this.adapters.entries()].map(async ([runtime, adapter]) => {
        try {
          const res = await this.scan(runtime, adapter)
          if (runtime === 'dsh' && res.url) dshUrl = res.url
          const tagged = res.sessions.map(s => this.tagSession(dev, runtime, s))
          this.lastGoodIndex.set(runtime, { url: res.url ?? '', sessions: tagged, at: Date.now() })
          sessions.push(...tagged)
          const caps = adapter.capabilities
          const workspaceMissingToken = runtime === 'chatgpt' && !this.chatgpt.summary().configured
          runtimes.push({
            runtime,
            label: adapter.label,
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            available: !workspaceMissingToken,
            url: res.url || undefined,
            detail: workspaceMissingToken
              ? (tagged.length ? '已登记代理（未配置 Token）' : '未配置 ChatGPT Workspace Token 和代理')
              : runtime === 'antigravity' && !caps.send
                ? `桌面端只读 · ${tagged.length} 个主会话（安装 agy CLI 后可双向发消息）`
                : runtime === 'cursor' && tagged.some(s => s.grokDesktop)
                  ? `Grok Build 桌面已连接 · ${tagged.filter(s => s.grokDesktop).length} 个可见会话`
                : runtime === 'cursor' && !caps.send
                  ? `Grok Build 桌面端只读 · ${tagged.length} 个主会话（登录 Agent CLI 后可新建对话）`
                  : `在线 · ${tagged.length} 个主会话`,
            capabilities: caps,
            sessionCount: tagged.length,
          })
        } catch (err) {
          const cached = this.lastGoodIndex.get(runtime)
          const loading = err === indexPending
          if (cached && (loading || Date.now() - cached.at < 60_000)) {
            if (runtime === 'dsh' && cached.url) dshUrl = cached.url
            sessions.push(...cached.sessions)
            runtimes.push({
              runtime,
              label: adapter.label,
              deviceId: dev.deviceId,
              deviceName: dev.deviceName,
              available: runtime !== 'chatgpt' || this.chatgpt.summary().configured,
              indexState: loading ? 'loading' : 'cached',
              url: cached.url || undefined,
              detail: `在线（缓存）· ${cached.sessions.length} 个主会话`,
              capabilities: adapter.capabilities,
              sessionCount: cached.sessions.length,
            })
            return
          }
          const probe = loading ? undefined : await adapter.probe?.().catch(() => undefined)
          runtimes.push({
            runtime,
            label: adapter.label,
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            available: probe?.available ?? false,
            url: probe?.url,
            indexState: loading ? 'loading' : probe?.available ? 'error' : undefined,
            detail: loading ? '正在加载会话列表' : (!probe?.available && probe?.detail) || (err instanceof Error ? err.message : String(err)),
            capabilities: adapter.capabilities,
            sessionCount: 0,
          })
        }
      }),
    )

    for (const rt of runtimes) {
      if (rt.runtime === 'codex') rt.desktopBridge = await desktop
      if (rt.runtime === 'cursor') rt.desktopBridge = grokBridgeStatus(rt.indexState ? [] : sessions.filter(s => s.runtime === 'cursor'))
    }
    const order: Record<RuntimeId, number> = { dsh: 1, codex: 2, antigravity: 3, cursor: 4, claude: 5, chatgpt: 6 }
    runtimes.sort((a, b) => order[a.runtime] - order[b.runtime])
    const uniqueSessions = new Map<string, NativeSession>()
    for (const s of sessions) {
      const prev = uniqueSessions.get(s.id)
      if (!prev || (s.updatedAt ?? 0) > (prev.updatedAt ?? 0) || (s.running && !prev.running)) {
        uniqueSessions.set(s.id, s)
      }
    }
    const deduped = [...uniqueSessions.values()]
    deduped.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return { url: dshUrl, runtimes, sessions: deduped }
  }

  // Only search entries from this device's own index. Never accept a file path from a browser or peer.
  async search(ids: string[], query: string) {
    const needle = query.trim().toLowerCase()
    const hits: { id: string; snippet: string }[] = []
    const sessions = new Map([...this.lastGoodIndex.values()].flatMap(index => index.sessions.map(s => [s.id, s] as const)))
    const queue = [...new Set(ids)]
    const signal = AbortSignal.timeout(22_000)
    let skipped = 0
    function match(text: string) {
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) return
      const start = Math.max(0, at - 36)
      const end = at + needle.length + 56
      return (start ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '')
    }
    const worker = async () => {
      while (queue.length && !signal.aborted) {
        const id = queue.shift()!
        const s = sessions.get(id)
        if (!s?.runtime || !s.nativeSessionId) { skipped++; continue }
        const adapter = this.adapter(s.runtime)
        try {
          let snippet: string | undefined
          if (adapter.searchText) {
            snippet = await adapter.searchText(s.nativeSessionId, match, signal)
          } else {
            const view = await adapter.view(s.nativeSessionId, {mode:'matches', query})
            snippet = match(view.live)
            for (let i = view.messages.length - 1; !snippet && i >= 0; i--) snippet = match(view.messages[i]!.text)
            if (!snippet && view.hasMore) skipped++
          }
          if (snippet) hits.push({id, snippet})
        } catch { skipped++ }
      }
    }
    await Promise.all(Array.from({length: 3}, worker))
    return {hits, skipped: skipped + queue.length}
  }

  async models(runtime?: RuntimeId) {
    const dev = this.device()
    const list = runtime ? [[runtime, this.adapter(runtime)] as const] : [...this.adapters.entries()]
    const models: NativeModel[] = []
    let permissionPresets: PermissionPreset[] | undefined
    await Promise.all(
      list.map(async ([rt, adapter]) => {
        try {
          const res = await adapter.models()
          if (rt === 'dsh') permissionPresets = res.permissionPresets
          for (const m of res.models) {
            models.push({ ...m, runtime: rt, deviceId: dev.deviceId })
          }
        } catch {}
      }),
    )
    return { models, ...(permissionPresets ? { permissionPresets } : {}) }
  }

  async view(runtime: RuntimeId, nativeId: string, page?: HistoryRequest): Promise<NativeView> {
    const dev = this.device()
    const adapter = this.adapter(runtime)
    const raw = historyPage(await adapter.view(nativeId, page), page)
    const nativeSessionId = raw.nativeSessionId ?? raw.id ?? nativeId
    const override = runtime === 'dsh' ? undefined : this.permissions.get(runtime, adapter.permissionKey?.(nativeId) ?? nativeId)
    const permissions = raw.permissions ?? override ?? initialPermissions(runtime)
    const unreported = !raw.permissions && !override && (runtime === 'cursor' || runtime === 'claude')
    const nextPermissions = override && raw.permissions && Object.entries(override).some(([key, value]) =>
      value !== undefined && Reflect.get(raw.permissions!, key) !== value) ? override : undefined
    return {
      ...raw,
      permissions,
      ...(unreported ? { permissionsUnreported: true } : {}),
      ...(nextPermissions ? { nextPermissions } : {}),
      id: encodeSessionRef(dev.deviceId, runtime, nativeSessionId),
      nativeSessionId,
      runtime,
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      capabilities: raw.capabilities ?? this.adapter(runtime).capabilities,
    }
  }

  async create(runtime: RuntimeId, options: NativeCreation): Promise<{ id: string }> {
    const dev = this.device()
    if (runtime === 'cursor' && options.cursorSandbox === 'enabled' && this.cursor.capabilities.supportsCursorSandbox === false) {
      throw new Error('此节点不支持 Cursor 沙箱，请选择原生默认设置')
    }
    const created = await this.adapter(runtime).create(options)
    if ((runtime === 'codex' && (options.approvalPolicy || options.approvalsReviewer || options.sandbox)) ||
        (runtime === 'cursor' && (options.cursorMode || options.cursorSandbox || options.cursorTrust || options.cursorApproveMcps)) ||
        (runtime === 'antigravity' && (options.agyMode || options.agySandbox))) {
      this.permissions.set(created.id, initialPermissions(runtime, options)!)
    }
    this.scans.delete(runtime)
    this.lastGoodIndex.delete(runtime)
    return { id: encodeSessionRef(dev.deviceId, runtime, created.id) }
  }

  async send(runtime: RuntimeId, nativeId: string, text: string, requestId: string, mode: 'steer' | 'queue' = 'queue', allowNativeSettings?: boolean, images?: string[]) {
    const adapter = this.adapter(runtime)
    const value = this.permissions.get(runtime, adapter.permissionKey?.(nativeId) ?? nativeId)
    if (images?.length) {
      if (runtime !== 'codex') throw new Error('仅支持 Codex 原生图片')
      return this.codex.send(nativeId, text, requestId, mode, value, allowNativeSettings, undefined, images)
    }
    if (allowNativeSettings) {
      if (runtime !== 'codex') throw new Error('仅支持 Codex 原生队列设置')
      return adapter.send(nativeId, text, requestId, mode, value, true)
    }
    return value ? adapter.send(nativeId, text, requestId, mode, value) : adapter.send(nativeId, text, requestId, mode)
  }

  async withdrawQueued(id: string, queuedSubmissionId: string) {
    const adapter = this.adapter('codex')
    if (!adapter.withdrawQueued) throw new Error('当前 Codex 不支持撤回消息')
    await adapter.withdrawQueued(id, queuedSubmissionId)
    return {ok: true}
  }

  async answerApproval(id: string, key: string, accept: boolean) {
    const adapter = this.adapter('codex')
    if (!adapter.answerApproval) throw new Error('当前 Codex 不支持手动审批')
    await adapter.answerApproval(id, key, accept)
    return { ok: true }
  }

  async setPermissions(runtime: RuntimeId, nativeId: string, input: NativePermissions) {
    const settings = permissionsSchema.parse(input)
    if (settings.runtime !== runtime) throw new Error('权限预设与会话所属平台不匹配')
    const adapter = this.adapter(runtime)
    if (!adapter.capabilities.send) throw new Error('只读会话无法调整权限')
    if (settings.runtime === 'cursor' && settings.cursorSandbox === 'enabled' && adapter.capabilities.supportsCursorSandbox === false) {
      throw new Error('此节点不支持 Cursor 沙箱，请选择原生默认设置')
    }
    if (settings.runtime === 'dsh') {
      if (!adapter.setPermissions) throw new Error('当前 DSH 会话桥不支持权限预设')
      return adapter.setPermissions(nativeId, settings)
    }
    if (settings.runtime === 'codex' && (!settings.approvalPolicy || !settings.sandbox)) {
      throw new Error('请同时指定 Codex 沙箱和审批策略')
    }
    this.permissions.set(adapter.permissionKey?.(nativeId) ?? nativeId, settings)
    return settings
  }

  async controlCodex(id: string, turnId: string, action: CodexControlAction) {
    if (action.kind === 'interrupt') return this.codex.cancel(id, turnId)
    try {
      return await this.codex.send(id, action.text, action.requestId, 'steer', undefined, false, turnId, action.images)
    } catch (error) {
      // Only interactive sends opt in. Audit steers and interrupts stay bound to their original turn.
      if (!action.queueIfCompleted || !(error as {completedBeforeSteer?:boolean})?.completedBeforeSteer) throw error
      return this.send('codex', id, action.text, action.requestId, 'queue', undefined, action.images)
    }
  }

  async cancel(runtime: RuntimeId, nativeId: string) {
    await this.adapter(runtime).cancel(nativeId)
  }

  async rename(runtime: RuntimeId, nativeId: string, title: string): Promise<void> {
    const adapter = this.adapter(runtime)
    if (adapter.rename) await adapter.rename(nativeId, title)
  }

  async setModel(runtime: RuntimeId, nativeId: string, opts: { provider?: string; model: string; effort?: string }) {
    const adapter = this.adapter(runtime)
    if (!adapter.setModel) throw new Error(`当前平台 ${adapter.label} 暂不支持会话内切换模型`)
    const res = await adapter.setModel(nativeId, opts)
    this.scans.delete(runtime)
    this.lastGoodIndex.delete(runtime)
    return res
  }

  async setTeamMode(runtime: RuntimeId, nativeId: string, enabled: boolean) {
    const adapter = this.adapter(runtime)
    if (!adapter.setTeamMode) throw new Error(`当前平台 ${adapter.label} 不支持智能体团队协作开关`)
    return adapter.setTeamMode(nativeId, enabled)
  }

  async setGoal(runtime: RuntimeId, nativeId: string, edit: GoalEdit) {
    const adapter = this.adapter(runtime)
    if (!adapter.setGoal) throw new Error('当前平台不支持编辑原生目标')
    return adapter.setGoal(nativeId, edit)
  }

  async goalAction(runtime: RuntimeId, nativeId: string, action: 'pause' | 'resume' | 'complete' | 'clear') {
    const adapter = this.adapter(runtime)
    if (!adapter.goalAction) throw new Error(`当前平台 ${adapter.label} 暂不支持直接控制原生目标`)
    return adapter.goalAction(nativeId, action)
  }

  async deleteEmpty(runtime: RuntimeId, nativeId: string): Promise<void> {
    const adapter = this.adapter(runtime)
    const key = adapter.permissionKey?.(nativeId) ?? nativeId
    await adapter.deleteEmpty?.(nativeId)
    this.permissions.delete(runtime, key)
    this.scans.delete(runtime)
    this.lastGoodIndex.delete(runtime)
  }

  async watch(byRuntime: Map<RuntimeId, string[]>) {
    await Promise.all(
      [...this.adapters.entries()].map(([rt, adapter]) =>
        adapter.watch(byRuntime.get(rt) ?? []).catch(() => {}),
      ),
    )
  }

  async close() {
    this.permissions.close()
    await Promise.all([...this.adapters.values()].map(a => Promise.resolve(a.close?.())))
  }
}
