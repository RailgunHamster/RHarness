import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AgentRole, CollaborationSpace, NativeView, VisualQaReport } from '../app/federation-types.ts'
import { collectSpaceParticipants, spaceRecipients, type FederationSpaces } from '../app/federation-spaces.ts'

export interface McpFederationBridge {
  spaces: FederationSpaces
  project?(space: CollaborationSpace): CollaborationSpace
  viewSession(sessionRef: string): Promise<NativeView>
  sendToSession(sessionRef: string, text: string, requestId: string, mode?: 'steer' | 'queue'): Promise<void>
  submitSpaceDelivery(spaceId: string, summary: string, actor?: string, trackId?: string): Promise<CollaborationSpace>
  submitSpaceVerdict(spaceId: string, decision: 'approve' | 'rework' | 'ask_user', text: string, actor?: string, trackId?: string, requestId?: string): Promise<CollaborationSpace>
  getEvidence(spaceId: string, trackId?: string): Promise<Record<string, unknown>>
  verifyPreview?(spaceId: string, opts?: { trackId?: string; cwd?: string; port?: number; existingUrl?: string; actor?: string }): Promise<{ report: VisualQaReport; space: CollaborationSpace }>
}

interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const FEDERATION_MCP_TOOLS: McpToolDef[] = [
  {
    name: 'rh_get_task',
    description: '获取协作空间及下属并行任务线的目标、工作目录、状态阶段和返工轮次。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string', description: '协作空间 ID（省略时返回最近活跃空间列表）' },
        track_id: { type: 'string', description: '可选：指定任务线 ID 或名称' },
      },
    },
  },
  {
    name: 'rh_get_requirements',
    description: '获取协作空间全局约束、指定任务线验收标准与协作规则。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        track_id: { type: 'string', description: '可选：指定任务线 ID 或名称' },
      },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_get_participants',
    description: '发现组内的原生对话、执行者、审计员和可选的总负责人。技术沟通可直接用 rh_send_message 指定 sessionRef。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, track_id: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_read_session',
    description: '按需查看已允许共享历史的组内对话。只读用户和助手的可见消息，按 before_seq 向前翻页。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' }, session_ref: { type: 'string' },
        before_seq: { type: 'integer' }, limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
      required: ['space_id', 'session_ref'],
    },
  },
  {
    name: 'rh_get_progress',
    description: '查看协作空间的全部并行任务线进度总览与最新协作动态。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_send_message',
    description: '向协作空间中的指定角色、任务线（track:<id>）或参与者发送正式协作消息，并写入空间动态。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        to: { type: 'string', description: '目标角色、track:<track_id>、sessionRef 或 all' },
        text: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['space_id', 'to', 'text'],
    },
  },
  {
    name: 'rh_read_messages',
    description: '读取协作空间发给当前角色或全体成员的正式协作消息。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, recipient: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_request_help',
    description: '向组内角色请求协助。跨任务协调可指定 coordinator，未指定总负责人时请直接联系对话或询问用户。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        target_role: { type: 'string' },
        request: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['space_id', 'target_role', 'request'],
    },
  },
  {
    name: 'rh_ask_user',
    description: '遇到重要分歧或缺少决策时，暂停流程并向用户提出需要明确答复的问题。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, track_id: { type: 'string' }, question: { type: 'string' }, from: { type: 'string' } },
      required: ['space_id', 'question'],
    },
  },
  {
    name: 'rh_submit_delivery',
    description: '执行者正式提交当前交付成果，立即通知独立审计员开始验收。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, track_id: { type: 'string' }, summary: { type: 'string' }, from: { type: 'string' } },
      required: ['space_id', 'summary'],
    },
  },
  {
    name: 'rh_get_evidence',
    description: '审计员获取待审交付正文、原始任务目标、验收标准和最近协作事件。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, track_id: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_update_criteria',
    description: '新增、更新或豁免协作空间（或指定任务线）的正式验收标准。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        track_id: { type: 'string', description: '可选：指定任务线 ID 时更新该任务线标准，省略则更新空间全局约束' },
        criterion_id: { type: 'string', description: '已有标准 ID（新增时省略）' },
        text: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'met', 'waived'] },
        source: { type: 'string' },
      },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_request_rework',
    description: '审计员发现缺陷后正式要求执行者返工（受空间/任务线最大返工预算约束）。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, track_id: { type: 'string' }, request_id: { type: 'string' }, findings: { type: 'string' }, from: { type: 'string' } },
      required: ['space_id', 'findings'],
    },
  },
  {
    name: 'rh_submit_verdict',
    description: '审计员提交正式验收结论（approve / rework / ask_user）。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        track_id: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'rework', 'ask_user'] },
        request_id: { type: 'string', description: '审计请求中的本轮专属 ID，多人会签必填' },
        text: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['space_id', 'decision', 'text'],
    },
  },
  {
    name: 'rh_verify_preview',
    description: '在隔离预览端口（默认 4319 + 临时状态目录，绝不影响线上 4318）启动候选构建并执行真实无头浏览器视觉与布局回归，返回截图路径与检查清单。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        track_id: { type: 'string', description: '可选：验证指定任务线的隔离 worktree 构建' },
        cwd: { type: 'string', description: '可选：覆盖候选项目目录' },
        port: { type: 'integer', minimum: 1024, maximum: 65535, description: '可选：隔离预览端口（默认 4319）' },
        from: { type: 'string' },
      },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_manage_backlog',
    description: '读取或维护协作空间的持续自迭代待办队列（list / add / update / remove），供协调员/设计师规划下一轮自举任务。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        action: { type: 'string', enum: ['list', 'add', 'update', 'remove'] },
        item_id: { type: 'string' },
        title: { type: 'string' },
        detail: { type: 'string' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        status: { type: 'string', enum: ['queued', 'in_progress', 'done', 'skipped'] },
        track_id: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['space_id', 'action'],
    },
  },
]

