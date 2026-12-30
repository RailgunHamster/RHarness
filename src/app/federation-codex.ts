import { ArchiveCache, needsArchive, type HistoryRequest } from './federation-history.ts'
import { codexBridgeStatus } from './desktop-status.ts'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { MessageSearch, scanRecords } from './federation-search.ts'
import { mapSessionFiles } from './federation-index.ts'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { codexPermissionParams } from './federation-permissions.ts'
import { CodexNativeQueue } from './federation-codex-queue.ts'
import { CodexSharedControl, rejectedInactiveTurn } from './federation-codex-shared.ts'
import { validateUploadedImages } from './federation-fs.ts'
import { appendProgress, codexInput, codexUserContent, visibleActivity } from './federation-activity.ts'
import { operationSignals } from './federation-review.ts'
import { boundary, codexSettings, projectCodexGoal, RolloutSettings, RolloutStatus, type CodexGoal } from './federation-codex-state.ts'
import type {
  GoalEdit,
  CodexApproval,
  NativeCreation,
  NativePermissions,
  NativeGoalInfo,
  NativeGoalStep,
  NativeMessage,
  NativeModel,
  NativeRuntimeAdapter,
  NativeSendReceipt,
  NativeSession,
  NativeView,
  RuntimeCapabilities,
} from './federation-types.ts'

export const CODEX_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: true,
  send: true,
  steer: true,
  queue: true,
  cancel: true,
  create: true,
  nativeOpen: true,
  concurrentControl: true,
}

const DELIVERY_LINE = /(?:^|\n)\[RH:DELIVER\]\s*$/
const DELIVERY_HINT =
  '\n\n[RHarness] 此会话已连接独立审计员。仅在正式交付完整成果时，在最终回复末尾单独一行写 [RH:DELIVER]；普通沟通或未完成时不要加此标记。'

// A fresh Store install may only ship codex.exe inside the signed desktop
// package. Look it up asynchronously once for a connected desktop. Invalidate
// a removed binary on update, and keep user overrides ahead of this fallback.
let desktopBinary: string | undefined
let packagedLookup: Promise<void> | undefined
async function findPackagedCodex() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA ||
      !existsSync(join(process.env.LOCALAPPDATA,'RHarness','CodexBridge','bridge.json'))) return
  if (packagedLookup) return packagedLookup
  packagedLookup = (async()=>{
    if ((await codexBridgeStatus()).state !== 'connected') return
    const ps=join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
    const command = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'
    await new Promise<void>(done=>execFile(ps,['-NoProfile','-NonInteractive','-Command',command],
      {windowsHide:true,timeout:10000,encoding:'utf8'},(err,output)=>{
        if (!err && isAbsolute(output.trim())) desktopBinary=join(output.trim(),'app','resources','codex.exe')
        done()
      }))
  })()
  try { await packagedLookup } finally { packagedLookup=undefined }
}

export function findCodexBinary(): string | undefined {
  const override = process.env.RHARNESS_CODEX_COMMAND
  if (override && statSync(override, { throwIfNoEntry: false })?.isFile()) return override
  const executable = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const candidates = [
    ...pathDirs.map(dir => join(dir, executable)),
    join(home, 'plugins', '.plugin-appserver', executable),
    join(home, '.sandbox-bin', executable),
    ...(desktopBinary ? [desktopBinary] : []),
  ]
  return candidates.find(file => isAbsolute(file) && statSync(file, { throwIfNoEntry: false })?.isFile())
}

interface CodexThreadRow {
  id: string
  name?: string | null
  preview?: string | null
  cwd?: string | null
  path?: string | null
  model?: string | null
  reasoningEffort?: string | null
  modelProvider?: string | null
  parentThreadId?: string | null
  status?: { type?: string } | null
  createdAt?: number
  updatedAt?: number
  turns?: CodexTurn[]
}

interface CodexTurn {
  id: string
  status?: string
  items?: CodexItem[]
}

interface CodexItem {
  summary?: string[]
  type: string
  id?: string
  clientId?: string
  text?: string
  phase?: string
  content?: Array<{ type?: string; text?: string }>
  startedAtMs?: number
  completedAtMs?: number
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface CodexLive {
  running: boolean
  live: string
  progress?: string
  lastEnd?: string
  plan?: NativeGoalInfo
  turnId?: string
}

function mapCodexPlanGoal(rawPlan: unknown, fallbackTitle?: string): NativeGoalInfo | undefined {
  if (!Array.isArray(rawPlan) || !rawPlan.length) return undefined
  const steps: NativeGoalStep[] = []
  for (const item of rawPlan) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const label = String(row.step ?? row.title ?? row.content ?? '').trim()
    if (!label) continue
    const stRaw = String(row.status ?? '').toLowerCase()
    const status: NativeGoalStep['status'] =
      stRaw === 'completed' || stRaw === 'done' ? 'done'
        : stRaw === 'in_progress' || stRaw === 'inprogress' ? 'in_progress'
          : 'pending'
    steps.push({ label, status })
  }
  if (!steps.length) return undefined
  const active = steps.find(s => s.status === 'in_progress') ?? steps[0]!
  return {
    objective: fallbackTitle?.trim() || active.label,
    phase: steps.every(s => s.status === 'done') ? 'completed' : 'active',
    steps,
    autonomous: false,
    source: 'Codex',
  }
}

function completedInspection(value: unknown) {
  const v = value as Record<string, unknown>
  if (!v || v.hidden || v.private || v.redacted || v.error || v.success === false || v.status === 'failed') return false
  const exit = v.exit_code ?? v.exitCode
  const type = String(v.type).toLowerCase()
  return (type === 'commandexecution' || type === 'exec_command_end') && exit === 0 &&
    (!v.status || v.status === 'completed' || v.status === 'success')
}

