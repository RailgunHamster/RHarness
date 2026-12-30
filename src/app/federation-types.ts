import type { HistoryPage, HistoryRequest } from './federation-history.ts'
/** A runtime owns its conversations. RHarness connects only their public, top-level surface. */
import type { CreationPermissions, NativePermissions } from './federation-permissions.ts'
export type { NativePermissions }

export interface PermissionPreset {
  value: string
  name: string
  description?: string
}

export type RuntimeId = 'dsh' | 'codex' | 'antigravity' | 'cursor' | 'claude' | 'chatgpt'
export type AgentRole = 'executor' | 'auditor' | 'designer' | 'advisor' | 'coordinator' | 'assistant'

export interface RuntimeCapabilities {
  supportsCursorSandbox?: boolean
  list: boolean
  history: boolean
  streaming: boolean
  send: boolean
  steer: boolean
  queue: boolean
  cancel: boolean
  create: boolean
  nativeOpen: boolean
  concurrentControl: boolean
}

export interface DesktopStatus {
  state: 'missing' | 'disabled' | 'unsupported' | 'offline' | 'conflict' | 'connected' | 'waiting'
  visible?: number
  send?: boolean
  steer?: boolean
  cancel?: boolean
}

export interface RuntimeStatus {
  desktopBridge?: DesktopStatus
  runtime: RuntimeId
  label: string
  deviceId: string
  deviceName: string
  available: boolean
  detail?: string
  url?: string
  capabilities: RuntimeCapabilities
  sessionCount: number
  indexState?: 'loading' | 'cached' | 'error'
}

export interface NativeSession {
  id: string
  nativeSessionId?: string
  aliases?: string[]
  runtime?: RuntimeId
  deviceId?: string
  deviceName?: string
  title: string
  cwd?: string
  running: boolean
  model?: string
  url?: string
  nativeHint?: string
  /** The Windows desktop client owns this prompt, model and permission settings. */
  grokDesktop?: boolean
  createdAt?: number
  updatedAt?: number
  empty?: boolean
  capabilities?: RuntimeCapabilities
}

export interface NativeMessage {
  seq: number
  role: 'user' | 'assistant'
  nativeItemId?: string
  text: string
  at: number
  turn: number
  requestId?: string
  final?: boolean
  /** A partial response or diagnostic must never count as a signed-off deliverable. */
  cliEnd?: 'failed' | 'cancelled'
  /** Display-only activity, separate from the text used by audits and relays. */
  progress?: string
  /** Successful native read in this turn. Never contains tool input or output. */
  inspected?: boolean
  images?: string[]
}

export interface NativeGoalStep {
  label: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'
}

export interface GoalEdit {
  objective: string
  expected?: { id?: string; revision?: number; updatedAt?: number; objective: string }
}

export interface NativeGoalInfo {
  id?: string
  revision?: number
  tokensUsed?: number
  tokenBudget?: number
  timeUsedSeconds?: number
  objective: string
  phase: 'active' | 'completed' | 'paused' | 'cancelled' | 'failed' | 'blocked' | 'usageLimited' | 'budgetLimited'
  round?: number
  maxRounds?: number
  /** True only for harness-native autonomous multi-round targets (e.g. DSH Goal), false for simple step checklists. */
  autonomous?: boolean
  steps?: NativeGoalStep[]
  updatedAt?: number
  source?: string
}

export interface CodexApproval {
  key: string
  kind: 'command' | 'files' | 'permissions'
  details: string
}

export interface CodexQueuedMessage {
  id: string
  preview: string
  canWithdraw: boolean
}

/** Native acceptance is distinct from a turn having started. */
export interface NativeSendReceipt {
  codexQueued: { id: string; clientUserMessageId: string }
}

