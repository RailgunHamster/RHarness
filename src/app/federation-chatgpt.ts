import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ChatGptAgentSummary,
  NativeCreation,
  NativeMessage,
  NativeModel,
  NativeRuntimeAdapter,
  NativeSession,
  NativeView,
  RuntimeCapabilities,
} from './federation-types.ts'

export const CHATGPT_WORKSPACE_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: false,
  send: true,
  steer: false,
  queue: true,
  cancel: false,
  create: true,
  nativeOpen: true,
  concurrentControl: true,
}

interface StoredChatGptAgent extends ChatGptAgentSummary {
  createdAt: number
  updatedAt: number
  messages: NativeMessage[]
}

interface StoredChatGptConfig {
  apiToken?: string
  apiBase?: string
  agents: StoredChatGptAgent[]
}

const DELIVERY_LINE = /(?:^|\n)\[RH:DELIVER\]\s*$/

/**
 * Official ChatGPT Workspace Agents connector (`POST /v1/workspace_agents/{id}/trigger`).
 * Never fakes personal chatgpt.com conversations with plain OpenAI API completions.
 */
export class ChatGptWorkspaceConnector implements NativeRuntimeAdapter {
  readonly runtime = 'chatgpt' as const
  readonly label = 'ChatGPT Workspace'
  readonly capabilities = CHATGPT_WORKSPACE_CAPABILITIES

  private readonly file: string
  private state: StoredChatGptConfig
  private sent = new Set<string>()
  private running = new Set<string>()

  constructor(
    stateDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.file = join(stateDir, 'federation-chatgpt.json')
    this.state = this.load()
  }