export function projectCodexThread(
  thread: CodexThreadRow,
  liveState?: CodexLive,
): NativeView {
  const messages: NativeMessage[] = []
  let seq = 1
  let turnIndex = 0
  let delivered: number | undefined
  let lastEnd = liveState?.lastEnd
  let goal: NativeGoalInfo | undefined
  let progress = ''
  const activity = operationSignals()

  for (const turn of thread.turns ?? []) {
    turnIndex++
    progress = ''
    delivered = undefined
    let lastAssistant: NativeMessage | undefined
    let candidateDelivery: number | undefined
    let inspected = false
    for (const item of turn.items ?? []) {
      if (turn === thread.turns?.at(-1)) activity.add(item)
      if (completedInspection(item)) inspected = true
      if (item.type === 'userMessage') {
        inspected = false
        const text = (item.content ?? [])
          .filter(part => part.type === 'text' && typeof part.text === 'string')
          .map(part => part.text!)
          .join('\n')
          .trim()
        const user = codexUserContent(text, item.content)
        if (!user.text && !user.images?.length) continue
        const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(text)?.[1]
        messages.push({
          nativeItemId: item.id,
          seq: seq++,
          role: 'user',
          ...user,
          at: item.startedAtMs ?? (thread.updatedAt ?? thread.createdAt ?? Math.floor(Date.now() / 1000)) * 1000,
          turn: turnIndex,
          requestId: rhId ?? item.clientId,
        })
        lastAssistant = undefined
        candidateDelivery = undefined
      } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        const msg: NativeMessage = {
          nativeItemId: item.id,
          seq: seq++,
          role: 'assistant',
          text: item.text,
          ...(inspected ? {inspected:true} : {}),
          ...(progress ? { progress } : {}),
          at: item.completedAtMs ?? item.startedAtMs ?? Date.now(),
          turn: turnIndex,
          final: false,
        }
        messages.push(msg)
        progress = ''
        lastAssistant = msg
        candidateDelivery = DELIVERY_LINE.test(item.text) ? msg.seq : undefined
      } else if ((item.type === 'plan' || item.type === 'functionCall') && (item as { name?: unknown }).name === 'update_plan') {
        const rawArgs = (item as { arguments?: unknown; input?: unknown }).arguments ?? (item as { input?: unknown }).input
        let parsed: Record<string, unknown> | undefined
        if (typeof rawArgs === 'string') { try { parsed = JSON.parse(rawArgs) as Record<string, unknown> } catch {} }
        else if (rawArgs && typeof rawArgs === 'object') parsed = rawArgs as Record<string, unknown>
        const nextGoal = mapCodexPlanGoal(parsed?.plan, typeof parsed?.explanation === 'string' ? parsed.explanation : undefined)
        if (nextGoal) goal = nextGoal
      } else if (item.type === 'plan' && item.text?.trim()) {
        goal = { objective: item.text.trim(), phase: 'active', source: 'Codex', autonomous: false }
      } else {
        progress = appendProgress(progress, visibleActivity(item))
      }
    }
    const turnDone = !turn.status || turn.status === 'completed'
    if (turn.status) lastEnd = turn.status === 'inProgress' ? undefined : turn.status
    if (lastAssistant && turnDone) {
      lastAssistant.final = true
      delivered = candidateDelivery
    } else if (!turnDone) {
      delivered = undefined
    }
  }

  const running = !!(liveState?.running || thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress')
  const title = (thread.name?.trim() || thread.preview?.trim() || `Codex · ${thread.id.slice(0, 8)}`).slice(0, 120)
  return {
    id: thread.id,
    nativeSessionId: thread.id,
    runtime: 'codex',
    title,
    cwd: thread.cwd ?? undefined,
    model: thread.model ?? undefined,
    effort: thread.reasoningEffort ?? undefined,
    running,
    url: `codex://threads/${thread.id}`,
    nativeHint: 'Codex Desktop / CLI',
    createdAt: thread.createdAt ? thread.createdAt * 1000 : undefined,
    updatedAt: (thread.updatedAt ?? thread.createdAt ?? 0) * 1000,
    capabilities: CODEX_CAPABILITIES,
    messages,
    cursor: seq,
    reviewSignal: activity.signal(),
    reviewWork: activity.work(),
    reviewCriteria: activity.criteria(),
    live: running ? (liveState?.live ?? '') : '',
    liveProgress: running ? liveState?.progress || progress : undefined,
    pending: [],
    delivered: running ? undefined : delivered,
    lastEnd,
    ...(goal ? { goal } : {}),
  }
}

const LARGE_ROLLOUT_BYTES = 4 * 1024 * 1024

function extractRolloutText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text.trim()
  if (typeof item.message === 'string') return item.message.trim()
  if (Array.isArray(item.content)) {
    return item.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('\n')
      .trim()
  }
  return ''
}

// One projector for incremental archive reads and fast tail snapshots. A byte offset
// stays attached to the same event when another client appends to the rollout.
function rolloutProjector(thread: CodexThreadRow, liveState?: CodexLive) {
  let activity = operationSignals()
  let inspected = false
  let openTurn: boolean | undefined
  let progress = ''
  let plan: NativeGoalInfo | undefined
  const itemMsgs: NativeMessage[] = []
  const legacyMsgs: NativeMessage[] = []
  const turnIds = new Map<string, number>()
  let turnCounter = 0
  let lastItemAssistant: NativeMessage | undefined
  let lastLegacyAssistant: NativeMessage | undefined
  let localLastEnd = liveState?.lastEnd
  let itemDelivered: number | undefined
  let legacyDelivered: number | undefined

  const turnNoOf = (turnId?: string): number => {
    if (!turnId) return Math.max(1, turnCounter)
    let num = turnIds.get(turnId)
    if (!num) {
      num = ++turnCounter
      turnIds.set(turnId, num)
    }
    return num
  }

  function push(line: string, offset: number) {
    if (!line || !/item_completed|exec_command_end|patch_apply_end|user_message|agent_message|task_start|task_complete|turn_(started|aborted|complete|interrupted|failed)|update_plan|agent_reasoning|summary_text/.test(line)) {
      return
    }
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { return }
    if (!row.payload || typeof row.payload !== 'object') return
    const payload = row.payload as Record<string, unknown>
    const pType = String(payload.type ?? '')
    if (row.type === 'response_item') {
      if (pType === 'function_call' && payload.name === 'update_plan' && typeof payload.arguments === 'string') {
        try {
          const args = JSON.parse(payload.arguments)
          plan = mapCodexPlanGoal(args.plan, args.explanation) ?? plan
        } catch {}
      }
      if (pType === 'reasoning') progress = appendProgress(progress, visibleActivity(payload))
      return
    }
    if (row.type !== 'event_msg') return
    const eventId = typeof row.ordinal === 'number' ? String(row.ordinal) : offset?.toString()
    activity.add(payload, eventId)
    if (completedInspection(payload)) inspected = true
    const state = boundary(pType)
    if (state) {
      openTurn = state.running
      localLastEnd = state.end
      if (state.running) {
        activity = operationSignals()
        inspected = false
        progress = ''
        lastItemAssistant = lastLegacyAssistant = undefined
        itemDelivered = legacyDelivered = undefined
      } else if (state.end === 'completed') {
        if (lastItemAssistant) lastItemAssistant.final = true
        if (lastLegacyAssistant) lastLegacyAssistant.final = true
      } else {
        itemDelivered = legacyDelivered = undefined
      }
      return
    }
    if (pType === 'agent_reasoning') progress = appendProgress(progress, visibleActivity({...payload, type:'summary_text'}))
    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    const at = Number.isFinite(ts) ? ts : (thread.updatedAt ?? thread.createdAt ?? Math.floor(Date.now() / 1000)) * 1000

    if (pType === 'item_completed' && payload.item && typeof payload.item === 'object') {
      const item = payload.item as Record<string, unknown>
      if (!payload.hidden && !payload.private && !payload.redacted) {
        activity.add(item, eventId)
        if (completedInspection(item)) inspected = true
      }
      const iType = String(item.type ?? '')
      const turn = turnNoOf(typeof payload.turn_id === 'string' ? payload.turn_id : undefined)
      if (iType === 'UserMessage') {
        inspected = false
        const user = codexUserContent(extractRolloutText(item), item.content)
        if (!user.text && !user.images?.length) return
        const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(user.text)?.[1]
        itemMsgs.push({ seq: offset, nativeItemId: typeof item.id === 'string' ? item.id : undefined, role: 'user', ...user, at, turn,
          requestId: rhId ?? (typeof item.client_id === 'string' ? item.client_id : undefined) })
        lastItemAssistant = undefined
        itemDelivered = undefined
        localLastEnd = undefined
        progress = ''
      } else if (iType === 'AgentMessage') {
        const text = extractRolloutText(item)
        if (!text) return
        const msg: NativeMessage = { seq: offset, nativeItemId: typeof item.id === 'string' ? item.id : undefined, role: 'assistant', text, at, turn, final: false, ...(inspected ? {inspected:true} : {}), ...(progress ? { progress } : {}) }
        progress = ''
        itemMsgs.push(msg)
        lastItemAssistant = msg
        itemDelivered = DELIVERY_LINE.test(text) ? msg.seq : undefined
      } else {
        progress = appendProgress(progress, visibleActivity(item))
      }
    } else if (pType === 'user_message' || pType === 'agent_message') {
      const text = typeof payload.message === 'string' ? payload.message.trim() : ''
      if (!text && pType !== 'user_message') return
      if (pType === 'user_message') {
        inspected = false
        const user = codexUserContent(text, payload.local_images)
        if (!user.text && !user.images?.length) return
        turnCounter++
        const rhId = /^\[RH:(?:AUDIT|REWORK):([0-9a-f-]{36})\]/i.exec(text)?.[1]
        legacyMsgs.push({ seq: offset, role: 'user', ...user, at, turn: turnCounter, requestId: rhId })
        localLastEnd = undefined
        lastLegacyAssistant = undefined
        legacyDelivered = undefined
      } else {
        const msg: NativeMessage = { seq: offset, role: 'assistant', text, at, turn: Math.max(1, turnCounter), final: false, ...(inspected ? {inspected:true} : {}), ...(progress ? { progress } : {}) }
        progress = ''
        legacyMsgs.push(msg)
        lastLegacyAssistant = msg
        legacyDelivered = DELIVERY_LINE.test(text) ? msg.seq : undefined
      }
    }
  }

  function finish() {
    let chosen = itemMsgs.length ? itemMsgs : legacyMsgs
    // Older threads can switch event formats mid-file. Only collapse adjacent echoes
    // across formats, never two actual repeated prompts in the same format.
    if (itemMsgs.length && legacyMsgs.length) {
      const items = new Set(itemMsgs)
      chosen = []
      for (const message of [...legacyMsgs,...itemMsgs].sort((a,b) => a.seq - b.seq)) {
        const prev = chosen.at(-1)
        if (prev && items.has(prev) !== items.has(message) && prev.role === message.role &&
          prev.text === message.text && Math.abs(prev.at-message.at) <= 2000) {
          const item = items.has(message) ? message : prev
          if (prev.inspected || message.inspected) item.inspected = true
          item.progress ??= prev.progress ?? message.progress
          item.images ??= prev.images ?? message.images
          chosen[chosen.length-1] = item
        } else chosen.push(message)
      }
    }
    const chosenLast = itemMsgs.length ? lastItemAssistant : lastLegacyAssistant
    if (chosenLast && localLastEnd === 'completed') chosenLast.final = true
    const delivered = localLastEnd === 'completed' ? itemMsgs.length ? itemDelivered : legacyDelivered : undefined
    return {messages:chosen, lastEnd:localLastEnd, delivered, progress, plan, openTurn, reviewSignal: activity.signal(), reviewWork: activity.work(), reviewCriteria: activity.criteria()}
  }
  return {push, finish}
}