export interface NativeView extends NativeSession {
  /** Identifies the file generation and coordinate system used for message seq. */
  sequenceSpace?: string
  reviewSignal?: {kind: 'checks' | 'repeat' | 'files'; count: number; eventId?: string}
  /** Opaque identities of completed changes and validation batches, never command contents. */
  reviewWork?: string[]
  /** Opaque event key only. Raw patch content stays on the executor. */
  reviewCriteria?: string
  /** This connector can enforce a one-turn native read policy. */
  nativeReadReview?: boolean
  liveProgress?: string
  goalEditSupported?: boolean
  approvalRequests?: CodexApproval[]
  codexQueue?: CodexQueuedMessage[]
  codexExternal?: boolean
  /** Present only when a shared app-server confirms this active turn. */
  codexSharedTurnId?: string
  codexNativeSocket?: boolean
  permissions?: NativePermissions
  nextPermissions?: NativePermissions
  permissionsUnreported?: boolean
  nextModel?: { model: string; effort?: string }
  permissionPresets?: PermissionPreset[]
  messages: NativeMessage[]
  cursor: number
  live: string
  pending: string[]
  delivered?: number
  lastEnd?: string
  hasMore?: boolean
  history?: HistoryPage
  aliases?: string[]
  goal?: NativeGoalInfo
  provider?: string
  effort?: string
  teamMode?: boolean
  teamModeSupported?: boolean
  goalControlSupported?: boolean
}

export interface ReviewOptions {
  requireEvidence?: boolean
  reviewTimeoutMinutes?: number
  backupAuditor?: string
  askOnConflict?: boolean
}

/** Legacy bindings stored zero for the optional timer. Give volume-based patrols a slow-task check too. */
export function patrolTimeoutMinutes(cfg: {checkpointEveryMinutes?: number; checkpointEveryRounds?: number}) {
  return cfg.checkpointEveryMinutes || (cfg.checkpointEveryRounds ? 30 : 0)
}

export interface AuditConfig extends ReviewOptions {
  executor: string
  auditor: string
  prompt: string
  focus?: string
  auto: boolean
  maxReworks: number
  unlimitedReworks?: boolean
  maxDurationMinutes?: number
  maxNoProgressRounds?: number
  checkpointEveryRounds?: number
  checkpointEveryMinutes?: number
  stopCondition?: string
}

export interface ReviewIssue {
  id: string
  at: number
  text: string
  subject?: string
  kind: 'criteria' | 'failure' | 'finding' | 'unverified'
}

export interface AuditState extends AuditConfig {
  openIssues?: ReviewIssue[]
  reviewBasis?: 'native' | 'reported'
  reviewingWith?: string
  evidence?: string
  deliveryDigest?: string
  approvalText?: string
  phase: 'waiting' | 'reviewing' | 'reworking' | 'asked' | 'approved' | 'paused' | 'error'
  round: number
  startedAt?: number
  question?: string
  log: { at: number; text: string; basis?: 'native' | 'reported' }[]
}

export interface AgentIdentity {
  id: string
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
  capabilities?: RuntimeCapabilities
  createdAt: number
  updatedAt: number
}

export interface SpaceCriterion {
  id: string
  text: string
  status: 'pending' | 'met' | 'waived'
  source: string
  updatedAt: number
}

export interface SpaceParticipant {
  sessionRef: string
  deviceId: string
  deviceName: string
  runtime: RuntimeId
  nativeSessionId: string
  agentId?: string
  name: string
  role: AgentRole
  model?: string
  nativeUrl?: string
}

export interface SpaceRules extends ReviewOptions {
  autoReview: boolean
  maxReworks: number
  unlimitedReworks?: boolean
  maxDurationMinutes?: number
  maxNoProgressRounds?: number
  checkpointEveryRounds?: number
  checkpointEveryMinutes?: number
  stopCondition?: string
  syncRequirements: boolean
  askOnConflict: boolean
}

export type SpaceEventKind =
  | 'created'
  | 'role_joined'
  | 'role_removed'
  | 'track_added'
  | 'track_updated'
  | 'track_removed'
  | 'criteria_updated'
  | 'delivery_submitted'
  | 'review_started'
  | 'rework_requested'
  | 'question_asked'
  | 'user_answered'
  | 'approved'
  | 'message_relayed'
  | 'help_requested'
  | 'visual_qa'
  | 'backlog_updated'
  | 'iteration_dispatched'
  | 'protocol_injected'
  | 'status_changed'
  | 'error'