  private load(): StoredChatGptConfig {
    if (!existsSync(this.file)) return { agents: [] }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StoredChatGptConfig>
      return {
        apiToken: typeof parsed.apiToken === 'string' ? parsed.apiToken : undefined,
        apiBase: typeof parsed.apiBase === 'string' ? parsed.apiBase : undefined,
        agents: Array.isArray(parsed.agents) ? parsed.agents : [],
      }
    } catch {
      return { agents: [] }
    }
  }

  private save() {
    writeFileSync(this.file, JSON.stringify(this.state, null, 2), { mode: 0o600 })
    try { chmodSync(this.file, 0o600) } catch {}
  }

  private token(): string | undefined {
    return this.state.apiToken?.trim() || process.env.RHARNESS_CHATGPT_WORKSPACE_TOKEN?.trim() || undefined
  }

  private apiBase(): string {
    return (this.state.apiBase?.trim() || 'https://api.chatgpt.com').replace(/\/+$/, '')
  }

  summary(): { configured: boolean; agents: ChatGptAgentSummary[] } {
    return {
      configured: !!this.token(),
      agents: this.state.agents.map(({ id, name, workspaceAgentId, conversationKey, conversationUrl, notes }) => ({
        id,
        name,
        workspaceAgentId,
        conversationKey,
        ...(conversationUrl ? { conversationUrl } : {}),
        ...(notes ? { notes } : {}),
      })),
    }
  }

  configure(input: { apiToken?: string; apiBase?: string }) {
    if (input.apiToken !== undefined) this.state.apiToken = input.apiToken.trim() || undefined
    if (input.apiBase !== undefined) this.state.apiBase = input.apiBase.trim() || undefined
    this.save()
    return this.summary()
  }

  registerAgent(input: { id?: string; name: string; workspaceAgentId: string; conversationKey?: string; conversationUrl?: string; notes?: string }): ChatGptAgentSummary {
    const now = Date.now()
    const existing = input.id ? this.state.agents.find(a => a.id === input.id) : undefined
    if (existing) {
      existing.name = input.name.trim()
      existing.workspaceAgentId = input.workspaceAgentId.trim()
      if (input.conversationKey?.trim()) existing.conversationKey = input.conversationKey.trim()
      if (input.conversationUrl !== undefined) existing.conversationUrl = input.conversationUrl.trim() || undefined
      if (input.notes !== undefined) existing.notes = input.notes.trim() || undefined
      existing.updatedAt = now
      this.save()
      return existing
    }
    const created: StoredChatGptAgent = {
      id: `cgpt-${randomUUID().slice(0, 12)}`,
      name: input.name.trim(),
      workspaceAgentId: input.workspaceAgentId.trim(),
      conversationKey: input.conversationKey?.trim() || `rharness-${randomUUID().slice(0, 8)}`,
      conversationUrl: input.conversationUrl?.trim() || undefined,
      notes: input.notes?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      messages: [],
    }
    this.state.agents.push(created)
    this.save()
    return created
  }

  removeAgent(id: string) {
    this.state.agents = this.state.agents.filter(a => a.id !== id)
    this.save()
  }

  /** Record a reply pushed back from the ChatGPT Workspace Agent via RHarness MCP tools. */
  recordReply(id: string, text: string) {
    const agent = this.state.agents.find(a => a.id === id || a.conversationKey === id)
    if (!agent) return
    const turn = Math.max(1, agent.messages.at(-1)?.turn ?? 1)
    agent.messages.push({
      seq: (agent.messages.at(-1)?.seq ?? 0) + 1,
      role: 'assistant',
      text,
      at: Date.now(),
      turn,
      final: true,
    })
    agent.updatedAt = Date.now()
    this.running.delete(agent.id)
    this.save()
  }

  async probe() {
    const hasToken = !!this.token()
    if (!hasToken && !this.state.agents.length) {
      return {
        available: false,
        detail: '未配置 ChatGPT Workspace Agents Token（支持官方 Workspace Agents API + MCP 回传；不伪装个人网页版）',
      }
    }
    return {
      available: hasToken,
      url: 'https://chatgpt.com',
      detail: hasToken
        ? `已配置 ChatGPT Workspace Agents（${this.state.agents.length} 个已关联代理）`
        : '已登记代理，请在“智能体与连接”配置 Workspace Token 后启用触发',
    }
  }

  async index() {
    const sessions: NativeSession[] = this.state.agents.map(a => ({
      id: a.id,
      nativeSessionId: a.id,
      runtime: 'chatgpt',
      title: a.name,
      model: `workspace-agent:${a.workspaceAgentId}`,
      running: this.running.has(a.id),
      url: a.conversationUrl || 'https://chatgpt.com',
      nativeHint: 'ChatGPT Workspace Agent',
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      capabilities: CHATGPT_WORKSPACE_CAPABILITIES,
    }))
    return { url: 'https://chatgpt.com', sessions }
  }

  async models(): Promise<{ models: NativeModel[] }> {
    return {
      models: this.state.agents.map(a => ({
        provider: 'chatgpt-workspace',
        runtime: 'chatgpt',
        id: a.workspaceAgentId,
        name: a.name,
        efforts: [],
      })),
    }
  }

  async view(id: string): Promise<NativeView> {
    const agent = this.state.agents.find(a => a.id === id)
    if (!agent) throw new Error('未找到对应的 ChatGPT Workspace Agent')
    const last = agent.messages.at(-1)
    const isRunning = this.running.has(id)
    const delivered = !isRunning && last?.role === 'assistant' && last.final !== false && DELIVERY_LINE.test(last.text)
      ? last.seq
      : undefined
    return {
      id: agent.id,
      nativeSessionId: agent.id,
      runtime: 'chatgpt',
      title: agent.name,
      model: `workspace-agent:${agent.workspaceAgentId}`,
      running: isRunning,
      url: agent.conversationUrl || 'https://chatgpt.com',
      nativeHint: 'ChatGPT Workspace Agent',
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      capabilities: CHATGPT_WORKSPACE_CAPABILITIES,
      messages: [...agent.messages],
      cursor: last?.seq ?? 0,
      live: '',
      pending: [],
      delivered,
      lastEnd: isRunning ? undefined : last ? 'completed' : undefined,
    }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    const workspaceAgentId = options.model?.trim()
    if (!workspaceAgentId) throw new Error('请填写 ChatGPT Workspace Agent ID')
    const created = this.registerAgent({
      name: options.title?.trim() || `ChatGPT · ${workspaceAgentId.slice(0, 8)}`,
      workspaceAgentId,
    })
    return { id: created.id }
  }

  async send(id: string, text: string, requestId: string): Promise<void> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return
    const agent = this.state.agents.find(a => a.id === id)
    if (!agent) throw Object.assign(new Error('未找到对应的 ChatGPT Workspace Agent'), { notSent: true })
    const token = this.token()
    if (!token) throw Object.assign(new Error('请先配置 ChatGPT Workspace Agents API Token'), { notSent: true })

    this.sent.add(dedup)
    this.running.add(id)
    const turn = (agent.messages.at(-1)?.turn ?? 0) + 1
    agent.messages.push({
      seq: (agent.messages.at(-1)?.seq ?? 0) + 1,
      role: 'user',
      text,
      at: Date.now(),
      turn,
      requestId,
    })
    try {
      const res = await this.fetchImpl(
        `${this.apiBase()}/v1/workspace_agents/${encodeURIComponent(agent.workspaceAgentId)}/trigger`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ conversation_key: agent.conversationKey, input: text }),
          signal: AbortSignal.timeout(25_000),
        },
      )
      const data = await res.json().catch(() => ({})) as { conversation_url?: string; output?: string; error?: { message?: string } }
      if (!res.ok) throw new Error(data.error?.message || `ChatGPT Workspace API ${res.status}`)
      if (typeof data.conversation_url === 'string' && data.conversation_url.startsWith('https://')) {
        agent.conversationUrl = data.conversation_url
      }
      if (typeof data.output === 'string' && data.output.trim()) {
        agent.messages.push({
          seq: (agent.messages.at(-1)?.seq ?? 0) + 1,
          role: 'assistant',
          text: data.output.trim(),
          at: Date.now(),
          turn,
          final: true,
        })
        this.running.delete(id)
      }
      agent.updatedAt = Date.now()
      this.save()
    } catch (err) {
      this.running.delete(id)
      this.sent.delete(dedup)
      throw err
    }
  }

  async cancel(id: string): Promise<void> {
    this.running.delete(id)
  }

  async watch(): Promise<void> {}
}