export async function readCodexArchive(thread: CodexThreadRow, file: string) {
  const projector = rolloutProjector(thread)
  await scanRecords(file, AbortSignal.timeout(26000), /user_message|agent_message|item_completed|task_start|task_complete|turn_(?:started|aborted|complete|interrupted|failed)|agent_reasoning|response_item.*reasoning/, (line, offset) => {
    projector.push(line, offset + 1)
  })
  return projector.finish().messages
}

// Keep assistant messages as separators for cross-format echo detection, but skip
// the tool, plan and reasoning events that dominate long rollouts.
export async function readCodexPrompts(thread: CodexThreadRow, file: string) {
  const projector = rolloutProjector(thread)
  await scanRecords(file, AbortSignal.timeout(26000), /user_message|agent_message|item_completed/, (line, offset) => {
    if (/user_message|agent_message|UserMessage|AgentMessage/.test(line)) projector.push(line, offset + 1)
  })
  return projector.finish().messages.filter(m => m.role === 'user')
    .map(({seq, role, at, text, requestId, turn}) => ({seq, role, at, text:text.slice(0,240), requestId, turn}))
}

/**
 * Fast tail reader for large Codex rollout `.jsonl` files (tens to hundreds of MB).
 * Avoids asking `codex app-server` to serialize hundreds of MB over a single stdio JSON-RPC line.
 */
export function projectCodexRolloutTail(
  thread: CodexThreadRow,
  filePath: string,
  liveState?: CodexLive,
  paged: boolean | 'preview' = false,
): NativeView {
  const st = statSync(filePath)
  const windows = paged ? [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024, 24 * 1024 * 1024] : [8 * 1024 * 1024, 24 * 1024 * 1024]
  let messages: NativeMessage[] = []
  let hasMore = false
  let lastEnd = liveState?.lastEnd
  let delivered: number | undefined

  let openTurn: boolean | undefined
  let progress = ''
  let plan: NativeGoalInfo | undefined
  let reviewSignal: NativeView['reviewSignal']
  let reviewWork: NativeView['reviewWork']
  let reviewCriteria: string | undefined
  for (const winBytes of windows) {
    progress = ''
    openTurn = undefined
    const readSize = Math.min(st.size, winBytes)
    hasMore = st.size > readSize
    const buf = Buffer.alloc(readSize)
    const fd = openSync(filePath, 'r')
    try {
      readSync(fd, buf, 0, readSize, st.size - readSize)
    } finally {
      closeSync(fd)
    }
    // Split on bytes first so that a cut inside a multibyte character cannot move the cursor.
    const first = hasMore ? buf.indexOf(10) + 1 : 0
    if (hasMore && !first) continue
    const parser = rolloutProjector(thread, liveState)
    let offset = st.size - readSize + first
    for (const line of buf.toString('utf8', first).split('\n')) {
      // Background review and UI navigation must refer to the same byte, even after the tail slides.
      parser.push(line, offset + 1)
      offset += Buffer.byteLength(line) + 1
    }
    const result = parser.finish()
    messages = result.messages.slice(-160)
    lastEnd = result.lastEnd
    delivered = result.delivered
    progress = result.progress
    plan = result.plan
    openTurn = result.openTurn
    reviewSignal = result.reviewSignal
    reviewWork = result.reviewWork
    reviewCriteria = result.reviewCriteria
    hasMore ||= result.messages.length > messages.length
    if (messages.length >= (paged === 'preview' ? 1 : paged ? 12 : 6) || !hasMore) break
  }

  const running = !!(liveState?.running || thread.status?.type === 'active' || openTurn)
  const title = (thread.name?.trim() || thread.preview?.trim() || `Codex · ${thread.id.slice(0, 8)}`).slice(0, 120)
  const lastSeq = messages.at(-1)?.seq ?? 0
  return {
    id: thread.id,
    nativeSessionId: thread.id,
    runtime: 'codex',
    title,
    cwd: thread.cwd ?? undefined,
    model: thread.model ?? undefined,
    effort: thread.reasoningEffort ?? undefined,
    running,
    url: `codex://threads/${thread.id}`,
    nativeHint: 'Codex Desktop / CLI',
    createdAt: thread.createdAt ? thread.createdAt * 1000 : undefined,
    updatedAt: (thread.updatedAt ?? thread.createdAt ?? 0) * 1000,
    capabilities: CODEX_CAPABILITIES,
    messages,
    cursor: lastSeq + 1,
    sequenceSpace: ['codex-bytes-v1', st.ino, st.birthtimeMs].join(':'),
    reviewSignal,
    reviewWork,
    reviewCriteria,
    goal: plan,
    liveProgress: running ? liveState?.progress || progress : undefined,
    live: running ? (liveState?.live ?? '') : '',
    pending: [],
    delivered: running ? undefined : delivered,
    lastEnd,
    hasMore,
  }
}