export interface SpaceBacklogItem {
  id: string
  title: string
  detail: string
  priority: 'high' | 'normal' | 'low'
  status: 'queued' | 'in_progress' | 'done' | 'skipped'
  trackId?: string
  addedBy: string
  createdAt: number
  updatedAt: number
}

export interface SpaceIterationConfig {
  enabled: boolean
  autoDispatchNext: boolean
  maxIterations: number
  completedIterations: number
  previewPort?: number
  requireVisualQa?: boolean
  protectedNote?: string
}

export interface VisualQaCheck {
  id: string
  label: string
  passed: boolean
  detail?: string
}

export interface VisualQaReport {
  ok: boolean
  runId: string
  at: number
  cwd: string
  stagingUrl: string
  durationMs: number
  browser?: string
  checks: VisualQaCheck[]
  screenshots: Array<{ name: string; label: string; path: string }>
  errors: string[]
  markdown: string
}

export interface SpaceTrackAuditor {
  sessionRef: string
  deviceId: string
  deviceName: string
  runtime: RuntimeId
  nativeSessionId: string
  name: string
  focus?: string
  model?: string
  nativeUrl?: string
}

export interface SpaceTrack {
  approvedDigest?: string
  /** Explicit MCP submissions have their own per-auditor, single-use request IDs. */
  review?: {
    baseline: string[]
    votes: Array<{ auditor: string; requestHash: string; decision?: 'approve' | 'rework'; text?: string }>
  }
  /** A reference to an existing chat. Its audit bindings belong to the chat, never the space. */
  native?: boolean
  iterationConfig?: SpaceIterationConfig
  lastVisualQa?: VisualQaReport
  id: string
  name: string
  goal: string
  cwd?: string
  executor: SpaceParticipant
  auditors: SpaceTrackAuditor[]
  criteria: SpaceCriterion[]
  rules: SpaceRules
  phase: AuditState['phase']
  round: number
  cycleStartedAt?: number
  lastFindingDigest?: string
  consecutiveSameFindings?: number
  question?: string
  questionAuditor?: string
  createdAt: number
  updatedAt: number
}

export interface SpaceEvent {
  id: string
  at: number
  kind: SpaceEventKind
  actor: string
  role?: AgentRole | 'user' | 'system'
  sourceSessionRef?: string
  sourceRuntime?: RuntimeId
  text: string
}

export interface CollaborationSpace {
  auditOwnerDeviceId?: string
  /** Last explicit group action per native chat. Missing trackId records a removal. */
  nativeMembership?: Array<{ sessionRef: string; trackId?: string; at: number; eventId: string; position: number }>
  /** Only explicit roster edits advance this clock. A later audit tick cannot restore a dissolved track. */
  trackMembership?: Array<{ trackId: string; at: number; eventId: string; removed: boolean }>
  /** Optional, on-demand coordination by an existing member. */
  leadRef?: string
  shareHistory?: boolean
  id: string
  name: string
  goal: string
  cwd?: string
  participants: SpaceParticipant[]
  tracks?: SpaceTrack[]
  backlog?: SpaceBacklogItem[]
  /** Legacy workspace field, migrated onto the existing managed tracks on read. */
  iterationConfig?: SpaceIterationConfig
  lastVisualQa?: VisualQaReport
  criteria: SpaceCriterion[]
  rules: SpaceRules
  phase: AuditState['phase']
  round: number
  cycleStartedAt?: number
  lastFindingDigest?: string
  consecutiveSameFindings?: number
  question?: string
  createdAt: number
  updatedAt: number
  events: SpaceEvent[]
}

export interface ChatGptAgentSummary {
  id: string
  name: string
  workspaceAgentId: string
  conversationKey: string
  conversationUrl?: string
  notes?: string
}

export interface NativeModel {
  provider: string
  id: string
  name: string
  efforts: string[]
  defaultEffort?: string
  runtime?: RuntimeId
  deviceId?: string
}