function maskToken(token: string): string {
  return token.length > 12 ? `${token.slice(0, 6)}…${token.slice(-4)}` : '••••'
}

/** Streamable HTTP JSON-RPC 2.0 MCP Server exposing all 13 RHarness collaboration tools. */
export class FederationMcpServer {
  private readonly tokenFile: string
  private secret: string

  constructor(
    stateDir: string,
    private readonly bridge: McpFederationBridge,
  ) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.tokenFile = join(stateDir, 'federation-mcp.token')
    this.secret = this.loadOrCreateToken()
  }

  private loadOrCreateToken(): string {
    if (existsSync(this.tokenFile)) {
      const value = readFileSync(this.tokenFile, 'utf8').trim()
      if (/^[a-f0-9]{64}$/.test(value)) return value
    }
    const created = randomBytes(32).toString('hex')
    writeFileSync(this.tokenFile, created + '\n', { mode: 0o600 })
    try { chmodSync(this.tokenFile, 0o600) } catch {}
    return created
  }

  rotateToken(): { token: string; tokenPreview: string } {
    this.secret = randomBytes(32).toString('hex')
    writeFileSync(this.tokenFile, this.secret + '\n', { mode: 0o600 })
    try { chmodSync(this.tokenFile, 0o600) } catch {}
    return { token: this.secret, tokenPreview: maskToken(this.secret) }
  }

  info(baseUrl: string) {
    return {
      url: `${baseUrl.replace(/\/+$/, '')}/orchestrator/standalone/mcp`,
      tokenPreview: maskToken(this.secret),
      enabled: true,
    }
  }

  revealToken(): string {
    return this.secret
  }

  authorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization
    if (typeof auth !== 'string') return false
    const match = /^Bearer\s+([a-f0-9]{64})$/i.exec(auth.trim())
    if (!match) return false
    const a = Buffer.from(match[1]!.toLowerCase(), 'utf8')
    const b = Buffer.from(this.secret, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async handleRpc(payload: unknown): Promise<Record<string, unknown> | null> {
    if (!payload || typeof payload !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }
    }
    const req = payload as { id?: string | number | null; method?: string; params?: Record<string, unknown> }
    const id = req.id ?? null
    const method = String(req.method ?? '')

    if (method === 'notifications/initialized') return null
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'rharness-federation-mcp', version: '0.2.0' },
        },
      }
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: FEDERATION_MCP_TOOLS } }
    }
    if (method === 'tools/call') {
      const name = String(req.params?.name ?? '')
      const args = (req.params?.arguments && typeof req.params.arguments === 'object'
        ? req.params.arguments
        : {}) as Record<string, unknown>
      try {
        const output = await this.callTool(name, args)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          },
        }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          },
        }
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '')
    const requireSpace = () => {
      const id = str('space_id')
      const space = id ? this.bridge.spaces.getSpace(id) : this.bridge.spaces.listSpaces()[0]
      if (!space) throw new Error(id ? `未找到协作空间：${id}` : '当前没有任何协作空间')
      return this.bridge.project?.(space) ?? space
    }

    switch (name) {
      case 'rh_get_task': {
        const id = str('space_id')
        const trackId = str('track_id') || undefined
        if (!id) {
          return {
            spaces: this.bridge.spaces.listSpaces().map(s => ({
              id: s.id, name: s.name, goal: s.goal, cwd: s.cwd, phase: s.phase, round: s.round,
              tracks: (s.tracks ?? []).length,
              participants: collectSpaceParticipants(s).length,
            })),
          }
        }
        const s = requireSpace()
        const tr = trackId ? (s.tracks ?? []).find(t => t.id === trackId || t.name === trackId) : undefined
        return {
          id: s.id, name: s.name, goal: s.goal, cwd: s.cwd, phase: s.phase, round: s.round, question: s.question,
          ...(tr ? { track: tr } : { tracks: (s.tracks ?? []).map(t => ({ id: t.id, name: t.name, goal: t.goal, phase: t.phase, round: t.round })) }),
        }
      }
      case 'rh_get_requirements': {
        const s = requireSpace()
        const trackId = str('track_id') || undefined
        const tr = trackId ? (s.tracks ?? []).find(t => t.id === trackId || t.name === trackId) : undefined
        return {
          space_id: s.id, goal: s.goal, criteria: s.criteria, rules: s.rules,
          ...(tr ? { track_id: tr.id, track_name: tr.name, track_criteria: tr.criteria, track_rules: tr.rules } : {}),
        }
      }
      case 'rh_get_participants': {
        const s = requireSpace()
        const trackId = str('track_id') || undefined
        const tr = trackId ? (s.tracks ?? []).find(t => t.id === trackId || t.name === trackId) : undefined
        return {
          space_id: s.id,
          participants: collectSpaceParticipants(s),
          lead_ref: s.leadRef ?? s.participants.find(p => p.role === 'coordinator')?.sessionRef ?? null,
          history_enabled: Boolean(s.shareHistory),
          shared_roles: s.participants,
          tracks: (tr ? [tr] : (s.tracks ?? [])).map(t => ({
            id: t.id, name: t.name, executor: t.executor, auditors: t.auditors,
          })),
        }
      }
      case 'rh_read_session': {
        if (!str('space_id') || !str('session_ref')) throw new Error('请指定空间和对话')
        const s = requireSpace()
        const ref = str('session_ref')
        // Auditors may be shared with unrelated projects. Only explicitly grouped chats are readable.
        if (!s.shareHistory || !s.tracks?.some(t => t.executor.sessionRef === ref)) {
          throw new Error('该空间未开启历史共享或目标不是组内对话')
        }
        const view = await this.bridge.viewSession(ref)
        const before = typeof args.before_seq === 'number' ? args.before_seq : Infinity
        const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(30, args.limit)) : 10
        const available = view.messages.filter(m => m.seq < before && m.final !== false)
        const messages = available.slice(-limit).map(({ seq, role, at, text }) => ({
          seq, role, at, text: text.slice(0, 4000), truncated: text.length > 4000,
        }))
        return { space_id: s.id, session_ref: ref, running: view.running, goal: view.goal,
          messages, next_before_seq: available.length > limit ? messages[0]?.seq : null }
      }
      case 'rh_get_progress': {
        const s = requireSpace()
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 20
        return {
          space_id: s.id, phase: s.phase, round: s.round,
          tracks: (s.tracks ?? []).map(t => ({
            id: t.id, name: t.name, phase: t.phase, round: t.round, question: t.question,
            executor: t.executor.name, auditors: t.auditors.map(a => a.name),
          })),
          events: s.events.slice(-limit),
        }
      }
      case 'rh_send_message': {
        const s = requireSpace()
        const to = str('to')
        const text = str('text')
        const from = str('from') || 'MCP Agent'
        if (!to || !text) throw new Error('to 和 text 不能为空')
        const targets = spaceRecipients(s, to)
        if (!targets.length) throw new Error('未找到接收对话')
        const recorded = this.bridge.spaces.recordMessage({ spaceId: s.id, from, to, text })
        this.bridge.spaces.addEvent(s.id, 'message_relayed', from, `→ ${to}：${text}`)
        const delivered: string[] = []
        for (const t of targets) {
          await this.bridge.sendToSession(
            t.sessionRef,
            `[RH:SPACE:${s.id}] 来自 ${from} 的协作消息：\n${text}`,
            randomUUID(),
            'queue',
          ).then(() => delivered.push(t.sessionRef)).catch(() => {})
        }
        return { ok: delivered.length === targets.length, message: recorded, delivered }
      }
      case 'rh_read_messages': {
        const s = requireSpace()
        const recipient = str('recipient') || undefined
        return { space_id: s.id, messages: this.bridge.spaces.readMessages(s.id, recipient, true) }
      }
      case 'rh_request_help': {
        const s = requireSpace()
        const targetRole = str('target_role') as AgentRole
        const request = str('request')
        const from = str('from') || '执行者'
        if (!targetRole || !request) throw new Error('target_role 和 request 不能为空')
        const targets = collectSpaceParticipants(s).filter(p => p.role === targetRole)
        if (!targets.length) throw new Error(targetRole === 'coordinator' ? '该空间未指定总负责人' : '未找到协作角色')
        const notified: string[] = []
        this.bridge.spaces.recordMessage({ spaceId: s.id, from, to: targetRole, text: `[协助请求] ${request}` })
        this.bridge.spaces.addEvent(s.id, 'help_requested', from, `请求 ${targetRole} 协助：${request}`)
        for (const t of targets) {
          await this.bridge.sendToSession(
            t.sessionRef,
            `[RH:HELP:${s.id}] 来自 ${from} 的协助请求（空间：${s.name}）：\n${request}`,
            randomUUID(),
            'queue',
          ).then(() => notified.push(t.sessionRef)).catch(() => {})
        }
        return { ok: notified.length === targets.length, notified }
      }
      case 'rh_ask_user': {
        const s = requireSpace()
        const question = str('question')
        const from = str('from') || '智能体'
        const trackId = str('track_id') || undefined
        if (!question) throw new Error('question 不能为空')
        const updated = await this.bridge.submitSpaceVerdict(s.id, 'ask_user', question, from, trackId)
        return { ok: true, phase: updated.phase, question: updated.question }
      }
      case 'rh_submit_delivery': {
        const s = requireSpace()
        const summary = str('summary')
        const from = str('from') || '执行者'
        const trackId = str('track_id') || undefined
        if (!summary) throw new Error('summary 不能为空')
        const updated = await this.bridge.submitSpaceDelivery(s.id, summary, from, trackId)
        return { ok: true, phase: updated.phase, round: updated.round }
      }
      case 'rh_get_evidence': {
        const s = requireSpace()
        const trackId = str('track_id') || undefined
        return this.bridge.getEvidence(s.id, trackId)
      }
      case 'rh_update_criteria': {
        const s = requireSpace()
        const trackId = str('track_id') || undefined
        const statusRaw = str('status')
        const status = statusRaw === 'pending' || statusRaw === 'met' || statusRaw === 'waived' ? statusRaw : undefined
        if (trackId) {
          const updated = this.bridge.spaces.upsertTrackCriterion(s.id, trackId, {
            id: str('criterion_id') || undefined,
            text: str('text') || undefined,
            status,
            source: str('source') || 'MCP 审计员',
            actor: str('source') || 'MCP 审计员',
          })
          const tr = (updated.tracks ?? []).find(t => t.id === trackId)
          return { ok: true, track_id: trackId, criteria: tr?.criteria ?? [] }
        }
        const updated = this.bridge.spaces.upsertCriterion(s.id, {
          id: str('criterion_id') || undefined,
          text: str('text') || undefined,
          status,
          source: str('source') || 'MCP 审计员',
          actor: str('source') || 'MCP 审计员',
        })
        return { ok: true, criteria: updated.criteria }
      }
      case 'rh_request_rework': {
        const s = requireSpace()
        const findings = str('findings')
        const from = str('from') || '审计员'
        const trackId = str('track_id') || undefined
        if (!findings) throw new Error('findings 不能为空')
        const updated = await this.bridge.submitSpaceVerdict(s.id, 'rework', findings, from, trackId, str('request_id') || undefined)
        return { ok: true, phase: updated.phase, round: updated.round }
      }
      case 'rh_submit_verdict': {
        const s = requireSpace()
        const decision = str('decision')
        const text = str('text')
        const from = str('from') || '审计员'
        const trackId = str('track_id') || undefined
        if ((decision !== 'approve' && decision !== 'rework' && decision !== 'ask_user') || !text) {
          throw new Error('decision 须为 approve/rework/ask_user 且 text 不能为空')
        }
        const updated = await this.bridge.submitSpaceVerdict(s.id, decision, text, from, trackId, str('request_id') || undefined)
        return { ok: true, phase: updated.phase, round: updated.round, question: updated.question }
      }
      case 'rh_verify_preview': {
        const s = requireSpace()
        if (!this.bridge.verifyPreview) throw new Error('当前实例未启用隔离预览验证')
        const port = typeof args.port === 'number' && Number.isFinite(args.port) ? Math.floor(args.port) : undefined
        const { report } = await this.bridge.verifyPreview(s.id, {
          trackId: str('track_id') || undefined,
          cwd: str('cwd') || undefined,
          port,
          actor: str('from') || 'MCP 视觉回归门禁',
        })
        return report
      }
      case 'rh_manage_backlog': {
        const s = requireSpace()
        const act = str('action') || 'list'
        const actor = str('from') || 'MCP Agent'
        if (act === 'list') {
          const trackId = str('track_id')
          const tracks = (s.tracks ?? []).filter(t => !t.native && (!trackId || t.id === trackId))
          return { space_id: s.id, tracks: tracks.map(t => ({ track_id: t.id, iterationConfig: t.iterationConfig })),
            iterationConfig: tracks.length === 1 ? tracks[0]?.iterationConfig : undefined,
            backlog: (s.backlog ?? []).filter(item => !trackId || !item.trackId || item.trackId === trackId) }
        }
        if (act === 'add') {
          const priorityRaw = str('priority')
          const priority = priorityRaw === 'high' || priorityRaw === 'low' ? priorityRaw : 'normal'
          const { item, space: updated } = this.bridge.spaces.addBacklogItem(s.id, {
            title: str('title'),
            detail: str('detail'),
            priority,
            trackId: str('track_id') || undefined,
            addedBy: actor,
          })
          return { ok: true, item, backlog: updated.backlog ?? [] }
        }
        if (act === 'update') {
          const itemId = str('item_id')
          if (!itemId) throw new Error('item_id 不能为空')
          const priorityRaw = str('priority')
          const statusRaw = str('status')
          const updated = this.bridge.spaces.updateBacklogItem(s.id, itemId, {
            ...(str('title') ? { title: str('title') } : {}),
            ...(args.detail !== undefined ? { detail: str('detail') } : {}),
            ...(priorityRaw === 'high' || priorityRaw === 'normal' || priorityRaw === 'low' ? { priority: priorityRaw } : {}),
            ...(statusRaw === 'queued' || statusRaw === 'in_progress' || statusRaw === 'done' || statusRaw === 'skipped' ? { status: statusRaw } : {}),
            ...(args.track_id !== undefined ? { trackId: str('track_id') || null } : {}),
          }, actor)
          return { ok: true, backlog: updated.backlog ?? [] }
        }
        if (act === 'remove') {
          const itemId = str('item_id')
          if (!itemId) throw new Error('item_id 不能为空')
          const updated = this.bridge.spaces.removeBacklogItem(s.id, itemId, actor)
          return { ok: true, backlog: updated.backlog ?? [] }
        }
        throw new Error(`未知 backlog 操作：${act}`)
      }
      default:
        throw new Error(`未知 RHarness MCP 工具：${name}`)
    }
  }

  async serveHttp(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    if (!this.authorized(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Bearer MCP token required' } }))
      return
    }
    const response = await this.handleRpc(body)
    if (response === null) {
      res.writeHead(202, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(response))
  }
}