/** Persistent JSON-RPC stdio client for `codex app-server`. Starts lazily and recovers on crash. */
export class CodexConnector implements NativeRuntimeAdapter {
  readonly runtime = 'codex' as const
  readonly label = 'Codex'
  readonly capabilities = CODEX_CAPABILITIES

  private proc?: ChildProcess
  private ready?: Promise<void>
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private approvals = new Map<string, {
    threadId: string; requestId: string | number; request: CodexApproval; permissions?: unknown
  }>()
  private loaded = new Set<string>()
  private watched = new Set<string>()
  private sent = new Map<string, NativeSendReceipt | void>()
  private readonly nativeQueue: CodexNativeQueue
  private readonly shared = new CodexSharedControl(undefined, () => this.findBinary())
  private live = new Map<string, CodexLive>()
  private activity = new RolloutStatus()
  private settings = new RolloutSettings()
  private sessionSettings = new Map<string, ReturnType<typeof codexSettings>>()
  private archives = new ArchiveCache()
  private promptArchives = new ArchiveCache()
  private rolloutPaths = new Map<string, string>()
  private writes = new Map<string, Promise<unknown>>()
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private sending = new Map<string, Promise<void | NativeSendReceipt>>()
  private goals = new Map<string, NativeGoalInfo | null>()
  private search = new MessageSearch()
  private compressed = new Map<string, {stamp: string; settings: ReturnType<typeof codexSettings>}>()
  private modelOverrides = new Map<string, { model: string; effort?: string }>()
  private rolloutCache = new Map<string, { mtimeMs: number; size: number; view: NativeView }>()
  private lastIndexCache?: { at: number; sessions: NativeSession[] }
  private closed = false

  constructor(private readonly findBinary: () => string | undefined = findCodexBinary, private readonly stateDir?: string) {
    this.nativeQueue = new CodexNativeQueue((method, params, timeout) => this.rpc(method, params, timeout), stateDir)
  }