export interface NativeCreation extends CreationPermissions {
  codexForkFrom?: string
  cwd?: string
  title?: string
  provider?: string
  model?: string
  effort?: string
  runtime?: RuntimeId
  deviceId?: string
  /** Optional role/system instructions forwarded to Codex (`developerInstructions`), Claude (`--append-system-prompt`), or Antigravity first turn. */
  systemPrompt?: string
}

export interface NativeDeviceInfo {
  deviceId: string
  deviceName: string
  online: boolean
  local: boolean
}

export interface NativeIndex {
  url: string
  indexPending?: boolean
  pairing?: boolean
  localDeviceId?: string
  localDeviceName?: string
  devices?: NativeDeviceInfo[]
  runtimes?: RuntimeStatus[]
  sessions: NativeSession[]
  bindings: AuditState[]
  spaces?: CollaborationSpace[]
  agents?: AgentIdentity[]
  mcp?: { url: string; tokenPreview: string; enabled: boolean }
  chatgpt?: { configured: boolean; agents: ChatGptAgentSummary[] }
}

export interface SessionConnector {
  index(): Promise<Omit<NativeIndex, 'bindings'>>
  models(): Promise<{ models: NativeModel[]; permissionPresets?: PermissionPreset[] }>
  view(id: string, page?: HistoryRequest): Promise<NativeView>
  create(options: NativeCreation): Promise<{ id: string }>
  send(id: string, text: string, requestId: string, mode?: 'steer' | 'queue', permissions?: NativePermissions, allowNativeSettings?: boolean): Promise<void | NativeSendReceipt>
  cancel(id: string): Promise<void>
  watch(executors: string[]): Promise<void>
  close?(): Promise<void> | void
}

export interface NativeRuntimeAdapter extends SessionConnector {
  searchText?(id: string, match: (text: string) => string | undefined, signal: AbortSignal): Promise<string | undefined>
  setGoal?(id: string, edit: GoalEdit): Promise<NativeGoalInfo>
  permissionKey?(id: string): string
  setPermissions?(id: string, permissions: NativePermissions): Promise<NativePermissions>
  answerApproval?(id: string, key: string, accept: boolean): Promise<void>
  withdrawQueued?(id: string, queuedSubmissionId: string): Promise<void>
  readonly runtime: RuntimeId
  readonly label: string
  readonly capabilities: RuntimeCapabilities
  probe?(): Promise<{ available: boolean; detail?: string; url?: string }>
  rename?(id: string, title: string): Promise<void>
  deleteEmpty?(id: string): Promise<void>
  setModel?(id: string, opts: { provider?: string; model: string; effort?: string }): Promise<{ provider?: string; model: string; effort?: string }>
  setTeamMode?(id: string, enabled: boolean): Promise<{ teamMode: boolean }>
  goalAction?(id: string, action: 'pause' | 'resume' | 'complete' | 'clear'): Promise<{ ok: true; goal?: NativeGoalInfo }>
}

const VALID_RUNTIMES = new Set<string>(['dsh', 'codex', 'antigravity', 'cursor', 'claude', 'chatgpt'])

export function isRuntimeId(value: string): value is RuntimeId {
  return VALID_RUNTIMES.has(value)
}

export function encodeSessionRef(deviceId: string, runtime: RuntimeId, nativeSessionId: string): string {
  return `${deviceId}:${runtime}:${nativeSessionId}`
}

export function decodeSessionRef(
  ref: string,
  defaultDeviceId?: string,
  defaultRuntime: RuntimeId = 'dsh',
): { deviceId: string; runtime: RuntimeId; nativeSessionId: string } | undefined {
  const first = ref.indexOf(':')
  if (first > 0) {
    const second = ref.indexOf(':', first + 1)
    if (second > first + 1) {
      const deviceId = ref.slice(0, first)
      const runtime = ref.slice(first + 1, second)
      const nativeSessionId = ref.slice(second + 1)
      if (deviceId && isRuntimeId(runtime) && nativeSessionId) {
        return { deviceId, runtime, nativeSessionId }
      }
    }
  }
  if (defaultDeviceId && ref.trim()) {
    return { deviceId: defaultDeviceId, runtime: defaultRuntime, nativeSessionId: ref.trim() }
  }
  return undefined
}
