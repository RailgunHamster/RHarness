import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AgentRole, CollaborationSpace, NativeView } from '../app/federation-types.ts'
import type { FederationSpaces } from '../app/federation-spaces.ts'

export interface McpFederationBridge {
  spaces: FederationSpaces
  viewSession(sessionRef: string): Promise<NativeView>
  sendToSession(sessionRef: string, text: string, requestId: string, mode?: 'steer' | 'queue'): Promise<void>
  submitSpaceDelivery(spaceId: string, summary: string, actor?: string): Promise<CollaborationSpace>
  submitSpaceVerdict(spaceId: string, decision: 'approve' | 'rework' | 'ask_user', text: string, actor?: string): Promise<CollaborationSpace>
  getEvidence(spaceId: string): Promise<Record<string, unknown>>
}

interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const FEDERATION_MCP_TOOLS: McpToolDef[] = [
  {
    name: 'rh_get_task',
    description: '获取协作空间当前的任务目标、工作目录、状态阶段和返工轮次。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string', description: '协作空间 ID（省略时自动返回最近活跃空间列表）' } },
    },
  },
  {
    name: 'rh_get_requirements',
    description: '获取协作空间最新的验收标准列表与协作规则。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_get_participants',
    description: '查看协作空间中所有参与智能体的角色、设备、运行时与原生会话标识。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_get_progress',
    description: '查看协作空间的最新协作动态和各成员进度。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_send_message',
    description: '向协作空间中的指定角色或参与者发送正式协作消息，并写入空间动态。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
        to: { type: 'string', description: '目标角色（executor/auditor/designer/advisor/coordinator/all）或 sessionRef' },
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
    description: '向协作空间内的其他角色（如 designer/advisor）正式发起协助请求。',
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
      properties: { space_id: { type: 'string' }, question: { type: 'string' }, from: { type: 'string' } },
      required: ['space_id', 'question'],
    },
  },
  {
    name: 'rh_submit_delivery',
    description: '执行者正式提交当前交付成果，立即通知独立审计员开始验收。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, summary: { type: 'string' }, from: { type: 'string' } },
      required: ['space_id', 'summary'],
    },
  },
  {
    name: 'rh_get_evidence',
    description: '审计员获取待审交付正文、原始任务目标、验收标准和最近协作事件。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' } },
      required: ['space_id'],
    },
  },
  {
    name: 'rh_update_criteria',
    description: '新增、更新或豁免协作空间的正式验收标准（例如用户在官方端与审计员交流后追加要求）。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string' },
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
    description: '审计员发现缺陷后正式要求执行者返工（受空间最大返工次数约束）。',
    inputSchema: {
      type: 'object',
      properties: { space_id: { type: 'string' }, findings: { type: 'string' }, from: { type: 'string' } },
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
        decision: { type: 'string', enum: ['approve', 'rework', 'ask_user'] },
        text: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['space_id', 'decision', 'text'],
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
      return space
    }

    switch (name) {
      case 'rh_get_task': {
        const id = str('space_id')
        if (!id) {
          return {
            spaces: this.bridge.spaces.listSpaces().map(s => ({
              id: s.id, name: s.name, goal: s.goal, cwd: s.cwd, phase: s.phase, round: s.round, participants: s.participants.length,
            })),
          }
        }
        const s = requireSpace()
        return { id: s.id, name: s.name, goal: s.goal, cwd: s.cwd, phase: s.phase, round: s.round, question: s.question }
      }
      case 'rh_get_requirements': {
        const s = requireSpace()
        return { space_id: s.id, goal: s.goal, criteria: s.criteria, rules: s.rules }
      }
      case 'rh_get_participants': {
        const s = requireSpace()
        return { space_id: s.id, participants: s.participants }
      }
      case 'rh_get_progress': {
        const s = requireSpace()
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 20
        return { space_id: s.id, phase: s.phase, round: s.round, events: s.events.slice(-limit) }
      }
      case 'rh_send_message': {
        const s = requireSpace()
        const to = str('to')
        const text = str('text')
        const from = str('from') || 'MCP Agent'
        if (!to || !text) throw new Error('to 和 text 不能为空')
        const targets = to === 'all'
          ? s.participants
          : s.participants.filter(p => p.role === to || p.sessionRef === to || p.name === to)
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
        return { ok: true, message: recorded, delivered }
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
        const targets = s.participants.filter(p => p.role === targetRole)
        this.bridge.spaces.recordMessage({ spaceId: s.id, from, to: targetRole, text: `[协助请求] ${request}` })
        this.bridge.spaces.addEvent(s.id, 'help_requested', from, `请求 ${targetRole} 协助：${request}`)
        for (const t of targets) {
          await this.bridge.sendToSession(
            t.sessionRef,
            `[RH:HELP:${s.id}] 来自 ${from} 的协助请求（空间：${s.name}）：\n${request}`,
            randomUUID(),
            'queue',
          ).catch(() => {})
        }
        return { ok: true, notified: targets.map(t => t.sessionRef) }
      }
      case 'rh_ask_user': {
        const s = requireSpace()
        const question = str('question')
        const from = str('from') || '智能体'
        if (!question) throw new Error('question 不能为空')
        const updated = await this.bridge.submitSpaceVerdict(s.id, 'ask_user', question, from)
        return { ok: true, phase: updated.phase, question: updated.question }
      }
      case 'rh_submit_delivery': {
        const s = requireSpace()
        const summary = str('summary')
        const from = str('from') || '执行者'
        if (!summary) throw new Error('summary 不能为空')
        const updated = await this.bridge.submitSpaceDelivery(s.id, summary, from)
        return { ok: true, phase: updated.phase, round: updated.round }
      }
      case 'rh_get_evidence': {
        const s = requireSpace()
        return this.bridge.getEvidence(s.id)
      }
      case 'rh_update_criteria': {
        const s = requireSpace()
        const statusRaw = str('status')
        const status = statusRaw === 'pending' || statusRaw === 'met' || statusRaw === 'waived' ? statusRaw : undefined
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
        if (!findings) throw new Error('findings 不能为空')
        const updated = await this.bridge.submitSpaceVerdict(s.id, 'rework', findings, from)
        return { ok: true, phase: updated.phase, round: updated.round }
      }
      case 'rh_submit_verdict': {
        const s = requireSpace()
        const decision = str('decision')
        const text = str('text')
        const from = str('from') || '审计员'
        if ((decision !== 'approve' && decision !== 'rework' && decision !== 'ask_user') || !text) {
          throw new Error('decision 须为 approve/rework/ask_user 且 text 不能为空')
        }
        const updated = await this.bridge.submitSpaceVerdict(s.id, decision, text, from)
        return { ok: true, phase: updated.phase, round: updated.round, question: updated.question }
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