  async probe() {
    const bin = this.findBinary()
    if (!bin && this.findBinary !== findCodexBinary) return { available: false, detail: '本机未检测到 codex 可执行文件' }
    try {
      await this.ensureStarted()
      return { available: true, detail: '已通过 codex app-server 连接本地 Codex 原生线程' }
    } catch (err) {
      return { available: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Codex 连接器已关闭'))
    if (this.ready && this.proc && !this.proc.killed) return this.ready
    let bin = this.findBinary()
    if (!bin && this.findBinary === findCodexBinary && process.platform === 'win32') {
      await findPackagedCodex()
      if (this.closed) throw new Error('Codex 连接器已关闭')
      if (this.ready && this.proc && !this.proc.killed) return this.ready
      bin = this.findBinary()
    }
    if (!bin) throw Object.assign(new Error('本机未安装 Codex CLI / App Server'), { notSent: true })

    this.ready = (async () => {
      const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      this.proc = child
      this.nativeQueue.resetConnection()
      const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity })
      rl.on('line', line => {
        if (!line.trim()) return
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) as Record<string, unknown> } catch { return }
        // Server requests and responses have independent JSON-RPC id spaces.
        if (typeof msg.method === 'string' && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
          if (this.proc === child) this.onServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>)
          return
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (!entry) return
          this.pending.delete(msg.id)
          clearTimeout(entry.timer)
          if (msg.error) {
            const errObj = msg.error as { message?: string; code?: number }
            entry.reject(Object.assign(new Error(errObj.message || 'Codex app-server error'), {code: errObj.code}))
          } else {
            entry.resolve(msg.result)
          }
          return
        }
        this.onNotification(String(msg.method ?? ''), (msg.params ?? {}) as Record<string, unknown>)
      })
      child.on('exit', () => {
        if (this.proc === child) {
          this.proc = undefined
          this.ready = undefined
          this.clearIdleTimers()
          this.loaded.clear()
          this.live.clear()
          this.goals.clear()
          this.approvals.clear()
        }
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer)
          entry.reject(new Error('Codex app-server 已断开'))
          this.pending.delete(id)
        }
      })
      child.on('error', () => {
        if (this.proc === child) {
          this.proc = undefined
          this.ready = undefined
        }
      })
      await this.rawRpc('initialize', {
        clientInfo: { name: 'rharness', version: '0.2.0' },
        capabilities: { experimentalApi: true },
      }, 15_000)
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n')
    })()
    this.ready.catch(() => { this.ready = undefined })
    return this.ready
  }

  private onServerRequest(requestId: string | number, method: string, params: Record<string, unknown>) {
    const kind = method === 'item/commandExecution/requestApproval' ? 'command'
      : method === 'item/fileChange/requestApproval' ? 'files'
      : method === 'item/permissions/requestApproval' ? 'permissions' : undefined
    const { threadId, startedAtMs: _started, ...details } = params
    if (!kind || typeof threadId !== 'string') {
      this.proc?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'Unsupported client request' } }) + '\n')
      return
    }
    const key = randomUUID()
    this.approvals.set(key, { threadId, requestId, permissions: params.permissions,
      request: { key, kind, details: JSON.stringify(details, null, 2) } })
  }

  private clearApprovals(threadId: string, requestId?: unknown) {
    for (const [key, record] of this.approvals) {
      if (record.threadId === threadId && (requestId === undefined || record.requestId === requestId)) this.approvals.delete(key)
    }
  }

  async answerApproval(id: string, key: string, accept: boolean) {
    const pending = this.approvals.get(key)
    if (!pending || pending.threadId !== id) throw new Error('该审批已失效或不属于当前会话')
    const stdin = this.proc?.stdin
    if (!stdin?.writable) throw new Error('Codex app-server 已断开')
    // The browser can only answer the original request. Never accept a grant profile from the client.
    const result = pending.request.kind === 'permissions'
      ? { permissions: accept ? pending.permissions : {}, scope: 'turn' }
      : { decision: accept ? 'accept' : 'decline' }
    this.approvals.delete(key)
    await new Promise<void>((resolve, reject) => {
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id: pending.requestId, result }) + '\n', err => err ? reject(err) : resolve())
    })
  }

  private onNotification(method: string, params: Record<string, unknown>) {
    const threadId = typeof params.threadId === 'string'
      ? params.threadId
      : typeof (params.thread as { id?: unknown } | undefined)?.id === 'string'
        ? (params.thread as { id: string }).id
        : undefined
    if (!threadId) return
    if (method === 'serverRequest/resolved') this.clearApprovals(threadId, params.requestId)
    if (['turn/completed', 'turn/aborted', 'turn/interrupted', 'thread/closed'].includes(method)) {
      this.clearApprovals(threadId)
      if (method !== 'thread/closed') this.releaseWhenIdle(threadId)
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      this.goals.set(threadId, method === 'thread/goal/cleared' ? null : projectCodexGoal(params.goal as CodexGoal) ?? null)
      return
    }
    const state: CodexLive = this.live.get(threadId) ?? { running: false, live: '' }
    if (method === 'thread/status/changed') {
      const status = (params.status as { type?: string })?.type
      if (status === 'active') state.running = true
      if (status === 'idle' || status === 'systemError') state.running = false
      this.live.set(threadId, state)
    } else if (method === 'turn/plan/updated') {
      state.plan = mapCodexPlanGoal(params.plan, typeof params.explanation === 'string' ? params.explanation : undefined)
      this.live.set(threadId, state)
    } else if (method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
      state.progress = appendProgress(state.progress, params.delta, true)
      this.live.set(threadId, state)
    } else if (method === 'item/completed') {
      if ((params.item as CodexItem)?.type === 'agentMessage') {
        state.live = ''
        state.progress = ''
      } else state.progress = appendProgress(state.progress, visibleActivity(params.item))
      this.live.set(threadId, state)
    } else if (method === 'turn/started') {
      state.turnId = (params.turn as CodexTurn)?.id
      state.progress = ''
      state.plan = undefined
      state.running = true
      state.live = ''
      state.lastEnd = undefined
      this.live.set(threadId, state)
    } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      state.running = true
      state.live += params.delta
      this.live.set(threadId, state)
    } else if (method === 'turn/completed') {
      const status = (params.turn as { status?: string } | undefined)?.status ?? 'completed'
      state.running = false
      state.live = ''
      state.lastEnd = status === 'completed' ? 'completed' : status
      this.live.set(threadId, state)
    } else if (['turn/aborted', 'turn/interrupted', 'thread/closed'].includes(method)) {
      if (method === 'thread/closed') this.loaded.delete(threadId)
      state.running = false
      state.live = ''
      if (method !== 'thread/closed') state.lastEnd = 'aborted'
      this.live.set(threadId, state)
    }
  }

  private rawRpc<T>(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(Object.assign(new Error('Codex app-server 未运行'), { notSent: true }))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex 请求超时 (${method})`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.proc!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', err => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(Object.assign(new Error(err.message), { notSent: true }))
        }
      })
    })
  }

  private async rpc<T>(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    await this.ensureStarted()
    return this.rawRpc<T>(method, params, timeoutMs)
  }

  private async listThreads() {
    const threads: CodexThreadRow[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    // Indexed metadata avoids asking Codex to repair JSONL files on each poll.
    // Allow a regular listing to populate a new or empty native index.
    let indexed = true
    for (;;) {
      const page: { data: CodexThreadRow[]; nextCursor?: string | null } = await this.rpc('thread/list', {
        limit: 200, sortKey: 'updated_at', modelProviders: [], useStateDbOnly: indexed, cursor,
      }, 6_000)
      if (!Array.isArray(page.data)) throw new Error('Codex 返回的会话列表无效')
      if (!cursor && indexed && !page.data.length && !page.nextCursor) {
        indexed = false
        continue
      }
      for (const t of page.data) if (t.id && !t.parentThreadId) threads.push(t)
      if (!page.nextCursor) return threads
      if (seen.has(page.nextCursor)) throw new Error('Codex 会话列表分页游标重复')
      seen.add(page.nextCursor)
      cursor = page.nextCursor
    }
  }

  async index() {
    let threads: CodexThreadRow[]
    try {
      threads = await this.listThreads()
    } catch (err) {
      if (this.lastIndexCache && Date.now() - this.lastIndexCache.at < 60_000) {
        return { url: 'codex://', sessions: this.lastIndexCache.sessions }
      }
      throw err
    }
    const byId = new Map<string, NativeSession>()
    const states = await mapSessionFiles(threads, t => this.isRunning(t))
    this.rolloutPaths.clear()
    for (const [index, t] of threads.entries()) {
      const updatedAt = (t.updatedAt ?? t.createdAt ?? 0) * 1000
      const running = states[index]!
      const prev = byId.get(t.id)
      if (!prev || updatedAt > (prev.updatedAt ?? 0) || (running && !prev.running)) {
        if (t.path) this.rolloutPaths.set(t.id, t.path)
        byId.set(t.id, {
          id: t.id,
          nativeSessionId: t.id,
          runtime: 'codex',
          title: (t.name?.trim() || t.preview?.trim() || `Codex · ${t.id.slice(0, 8)}`).slice(0, 120),
          cwd: t.cwd ?? undefined,
          model: t.model ?? undefined,
          running,
          url: `codex://threads/${t.id}`,
          nativeHint: 'Codex Desktop / CLI',
          createdAt: t.createdAt ? t.createdAt * 1000 : undefined,
          updatedAt,
          capabilities: CODEX_CAPABILITIES,
        })
      }
    }
    this.activity.retain(new Set(this.rolloutPaths.values()))
    const sessions = [...byId.values()]
    this.lastIndexCache = { at: Date.now(), sessions }
    return { url: 'codex://', sessions }
  }

  async searchText(id: string, match: (text: string) => string | undefined, signal: AbortSignal) {
    const path = this.rolloutPaths.get(id)
    if (!path) throw new Error('Codex 未提供本地记录')
    const log = existsSync(path) ? path : path + '.zst'
    return this.search.find(log, signal, /user_message|agent_message|item_completed/, line => {
      let row
      try { row = JSON.parse(line) } catch { return }
      if (row?.type !== 'event_msg') return
      const p = row.payload
      if (p?.type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(p.item?.type)) {
        const text = extractRolloutText(p.item)
        return p.item.type === 'UserMessage' ? codexUserContent(text, []).text : text
      }
      if (typeof p?.message !== 'string') return
      if (p.type === 'user_message') return codexUserContent(p.message, []).text
      if (p.type === 'agent_message') return p.message
    }, match)
  }

  private async readSettings(path?: string) {
    if (!path || existsSync(path)) return this.settings.get(path)
    const file = path + '.zst'
    const info = statSync(file, {throwIfNoEntry:false})
    if (!info?.isFile()) return {}
    const stamp = info.size + ':' + info.mtimeMs
    const saved = this.compressed.get(file)
    if (saved?.stamp === stamp) return saved.settings
    let settings: ReturnType<typeof codexSettings> = {}
    await scanRecords(file, AbortSignal.timeout(8000), /"turn_context"/, line => {
      try {
        const row = JSON.parse(line)
        if (row.type === 'turn_context' && row.payload) settings = codexSettings(row.payload)
      } catch { /* interrupted write */ }
    })
    if (this.compressed.size >= 128) this.compressed.clear()
    this.compressed.set(file, {stamp, settings})
    return settings
  }

  async models() {
    const res = await this.rpc<{
      data?: Array<{
        id: string
        displayName?: string
        defaultReasoningEffort?: string
        supportedReasoningEfforts?: Array<{ reasoningEffort: string }>
      }>
    }>('model/list', {}, 8_000)
    const models: NativeModel[] = (res.data ?? []).map(m => ({
      provider: 'codex',
      runtime: 'codex',
      id: m.id,
      name: m.displayName || m.id,
      efforts: (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort),
      defaultEffort: m.defaultReasoningEffort,
    }))
    return { models }
  }

  private async isRunning(thread: CodexThreadRow) {
    return !!(this.live.get(thread.id)?.running || thread.status?.type === 'active' ||
      ((await this.activity.get(thread.path))?.running ?? (thread.turns?.at(-1)?.status === 'inProgress')))
  }

  private readFromRolloutCached(thread: CodexThreadRow, paged: boolean | 'preview' = false): NativeView | undefined {
    const filePath = thread.path?.trim()
    if (!filePath) return undefined
    const st = statSync(filePath, { throwIfNoEntry: false })
    if (!st?.isFile()) return undefined
    const key = paged ? String(paged) + ':' + thread.id : thread.id
    const cached = this.rolloutCache.get(key)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.view
    // Preview and live requests can arrive together. They share byte offsets and parser.
    if (paged) {
      const other = this.rolloutCache.get((paged === 'preview' ? 'true:' : 'preview:') + thread.id)
      if (other && other.mtimeMs === st.mtimeMs && other.size === st.size &&
        (paged === 'preview' || !other.view.hasMore || other.view.messages.length >= 12)) return other.view
    }
    const view = projectCodexRolloutTail({ ...thread, status: null }, filePath, undefined, paged)
    if (this.rolloutCache.size >= 64) this.rolloutCache.delete(this.rolloutCache.keys().next().value!)
    this.rolloutCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, view })
    return view
  }

  private applyModelOverride(id: string, view: NativeView): NativeView {
    const approvalRequests = [...this.approvals.values()].filter(a => a.threadId === id).map(a => a.request)
    if (approvalRequests.length) view = { ...view, approvalRequests }
    const ov = this.modelOverrides.get(id)
    if (!ov) return view
    if (!view.model || !view.messages.length) return { ...view, model: ov.model, effort: ov.effort }
    if (ov.model === view.model && (!ov.effort || ov.effort === view.effort)) return view
    return { ...view, nextModel: ov }
  }

  private async nativeGoal(id: string) {
    const res = await this.rpc<{goal: CodexGoal | null}>('thread/goal/get', {threadId: id}, 5_000)
    if (!res || !('goal' in res)) throw new Error('当前 Codex 版本不支持目标接口')
    const goal = projectCodexGoal(res.goal)
    this.goals.set(id, goal ?? null)
    return goal
  }

  private async writeGoal(id: string, change: Record<string, unknown>) {
    const res = await this.rpc<{goal: CodexGoal}>('thread/goal/set', {threadId: id, origin: 'user', ...change})
    const goal = projectCodexGoal(res.goal)
    if (!goal) throw new Error('Codex 未返回保存后的目标')
    this.goals.set(id, goal)
    return goal
  }

  async setGoal(id: string, edit: GoalEdit) {
    const current = await this.nativeGoal(id)
    if (current?.id !== edit.expected?.id || current?.objective !== edit.expected?.objective) {
      throw new Error('目标已更新，请重新打开编辑器')
    }
    return this.writeGoal(id, {objective: edit.objective, ...(!current ? {status:'active'} : {})})
  }

  async goalAction(id: string, action: 'pause' | 'resume' | 'complete' | 'clear') {
    if (!await this.nativeGoal(id)) throw new Error('当前会话没有可操作的目标')
    if (action === 'clear') {
      await this.rpc('thread/goal/clear', { threadId: id })
      this.goals.set(id, null)
      return { ok: true as const }
    }
    const goal = await this.writeGoal(id, {status: {pause:'paused', resume:'active', complete:'complete'}[action]})
    return { ok: true as const, goal }
  }

  async view(id: string, page?: HistoryRequest): Promise<NativeView> {
    let path = this.rolloutPaths.get(id)
    if (!path && (page?.mode === 'preview' || needsArchive(page))) {
      const meta = await this.rpc<{ thread: CodexThreadRow }>('thread/read', { threadId: id, includeTurns: false }, 5000).catch(() => undefined)
      path = meta?.thread?.path?.trim()
      if (path) this.rolloutPaths.set(id,path)
    }
    const session = this.lastIndexCache?.sessions.find(s => s.id === id)
    if (path && page && (page.mode === 'preview' || needsArchive(page))) {
      const thread = {id, path, name:session?.title, cwd: session?.cwd, updatedAt:session?.updatedAt ? session.updatedAt / 1000 : undefined}
      const fast = page.mode === 'prompts' ? undefined : this.readFromRolloutCached(thread, 'preview')
      if (needsArchive(page) || (!fast && existsSync(path + '.zst'))) {
        const log = existsSync(path) ? path : path + '.zst'
        const messages = page.mode === 'prompts'
          ? await this.promptArchives.get(log, () => readCodexPrompts(thread, log))
          : await this.archives.get(log, () => readCodexArchive(thread, log))
        return { ...session, ...fast, id, title: session?.title ?? id, running: false, messages,
          cursor: messages.at(-1)?.seq ?? 0, hasMore: false, live: '', pending: [] }
      }
      if (fast?.messages.length) return { ...fast, ...session, ...this.sessionSettings.get(id), running: !!(session?.running || fast.running) }
    }
    const [base, goalEditSupported, queue, sharedTurn] = await Promise.all([
      this.readView(id, !!page), this.nativeGoal(id).then(() => true, () => false),
      this.nativeQueue.list(id).catch(() => undefined),
      this.loaded.has(id) ? undefined : this.shared.activeTurn(id),
    ])
    const live = this.live.get(id)
    const goal = this.goals.get(id)
    const plan = live?.plan ?? base.goal
    const codexSharedTurnId = this.loaded.has(id) ? undefined : sharedTurn?.id
    const running = !!codexSharedTurnId || base.running || !!live?.running
    const external = !codexSharedTurnId && !this.loaded.has(id) && (running || !!queue?.length)
    return this.applyModelOverride(id, {
      ...base, running, delivered: running || queue?.length ? undefined : base.delivered,
      ...(queue ? {codexQueue: queue, pending: queue.map(item => item.id)} : {}),
      ...(codexSharedTurnId ? {codexSharedTurnId, capabilities: CODEX_CAPABILITIES} : {}),
      ...(codexSharedTurnId && sharedTurn?.native ? {codexNativeSocket:true} : {}),
      ...(external ? {codexExternal: true, capabilities: {...CODEX_CAPABILITIES, steer: false, cancel: false}} : {}),
      lastEnd: running ? undefined : base.lastEnd ?? live?.lastEnd,
      live: running ? live?.live || base.live : '',
      liveProgress: running ? live?.progress || base.liveProgress : undefined,
      goal: goal ? { ...goal, ...(plan?.steps ? {steps: plan.steps} : {}) } : plan,
      goalEditSupported, goalControlSupported: goalEditSupported && !!goal,
    })
  }

  private async readView(id: string, paged = false): Promise<NativeView> {
    // 1. Fetch lightweight metadata (~1ms) to check rollout size before asking app-server to parse 100MB+ files.
    const meta = await this.rpc<{ thread: CodexThreadRow }>('thread/read', { threadId: id, includeTurns: false }, 5_000).catch(() => undefined)
    const metaPath = meta?.thread?.path?.trim() || this.rolloutPaths.get(id)
    if (metaPath) this.rolloutPaths.set(id, metaPath)
    const settings = { ...this.sessionSettings.get(id), ...await this.readSettings(metaPath).catch(() => ({})) }
    const current = (view: NativeView): NativeView => ({
      ...view, ...settings,
      model: meta?.thread?.model || settings.model || view.model,
      effort: meta?.thread?.reasoningEffort || settings.effort || view.effort,
    })
    if (paged && metaPath && !existsSync(metaPath) && existsSync(metaPath + '.zst')) {
      const log = metaPath + '.zst'
      const messages = await this.archives.get(log, () => readCodexArchive(meta?.thread ?? {id}, log))
      return current({id, title:meta?.thread?.name ?? id, messages, running:false, pending:[], live:'', cursor:messages.at(-1)?.seq ?? 0})
    }
    if ((meta?.thread || paged) && metaPath) {
      const st = statSync(metaPath, { throwIfNoEntry: false })
      if (st?.isFile() && (paged || st.size > LARGE_ROLLOUT_BYTES)) {
        const thread = {id, ...meta?.thread, path:metaPath}
        const fast = this.readFromRolloutCached(thread, paged)
        if (fast && (!paged || fast.messages.length)) return current({ ...fast, running: await this.isRunning(thread) || fast.running })
        if (paged && fast?.hasMore) {
          const messages = await this.archives.get(metaPath, () => readCodexArchive(thread,metaPath))
          if (messages.length) return current({...fast,messages,hasMore:false,cursor:messages.at(-1)!.seq + 1})
        }
      }
    }
    try {
      const res = await this.rpc<{ thread: CodexThreadRow }>('thread/read', { threadId: id, includeTurns: true }, 8_000)
      const thread = { ...res.thread, path: res.thread.path ?? metaPath }
      const running = await this.isRunning(thread)
      return current({ ...projectCodexThread(thread, { running, live: '' }), running })
    } catch (err) {
      if (meta?.thread) {
        const fallback = this.readFromRolloutCached(meta.thread, paged)
        if (fallback) return current({ ...fallback, running: await this.isRunning(meta.thread) || fallback.running })
      }
      throw err
    }
  }

  async setModel(id: string, opts: { provider?: string; model: string; effort?: string }) {
    this.modelOverrides.set(id, { model: opts.model, effort: opts.effort })
    return { provider: opts.provider ?? 'codex', model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}) }
  }

  async create(options: NativeCreation): Promise<{ id: string }> {
    const params: Record<string, unknown> = {}
    if (options.cwd) params.cwd = options.cwd
    if (options.model) params.model = options.model
    if (options.effort) params.reasoningEffort = options.effort
    if (options.approvalPolicy) params.approvalPolicy = options.approvalPolicy
    if (options.approvalsReviewer) params.approvalsReviewer = options.approvalsReviewer
    if (options.sandbox) params.sandbox = options.sandbox
    if (options.systemPrompt?.trim()) params.developerInstructions = options.systemPrompt.trim()
    const res = options.codexForkFrom
      ? await this.rpc<{ thread: { id: string }; threadId?: string }>('thread/fork', {
          threadId: options.codexForkFrom, excludeTurns: true,
        }, 25_000)
      : await this.rpc<{ thread?: { id: string }; threadId?: string }>('thread/start', params, 25_000)
    const threadId = res.thread?.id ?? res.threadId
    if (!threadId) throw new Error('Codex 未返回新线程标识')
    this.loaded.add(threadId)
    this.sessionSettings.set(threadId, codexSettings(res))
    if (options.codexForkFrom) this.releaseWhenIdle(threadId)
    if (options.title?.trim()) {
      await this.rpc('thread/name/set', { threadId, name: options.title.trim() }).catch(() => {})
    }
    return { id: threadId }
  }

  async send(id: string, text: string, requestId: string, mode: 'steer' | 'queue' = 'queue',
    permissions?: NativePermissions, allowNativeSettings = false, sharedTurnId?: string, images?: string[]): Promise<void | NativeSendReceipt> {
    const dedup = `${id}:${requestId}`
    if (this.sent.has(dedup)) return this.sent.get(dedup)
    const existing = this.sending.get(dedup)
    if (existing) return existing
    const request = this.exclusive<void | NativeSendReceipt>(id, () => {
      if (images?.length) validateUploadedImages(this.stateDir, images)
      // A request bound to a desktop turn must never resume a thread, start a
      // new turn or fall back to the queue when that turn disappears.
      if (sharedTurnId !== undefined) {
        if (mode !== 'steer' || allowNativeSettings || permissions) throw new Error('桌面插话沿用本轮原生配置')
        const payload = this.watched.has(id) && !text.startsWith('[RH:') ? text + DELIVERY_HINT : text
        return this.shared.control(id, sharedTurnId, {text:payload, requestId, ...(images?.length ? {images} : {})})
      }
      return this.sendOnce(id, text, requestId, mode, permissions, allowNativeSettings, images)
    })
    this.sending.set(dedup, request)
    try {
      const result = await request
      if (this.sent.size >= 2048) this.sent.delete(this.sent.keys().next().value!)
      this.sent.set(dedup, result)
      return result
    } finally {
      this.sending.delete(dedup)
    }
  }

  async withdrawQueued(id: string, queuedSubmissionId: string) {
    return this.exclusive(id, () => this.nativeQueue.withdraw(id, queuedSubmissionId))
  }

  private exclusive<T>(id: string, work: () => Promise<T>) {
    const previous = this.writes.get(id)
    const next = (previous ?? Promise.resolve()).then(work, work)
    this.writes.set(id, next)
    const finish = () => { if (this.writes.get(id) === next) this.writes.delete(id) }
    void next.then(finish, finish)
    return next
  }

  private clearIdleTimers() {
    for (const timer of this.idleTimers.values()) clearTimeout(timer)
    this.idleTimers.clear()
  }

  // An idle subscription still owns the native writer. Unsubscribe only our own
  // completed turns, serially with sends. Codex decides when to unload the thread.
  private releaseWhenIdle(id: string) {
    clearTimeout(this.idleTimers.get(id))
    const timer = setTimeout(() => {
      this.idleTimers.delete(id)
      void this.exclusive(id, async () => {
        if (this.closed || !this.loaded.has(id) || this.live.get(id)?.running ||
          this.goals.get(id)?.phase === 'active' || [...this.approvals.values()].some(a => a.threadId === id)) return
        await this.rpc('thread/unsubscribe', {threadId: id}, 5000)
        this.loaded.delete(id)
      }).catch(() => {})
    }, 5000)
    timer.unref()
    this.idleTimers.set(id, timer)
  }

  private async resumeForSend(id: string) {
    try {
      const resumed = await this.rpc<{thread?: CodexThreadRow}>('thread/resume', {threadId: id, excludeTurns: true}, 15_000)
      if (resumed?.thread?.id !== id) throw new Error('Codex 未确认恢复目标对话')
      this.sessionSettings.set(id, codexSettings(resumed))
      this.loaded.add(id)
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/already has an active writer/i.test(message)) return false
      throw Object.assign(new Error('Codex 恢复对话失败，消息未发送。' + message), {notSent: true})
    }
  }

  // A queued submission has input only. It cannot carry a model, sandbox or approval override.
  private async checkQueueSettings(id: string, permissions?: NativePermissions) {
    const ov = this.modelOverrides.get(id)
    if (!ov && !permissions) return
    const current = await this.readView(id)
    const permissionChange = permissions?.runtime === 'codex' && Object.entries(permissions).some(([key, value]) =>
      value !== undefined && (!current.permissions || Reflect.get(current.permissions, key) !== value))
    if (permissionChange || (ov && (ov.model !== current.model || (ov.effort && ov.effort !== current.effort)))) {
      throw Object.assign(new Error('Codex 原生队列会沿用原对话的模型和权限，无法应用网页设置的下轮参数。消息尚未发送。'), {notSent: true})
    }
  }

  private async sendOnce(id: string, text: string, requestId: string, mode: 'steer' | 'queue',
    permissions: NativePermissions | undefined, allowNativeSettings: boolean, images?: string[]) {
    const previous = await this.nativeQueue.previous(id, requestId, async client =>
      (await this.readView(id)).messages.some(m => m.role === 'user' && m.requestId === client))
    if (previous) return previous === true ? undefined : previous
    const payload =
      this.watched.has(id) && !text.startsWith('[RH:')
        ? text + DELIVERY_HINT
        : text
    const externalWriter = !this.loaded.has(id) && !await this.resumeForSend(id)
    if (externalWriter || (mode === 'queue' && this.live.get(id)?.running)) {
      const queued = await this.nativeQueue.add(id, requestId, payload, async () => {
        if (!allowNativeSettings) await this.checkQueueSettings(id, permissions)
      }, images)
      if (queued) return queued
      if (allowNativeSettings) throw Object.assign(new Error('原生队列暂不可用，未按网页设置代发。请核对设置后重新发送。'), {notSent: true})
      // Only clients without the native queue reach the pre-send writer fallback.
      if (externalWriter) {
        await new Promise(resolve => setTimeout(resolve, 650))
        if (!await this.resumeForSend(id)) {
          throw Object.assign(new Error('Codex 暂未释放原对话的写入权（active writer），此版本不支持原生队列。消息未发送，草稿已保留。'), {notSent: true})
        }
      }
    } else if (allowNativeSettings) {
      // Ownership can change while the user reviews the confirmation. Never
      // silently apply the web overrides to a native-settings-only request.
      this.releaseWhenIdle(id)
      throw Object.assign(new Error('原对话已切换到网页接管，请核对当前设置后重新发送。'), {notSent: true})
    }
    let isRunning = this.live.get(id)?.running === true
    const input = codexInput(payload, images)
    const clientId = /^[a-f\d-]{36}$/i.test(requestId) ? {clientUserMessageId: requestId} : {}
    try {
      if (isRunning && mode === 'steer') {
        const owner = this.live.get(id)
        let expectedTurnId = owner?.turnId
        try {
          expectedTurnId = await this.controlTurn(id)
          if (!expectedTurnId) throw new Error('Codex 尚未确认当前轮次，请稍后重试')
          await this.rpc('turn/steer', { threadId: id, expectedTurnId, input, ...clientId }, 25_000)
          return
        } catch (err) {
          // Never replay an ambiguous write, or carry an audit command over to a new turn.
          const rejected = err instanceof Error && typeof Reflect.get(err, 'code') === 'number' && rejectedInactiveTurn(err.message)
          if (!expectedTurnId || text.startsWith('[RH:') || (!rejected && !(err as {turnChanged?:boolean})?.turnChanged)) throw err
          const latest = await this.latestTurn(id)
          if (latest?.id !== expectedTurnId || latest.status !== 'completed' ||
              this.live.get(id) !== owner || owner?.turnId !== expectedTurnId) throw err
          isRunning = false
        }
      }
      const state: CodexLive = { running: true, live: '' }
      this.live.set(id, state)
      const ov = this.modelOverrides.get(id)
      const started = await this.rpc<{turn?: CodexTurn}>('turn/start', {
        threadId: id,
        ...codexPermissionParams(permissions),
        input, ...clientId,
        ...(ov?.model ? { model: ov.model } : {}),
        ...(ov?.effort ? { effort: ov.effort } : {}),
      }, 25_000)
      if (state.running && !state.turnId) state.turnId = started?.turn?.id
    } catch (err) {
      if (err instanceof Error && /thread not found|thread .*not loaded/i.test(err.message)) this.loaded.delete(id)
      const current = this.live.get(id)
      if (current && !isRunning) {
        current.running = false
      }
      if (!isRunning) this.releaseWhenIdle(id)
      throw err
    }
  }

  private async latestTurn(id: string) {
    const result = await this.rpc<{data: CodexTurn[]}>('thread/turns/list', {
      threadId: id, limit: 1, sortDirection:'desc', itemsView:'notLoaded',
    }, 5000).catch(() => undefined)
    return result?.data?.[0]
  }

  private async controlTurn(id: string) {
    const state = this.live.get(id)
    const cached = state?.turnId
    // Editing an autonomous goal can advance the turn without a matching turn/started event.
    // Ask the owning app-server before targeting a turn. Never guess from an error string.
    if (!this.goals.get(id) && cached) return cached
    const latest = await this.latestTurn(id)
    if (!latest) return cached
    if (latest.status !== 'inProgress' || !latest.id || this.live.get(id) !== state || state?.turnId !== cached)
      throw Object.assign(new Error('Codex 当前轮次已变化，请刷新后再操作'), {turnChanged:true})
    if (state) state.turnId = latest.id
    return latest.id
  }

  async cancel(id: string, sharedTurnId?: string): Promise<void> {
    if (sharedTurnId !== undefined) return this.exclusive(id, () => this.shared.control(id, sharedTurnId))
    const turnId = await this.controlTurn(id)
    if (!turnId) throw new Error('Codex 尚未确认当前轮次，请稍后重试')
    await this.rpc('turn/interrupt', { threadId: id, turnId })
    const state = this.live.get(id)
    if (state?.turnId === turnId) {
      state.running = false
      state.live = ''
      state.lastEnd = 'aborted'
    }
  }

  async deleteEmpty(id: string): Promise<void> {
    await this.rpc('thread/archive', { threadId: id }, 8_000).catch(() => {})
    this.loaded.delete(id)
    this.live.delete(id)
  }

  async watch(executors: string[]): Promise<void> {
    this.watched = new Set(executors)
  }

  close(): void {
    this.closed = true
    this.clearIdleTimers()
    this.approvals.clear()
    this.nativeQueue.close()
    this.shared.close()
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill() } catch {}
    }
    this.proc = undefined
    this.ready = undefined
  }
}
