import { randomUUID } from 'node:crypto'
/**
 * Standalone HTTP server and process entry for `dsh-superagent`.
 * Hosts the full `Runtime`, registers built-in Sources (`panel`, `feishu`, and `github`), serves the bundled React Web Panel,
 * and exposes standalone endpoints (`/orchestrator/standalone/*`) for the Local Panel Source and Session Console.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import { Runtime } from '../app/runtime.ts'
import { Federation, federationPlugin } from './federation.ts'
import { z } from 'zod'
import { createStandaloneHost, type RegisteredToolSpec } from '../app/standalone-host.ts'
import { queuedStickerId } from '../app/session-events.ts'
import { SettingsSchema } from '../policy.ts'
import { Store } from '../app/store.ts'
import { feishuKind } from '../sources/feishu.ts'
import { githubKind } from '../sources/github.ts'
import { PANEL_SOURCE, panelKind, panelTrigger } from '../sources/panel.ts'
import { PANEL_MESSAGE_BODY_BYTES, panelContent, panelWireContent, readPanelImage, storePanelContent } from '../sources/panel-images.ts'
import { health } from '../sources/host.ts'
import { packagePath } from '../infra/paths.ts'
import { sameOrigin } from '../app/http.ts'
import { ConversationHistory } from './conversations.ts'
import {
  ASSISTANT_SESSION_ID,
  ASSISTANT_SYSTEM_PROMPT,
  DEFAULT_ASSISTANT_CONTEXT_CONFIG,
  PERSISTENCE_DOMAIN_LABEL,
  archiveAssistantMessagesToBackupDir,
  buildAssistantBridgeTools,
  buildAssistantSystemPrompt,
  buildPersistenceDecisionNotesPrompt,
  collectPendingQuestions,
  formatFeishuPersistenceFooter,
  forwardAssistantMessageToEngineering,
  listAndPurgeAssistantChatBackups,
  parsePersistenceQuickCommand,
  persistenceChangeShortId,
  resolveHandoffStatus,
  restoreAssistantChatBackupFromDir,
  type AssistantContextConfig,
  type AssistantReplyMeta,
  type AssistantReplyToolCall,
  type AssistantStoredMessage,
  type PersistenceChangeRecord,
} from '../app/claw-assistant.ts'
import {
  UPDATE_RESTART_EXIT_CODE,
  applyVerifiedReleaseToRepo,
  computeRestoredDataCenterState,
  createClusterReleasePackage, precedesInstalledRelease, gatewayCompatibility,
  createDataCenterBackupArchive,
  getDataCenterBackupDir,
  getFreeDiskSpaceMb,
  inspectLocalBuild,
  listDataCenterRollingSnapshots,
  parseDataCenterBackupArchive,
  pruneDataCenterRollingSnapshots,
  readDataCenterRollingSnapshotBytes,
  readLatestReleaseOnDataCenter,
  saveReleaseOnDataCenter,
  shouldRunAutoDailyBackup,
  unpackAndVerifyClusterRelease,
  writeDataCenterRollingSnapshot,
  verifyReleasePublisher, type ReleaseCheckpoint,
  type ClusterReleaseEnvelope,
  type ClusterReleaseManifest,
  type DataCenterBackupPayload,
} from '../app/cluster-update-and-backup.ts'
import {
  LayeredConfigManager,
  WRITABLE_CONFIG_SCOPES,
  setAtPath,
  type ConfigChangeVia,
  type ConfigLayerDocument,
  type WritableConfigScope,
} from '../app/layered-config.ts'
import {
  broadcastGroupPacketToPeers,
  buildNodeCandidateEndpoints,
  createDeviceGroup,
  createGroupInvitation,
  createJoinRequest,
  DATA_CENTER_TAG, DISCOVERY_TAG, discoveryTags,
  ensureDeviceIdentity,
  groupMembersToWorkerNodes,
  isDataCenterNode,
  retagOwnClaims,
  parseInvitationUri,
  redeemGroupInvitation,
  verifyAndExtractGroupMembers, verifySignedClaim, signOperation, validOperation, sha256Hex, type PeerOperation,
  type DeviceGroupPacket,
  type DeviceJoinRequest,
} from '../app/device-group.ts'
import {
  defaultModelProfilesConfig,
  normalizeProfileGroup,
  resolveEffectiveModelProfile,
  type DayModeOverride,
  type ModelProfilesConfig,
} from '../app/model-profiles.ts'
import {
  DEFAULT_MILESTONE_LEAD_DAYS,
  archiveMemoriesToBackupDir,
  buildMemoryPluginTools,
  buildPluginCatalog,
  consolidateMemories,
  defaultMemories,
  evaluateMilestoneCountdown,
  rememberChatMessage, repairChatMemoryScopes,
  formatPinnedMemoryPromptSection, memoryScopeKey, memoryScopeSchema, visibleMemory, type MemoryAudience,
  getUpcomingMilestones,
  listAndPurgeMemoryBackups,
  replaceMemoryEntry,
  restoreMemoryBackupFromDir,
  saveMemoryEntry,
  searchMemories,
  type MemoryCategory,
  type MemoryEntry,
  type MilestoneReminderRule,
} from '../app/memory-plugin.ts'
import { autoMergeTicketWorktree, inspectTicketWorktree, mergeTicketWorktree } from '../app/worktree-merge.ts'
import {
  buildLosslessContextTools,
  buildSelfImprovingTools,
  defaultLcmDagState,
  detectUserCorrectionFromMessage,
  formatLosslessDagPromptSection,
  ingestMessagesIntoLcmDag,
  parseBtwSideQuestion,
  recordLearningEvent,
  type LearningEntry,
} from '../app/lossless-and-learning.ts'
import {
  BrowserInputLease, buildBrowserBridgeTools,
  buildDataSqlPluginTools,
  buildProgressCardTools,
  buildToolSearchPluginTools,
  buildWebResearchPluginTools,
  inspectLocalBrowserBridge,
} from '../app/research-and-ux-plugins.ts'
import {
  loadPrivatePack,
  loadRHToolkitDynamicModule,
  type PrivatePackRHToolkitSpec,
} from '../app/private-pack.ts'
import {
  SessionLoopDetector,
  buildModelUsageTools,
  defaultModelUsageState,
  defaultRuntimeGuardStats,
  processToolResultWithGuards,
  recordModelTurnUsage,
} from '../app/runtime-guard-plugin.ts'
import {
  PERSONA_PRESETS,
  buildAmbientPromptSection,
  activeStickers,
  buildAmbientSnapshot,
  buildAssistantPersonaAmbientTools,
  buildPersonaPromptSection,
  defaultAssistantAmbientConfig,
  defaultAssistantPersonaConfig,
  deleteStickerFile,
  extractPersonaLearningFromUserMessage,
  fetchAllNews,
  fetchWeatherForCity,
  geocodeCity,
  isNewsCacheFresh,
  isWeatherCacheFresh,
  mergeAmbientConfigForSync,
  mergePersonaLearningsForSync,
  normalizeAssistantAmbientConfig,
  normalizeAssistantPersonaConfig,
  parseStickerMarker,
  readStickerFile,
  savePersonaLearning,
  planNavigation,
  purgeExpiredStickerTrash,
  removeResidentAddress,
  restoreStickerRecord,
  searchCityCandidates,
  searchPlacesWithAmap,
  saveStickerFromBase64,
  saveStickerFromBuffer,
  stickerAllowedByPolicy,
  stickerTrashPurgeAt,
  trashStickerRecord,
  trashedStickers,
  upsertResidentAddress,
  type AssistantAmbientConfig,
  type AssistantPersonaConfig,
  type NewsCache,
  type PersonaLearningEntry,
  type StickerRecord,
  type WeatherCache,
} from '../app/assistant-persona-and-ambient.ts'
import {
  addFeishuMessageReaction,
  buildClawFeedPluginTools,
  buildPersonalSkillsPluginTools,
  assistantMediaFile,
  createFeishuStreamingCardSession,
  executePersonalSkillLocal, localPersonalTarget, resolvePersonalTarget, hasLocalClawPersonalAssets as hasPersonalTarget, needsWriteReview,
  executePersonalSkillWithRemoteFallback,
  formatAgentToolStatusLabel,
  getClawFeedSinkEndpoints,
  getFeishuBridgeRuntimeStatus,
  inspectClawFeedPluginRepo,
  loadStandaloneFeishuCredentials,
  removeFeishuMessageReaction,
  sendFeishuDirectMessage,
  sendFeishuImageMessage,
  startNativeFeishuDmBridge,
  uploadFeishuImage,
  type FeishuStreamingCardSession,
} from '../app/personal-skills.ts'
import { createPersonalNoticeReader, readPeerPersonalNotices } from '../app/personal-notices.ts'
import { AssistantEvents, eventInput, type AssistantEvent } from '../app/assistant-events.ts'
import { StorageService, testInput as storageTestInput } from '../app/storage-service.ts'
import {
  defaultLocalNode,
  dispatchTurnToRemoteNode,
  handleIncomingRemoteTurn,
  selectWorkerNode,
  syncRemoteNodeGitBranch,
  type RemoteSyncedFile,
  type RemoteTurnRequestBody,
  type WorkerNodeRecord,
} from '../app/worker-nodes.ts'
import { consumeDueReviews, reviewInput, saveReview } from '../app/scheduled-reviews.ts'
import { NativeRuntime, PluginError } from './native-plugin.ts'
import { DiscoveryRouter, DiscoveryRouteError, guardDiscoveryRoot } from '../app/discovery-routing.ts'
import { collectReportFiles } from '../app/report-files.ts'
import { WorkspaceRecords, RevisionConflict, type WorkspaceRecord, transcriptDocument, workspaceTools } from '../app/workspace-records.ts'
import { probeModel, type ProbeKind, type ProbeResult } from '../app/model-probe.ts'
import { nativeModelQueue } from '../app/model-queue.ts'
import { NodeConnectivity, diagnosticEndpoints } from '../app/node-connectivity.ts'
import { setTimeout as waitForPoll } from 'node:timers/promises'
import { createWorkerPoll, PullMailbox, pullConfig } from '../app/pull-worker.ts'
import { publishStickerGallery, receiveStickerBatch } from '../app/sticker-sync.ts'
import { TurnReceipts } from '../app/turn-receipts.ts'
import { KV } from '../kv.ts'
import { key, latestReport, threadKey, waitsForPerson, type Ticket } from '../core/index.ts'
import type { LiveSessionRunInfo, PanelMessageReceipt, PanelTopicSummary, PipelineRow } from '../client/standalone-api.ts'

export interface StandaloneServerOptions {
  port?: number
  httpsPort?: number
  tlsCertFile?: string
  tlsKeyFile?: string
  trustedReleasePublishers?: string[]
  pullHub?: { url: string; hubId: string }
  host?: string
  stateDir?: string
  repoDir?: string
  liveAgents?: boolean
  /** Explicit endpoints for an isolated local model and search service. */
  discoveryEndpoints?: { ollama: string; searxng: string }
  /** Optional hook invoked after a staged cluster update swaps `lib/` on disk (CLI passes graceful stop + exit 75). */
  onUpdateRestart?: () => void
  /** Optional custom local driver for testing or custom worker runtimes. */
  driver?: Parameters<typeof createStandaloneHost>[0]['driver']
  /** Optional layered config path overrides and initial runtime overrides (CLI `--set` or tests). */
  globalConfigPath?: string
  localConfigPath?: string
  runtimeConfigOverrides?: Record<string, unknown>
  watchConfigFiles?: boolean
}

function discoverTailscaleTlsFiles(stateDir: string): { certFile: string; keyFile: string; domain: string } | undefined {
  const packDirs = loadPrivatePack()?.manifest.personalPaths?.tlsCertDirs ?? []
  const candidates = [
    join(stateDir, 'tls'),
    join(homedir() || '.', '.rharness', 'tls'),
    ...packDirs,
  ]
  for (const dir of candidates) {
    if (!existsSync(dir)) continue
    try {
      const files = readdirSync(dir)
      const crt = files.find(f => f.endsWith('.ts.net.crt'))
      if (!crt) continue
      const domain = crt.slice(0, -'.crt'.length)
      const key = `${domain}.key`
      const certFile = join(dir, crt)
      const keyFile = join(dir, key)
      if (existsSync(certFile) && existsSync(keyFile)) {
        return { certFile, keyFile, domain }
      }
    } catch {}
  }
  return undefined
}

async function readJsonBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buf = Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) throw new Error(`Request exceeds ${maxBytes} bytes`)
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function ticketStateOf(ticket: Ticket | undefined): PanelMessageReceipt['ticketState'] {
  if (!ticket) return 'waiting'
  const rep = latestReport(ticket)
  if (!ticket.ended) return rep?.state === 'waiting' || rep?.state === 'blocked' ? 'waiting' : 'running'
  if (ticket.ended.outcome === 'completed' || ticket.ended.outcome === 'merged') return 'completed'
  if (ticket.ended.outcome === 'stopped') return 'stopped'
  return 'failed'
}

function buildPanelReceiptsAndTopics(rt: Runtime, currentConversation: string): {
  receipts: Record<string, PanelMessageReceipt>
  topics: PanelTopicSummary[]
} {
  const receipts: Record<string, PanelMessageReceipt> = {}
  const currentKey = threadKey({ source: PANEL_SOURCE, id: currentConversation })
  const currentThread = rt.store.threads.get(currentKey)
  const currentDecisions = rt.store.decisions.byThread(currentKey)
  const currentMessages = rt.store.get(KV.panel.messages(currentConversation)) ?? []

  for (const msg of currentMessages) {
    if (msg.bot) continue
    const trigId = key(PANEL_SOURCE, msg.id)
    const disp = rt.store.triggers.disposition(trigId)
    const dec = disp?.decisionId
      ? rt.store.decisions.get(disp.decisionId)
      : currentDecisions.find(d => d.triggerIds.includes(trigId))
    let kind: PanelMessageReceipt['kind'] | undefined
    let ticketId: string | undefined
    if (dec?.ticketId) {
      kind = 'created'
      ticketId = dec.ticketId
    } else if (disp?.fanout.length) {
      kind = 'followup'
      ticketId = disp.fanout[0]
    } else if (currentThread?.evaluating?.triggerIds.includes(trigId)) {
      kind = 'evaluating'
    } else if (currentThread?.pending.includes(trigId)) {
      kind = 'queued'
    } else if (disp?.filtered) {
      kind = 'filtered'
    }
    if (!kind) continue
    const tk = ticketId ? rt.store.tickets.get(ticketId) : undefined
    const rep = tk ? latestReport(tk) : undefined
    const assignedNode = ticketId ? rt.store.get(KV.nodes.ticketNode(ticketId)) : undefined
    const attentionQuestion =
      tk?.attention?.question ??
      (tk && !tk.ended && (rep?.state === 'blocked' || rep?.state === 'failed') && waitsForPerson(tk) ? rep?.summary : undefined)
    receipts[msg.id] = {
      triggerId: trigId,
      kind,
      ...(ticketId ? { ticketId } : {}),
      ...(tk ? {
        ticketTitle: tk.title,
        ticketState: ticketStateOf(tk),
        sessionId: `worker-${tk.id}`,
        ...(tk.execution?.name ? { branch: `agent/${tk.execution.name}` } : {}),
      } : {}),
      ...(assignedNode ? { nodeId: assignedNode.nodeId, nodeName: assignedNode.nodeName } : {}),
      ...(ticketId && disp?.acked?.includes(ticketId) ? { acked: true } : {}),
      ...(rep?.state ? { reportState: rep.state } : {}),
      ...(rep?.summary ? { reportSummary: rep.summary.slice(0, 600) } : {}),
      ...(attentionQuestion ? { attentionQuestion } : {}),
      ...(disp?.handbacks?.[0]?.reason ? { handbackReason: disp.handbacks[0].reason } : {}),
    }
  }

  const convSet = new Set<string>(['main', currentConversation])
  for (const th of rt.store.threads.list()) {
    if (th.ref.source === PANEL_SOURCE && th.ref.id) convSet.add(th.ref.id)
  }
  const topics: PanelTopicSummary[] = []
  for (const conv of convSet) {
    const tKey = threadKey({ source: PANEL_SOURCE, id: conv })
    const th = rt.store.threads.get(tKey)
    const msgs = rt.store.get(KV.panel.messages(conv)) ?? []
    const decs = rt.store.decisions.byThread(tKey)
    const ticketIds = new Set<string>([...(th?.subscriptions ?? []), ...decs.flatMap(d => d.ticketId ? [d.ticketId] : [])])
    const tickets = [...ticketIds].map(id => rt.store.tickets.get(id)).filter((tk): tk is Ticket => !!tk)
    const latestTk = tickets.at(-1)
    const firstHuman = msgs.find(m => !m.bot && m.text.trim())
    const title = latestTk?.title || firstHuman?.text.split('\n')[0]?.slice(0, 38) || (conv === 'main' ? '主工作台对话' : conv)
    const status: PanelTopicSummary['status'] = tickets.some(tk => !tk.ended)
      ? 'running'
      : tickets.some(tk => tk.ended?.outcome === 'completed' || tk.ended?.outcome === 'merged')
        ? 'completed'
        : 'idle'
    const updatedAt = msgs.at(-1)?.at ?? th?.lastAt ?? th?.createdAt ?? ''
    topics.push({
      conversation: conv,
      title,
      messageCount: msgs.length,
      ticketCount: tickets.length,
      status,
      updatedAt,
    })
  }
  topics.sort((a, b) => (a.conversation === 'main' ? -1 : b.conversation === 'main' ? 1 : b.updatedAt.localeCompare(a.updatedAt)))
  return { receipts, topics }
}

function buildPipelineRows(rt: Runtime): PipelineRow[] {
  const triggers = rt.store.read.recentTriggers(0, 40).filter(tr => tr.human).slice(0, 24)
  return triggers.map((tr): PipelineRow => {
    const tKey = threadKey(tr.threads[0]!)
    const th = rt.store.threads.get(tKey)
    const disp = rt.store.triggers.disposition(tr.id)
    const dec = disp?.decisionId
      ? rt.store.decisions.get(disp.decisionId)
      : rt.store.decisions.byThread(tKey).find(d => d.triggerIds.includes(tr.id))
    let intake: PipelineRow['intake']
    if (dec?.kind === 'accept') {
      intake = {
        kind: 'created',
        label: { zh: '明确请求接单', en: 'Accepted as Ticket' },
        detail: { zh: '通过准入策略并创建独立工单', en: 'Admitted and routed to a new Ticket' },
      }
    } else if (disp?.fanout.length) {
      const acked = !!disp.acked?.length
      intake = {
        kind: 'followup',
        label: { zh: '并入运行工单', en: 'Follow-up to Ticket' },
        detail: {
          zh: acked ? '执行器已确认接手 (orchestrator_ack)' : '直接扇出投递至同线程工单',
          en: acked ? 'Acknowledged by Executor (orchestrator_ack)' : 'Fanned out directly to subscribed Ticket',
        },
      }
    } else if (th?.evaluating?.triggerIds.includes(tr.id)) {
      intake = {
        kind: 'evaluating',
        label: { zh: '正在评估', en: 'Evaluating' },
        detail: { zh: '主会话正在研判触发', en: 'Main Session is evaluating this batch' },
      }
    } else if (th?.pending.includes(tr.id)) {
      intake = {
        kind: 'queued',
        label: { zh: '排队待评估', en: 'Queued for Eval' },
        detail: { zh: '等待进入评估批次', en: 'Waiting in thread queue' },
      }
    } else if (disp?.filtered) {
      intake = {
        kind: 'filtered',
        label: { zh: '来源已过滤', en: 'Filtered by Source' },
        detail: { zh: disp.filtered.code, en: disp.filtered.code },
      }
    } else {
      intake = {
        kind: 'ignored',
        label: { zh: dec?.kind ?? '未建单', en: dec?.kind ?? 'Ignored' },
        detail: { zh: dec?.reason[0]?.code ?? '无需建单', en: dec?.reason[0]?.code ?? 'No ticket needed' },
      }
    }

    const ticketId = dec?.ticketId ?? disp?.fanout[0]
    const tk = ticketId ? rt.store.tickets.get(ticketId) : undefined
    const rep = tk ? latestReport(tk) : undefined
    const assignedNode = ticketId ? rt.store.get(KV.nodes.ticketNode(ticketId)) : undefined
    const tState = ticketStateOf(tk)
    const deliveryState: PipelineRow['delivery']['state'] = !tk
      ? 'none'
      : !tk.ended
        ? 'running'
        : tk.ended.outcome === 'completed' || tk.ended.outcome === 'merged'
          ? 'merged'
          : 'completed'

    return {
      triggerId: tr.id,
      source: tr.source,
      threadKey: tKey,
      actor: tr.actor.id || tr.source,
      text: tr.text.replace(/\s+/g, ' ').trim().slice(0, 140),
      at: tr.at,
      intake,
      ...(tk ? {
        ticket: {
          id: tk.id,
          title: tk.title,
          state: tState ?? 'waiting',
          ...(tk.execution?.name ? { branch: `agent/${tk.execution.name}` } : {}),
          sessionId: `worker-${tk.id}`,
          ...(assignedNode ? { nodeId: assignedNode.nodeId, nodeName: assignedNode.nodeName } : {}),
          ...(ticketId && disp?.acked?.includes(ticketId) ? { acked: true } : {}),
        },
      } : {}),
      delivery: {
        state: deliveryState,
        ...(rep?.summary ? { summary: rep.summary.split('\n')[0]?.slice(0, 120) } : {}),
        ...(rep?.at ? { at: rep.at } : tk?.ended?.at ? { at: tk.ended.at } : {}),
      },
    }
  })
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/**
 * Cleans up an orphaned `<stateDir>.lock` directory left behind if a previous standalone
 * server process crashed abruptly (verified via dead PID in `standalone.pid`).
 */
export function recoverStaleStateLock(stateDir: string): boolean {
  const resolved = resolve(stateDir)
  const lockDir = `${resolved}.lock`
  const pidFile = join(resolved, 'standalone.pid')
  if (!existsSync(lockDir) || !existsSync(pidFile)) return false
  try {
    const recordedPid = Number(readFileSync(pidFile, 'utf8').trim())
    if (recordedPid && recordedPid !== process.pid && !isProcessAlive(recordedPid)) {
      rmSync(lockDir, { recursive: true, force: true })
      rmSync(pidFile, { force: true })
      return true
    }
  } catch {}
  return false
}

/** A connected stream can outlive the last task and hold a staged update open indefinitely. */
export function closeStandaloneListener(server: ReturnType<typeof createServer> | HttpsServer, graceMs = 5000) {
  return new Promise<void>(done => {
    const deadline = setTimeout(() => server.closeAllConnections(), graceMs)
    deadline.unref()
    server.close(() => {
      clearTimeout(deadline)
      done()
    })
  })
}

export async function startStandaloneServer(options: StandaloneServerOptions = {}) {
  const port = options.port ?? (Number(process.env.DSH_SUPERAGENT_PORT ?? process.env.PORT ?? 4318) || 4318)
  const stateDir = resolve(options.stateDir ?? process.env.DSH_SUPERAGENT_STATE_DIR ?? '.rharness-dev/superagent')
  const repoDir = resolve(options.repoDir ?? process.cwd())
  const liveAgents = options.liveAgents ?? true
  let federationFork: { dispose(): void } | undefined
  const getFederation = () => (host.ctx as unknown as { get(key: string): Federation | undefined }).get('federation')
  const pullUrl = options.pullHub?.url ?? (liveAgents ? process.env.RHARNESS_PULL_HUB : undefined)
  let outboundStatus: 'connecting' | 'idle' | 'working' | 'retrying' = 'connecting'
  const outbound = pullUrl ? pullConfig(pullUrl, options.pullHub?.hubId ?? process.env.RHARNESS_PULL_HUB_ID ?? '') : undefined
  const privateToolkitMod = await loadRHToolkitDynamicModule()
  mkdirSync(stateDir, { recursive: true })
  recoverStaleStateLock(stateDir)

  let turnReceipts: TurnReceipts | undefined
  const receipts = () => turnReceipts ??= new TurnReceipts(join(stateDir, 'turn-receipts.sqlite'))
  let mailbox: PullMailbox | undefined
  const pullMailbox = () => mailbox ??= new PullMailbox(join(stateDir, 'worker-pull.sqlite'))
  const runRemote = (body: RemoteTurnRequestBody, onEvent?: (event: { type: string; data: unknown }) => void) =>
    handleIncomingRemoteTurn(body, {
      stateDir, repoRoot: repoDir, onEvent,
      ...(options.driver ? { customDriver: reqItem => options.driver!({ ...reqItem, onToolResult: () => {} }) } : {}),
    })
  const activeProbes = new Set<string>()
  const recentProbes = new Map<string, ProbeResult>()
  let browserInput: BrowserInputLease | undefined
  const browserLease = () => browserInput ??= new BrowserInputLease(runtime.store.get(KV.browser.paused) ?? false)
  let workspace: WorkspaceRecords | undefined
  const workspaceRecords = () => workspace ??= new WorkspaceRecords(join(stateDir, 'workspace-records.sqlite'))
  if (existsSync(join(stateDir,'workspace-records.sqlite'))) workspaceRecords()

  // Seed default sources on first run: Panel + Feishu enabled by default, GitHub disabled until configured.
  const dbPath = join(stateDir, 'orchestrator.sqlite')
  const repoRoot = process.cwd().replaceAll('\\', '/')
  const legacyDetachPrepare = `git -C "${repoRoot}" worktree add --detach "$DSH_SUPERAGENT_DIR" HEAD`
  const defaultPrepare = liveAgents && existsSync(join(process.cwd(), '.git'))
    ? `git -C "${repoRoot}" worktree add -B "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" HEAD`
    : ''
  if (!existsSync(dbPath)) {
    const seedStore = new Store(dbPath)
    const initial = seedStore.settings()
    seedStore.saveSettings(SettingsSchema.parse({
      ...initial,
      sources: {
        ...initial.sources,
        [PANEL_SOURCE]: { enabled: true, config: { operatorId: 'operator', operatorName: 'Operator', listenAll: true } },
        feishu: { enabled: true, config: {} },
        github: { enabled: false, config: {} },
      },
      policy: {
        ...initial.policy,
        sources: {
          ...initial.policy.sources,
          [PANEL_SOURCE]: { allowed: [{ id: 'operator', name: 'Operator' }], admission: {} },
        },
      },
      executor: {
        ...initial.executor,
        ...(defaultPrepare ? { prepare: defaultPrepare } : {}),
      },
    }))
    seedStore.close()
  } else if (defaultPrepare) {
    const checkStore = new Store(dbPath)
    const current = checkStore.settings()
    if (!current.executor.prepare.trim() || current.executor.prepare.trim() === legacyDetachPrepare) {
      checkStore.saveSettings(SettingsSchema.parse({
        ...current,
        executor: { ...current.executor, prepare: defaultPrepare },
      }))
    }
    checkStore.close()
  }

  let promptMaxChars = 100_000
  let admissionContextMaxPages = 10
  let admissionContextTimeoutMs = 15_000

  const machine = {
    stateDir,
    promptMaxChars: { get: () => promptMaxChars, set: (v: number) => { promptMaxChars = v } } as never,
    admissionContextMaxPages: { get: () => admissionContextMaxPages, set: (v: number) => { admissionContextMaxPages = v } } as never,
    admissionContextTimeoutMs: { get: () => admissionContextTimeoutMs, set: (v: number) => { admissionContextTimeoutMs = v } } as never,
  }

  let runtime: Runtime
  let actualPort = port
  let actualHttpsPort: number | undefined
  const layeredConfig = new LayeredConfigManager({
    stateDir,
    ...(options.globalConfigPath ? { globalConfigPath: options.globalConfigPath } : {}),
    ...(options.localConfigPath ? { localConfigPath: options.localConfigPath } : {}),
    ...(options.runtimeConfigOverrides ? { initialRuntimeOverrides: options.runtimeConfigOverrides } : {}),
    watchFiles: options.watchConfigFiles ?? liveAgents,
    cluster: {
      locationLabel: 'datacenter-kv',
      read: () => {
        try { return runtime ? runtime.store.get(KV.config.cluster) : undefined } catch { return undefined }
      },
      write: (doc: ConfigLayerDocument) => {
        if (!runtime) throw new Error('Runtime store not ready')
        runtime.store.set(KV.config.cluster, doc)
      },
    },
  })
  const getBackupCfg = () => layeredConfig.getConfig().backup
  const getDcBackupCfg = () => getBackupCfg().datacenter
  const getMemoryTrashOpts = () => getBackupCfg().memoryTrash
  const getChatTrashOpts = () => getBackupCfg().assistantChatTrash
  const getDisabledPlugins = (): string[] => {
    if (!runtime) return []
    return runtime.store.get(KV.plugins.state)?.disabledPlugins ?? []
  }

  const isPluginEnabled = (pluginId: string): boolean => !getDisabledPlugins().includes(pluginId)
  const readPersonalNotices = createPersonalNoticeReader()
  const loopDetector = new SessionLoopDetector()

  const getRuntimeGuardStats = () => {
    if (!runtime) return defaultRuntimeGuardStats()
    return runtime.store.get(KV.runtimeGuard.stats) ?? defaultRuntimeGuardStats()
  }

  const getModelUsageState = () => {
    if (!runtime) return defaultModelUsageState()
    return runtime.store.get(KV.modelUsage.state) ?? defaultModelUsageState()
  }

  const getLcmDag = () => {
    if (!runtime) return defaultLcmDagState()
    return runtime.store.get(KV.lossless.dag) ?? defaultLcmDagState()
  }

  const getLearnings = (): LearningEntry[] => {
    if (!runtime) return []
    return runtime.store.get(KV.learnings.items) ?? []
  }

  const setLearnings = (next: LearningEntry[]): void => {
    if (!runtime) return
    runtime.store.set(KV.learnings.items, next)
  }

  const getProgressCards = () => {
    if (!runtime) return {}
    return runtime.store.get(KV.progressCards.bySession) ?? {}
  }

  const setProgressCards = (next: ReturnType<typeof getProgressCards>): void => {
    if (!runtime) return
    runtime.store.set(KV.progressCards.bySession, next)
  }

  const panelMemoryScope = (body: Record<string, unknown>, previous?: MemoryEntry) => {
    const scope = memoryScopeSchema.optional().parse(body.scope) ?? (previous ? previous.scope ?? 'shared' : 'personal')
    if (body.role !== undefined) {
      if (scope !== 'role' || (body.role !== 'assistant' && body.role !== 'worker')) throw new Error('Invalid memory role')
      return { scope, scopeKey: body.role }
    }
    const scopeKey = previous?.scope === scope && previous.scopeKey !== undefined ? previous.scopeKey
      : memoryScopeKey(scope, { role: 'assistant', project: repoDir, device: getDeviceIdentity().deviceId })
    return { scope, scopeKey }
  }
  const getMemoryEntries = (): MemoryEntry[] => {
    if (!runtime) return defaultMemories()
    const existing = runtime.store.get(KV.memory.items)
    if (!existing) {
      const seeded = defaultMemories()
      runtime.store.set(KV.memory.items, seeded)
      return seeded
    }
    return existing
  }

  // ---- Personal Assistant Persona / Stickers / Learning / Ambient (`dsh-assistant-persona`, Assistant-only) ----
  const getPersonaConfig = (): AssistantPersonaConfig => {
    if (!runtime) return defaultAssistantPersonaConfig()
    return normalizeAssistantPersonaConfig(runtime.store.get(KV.persona.config) ?? defaultAssistantPersonaConfig())
  }
  const setPersonaConfig = (next: AssistantPersonaConfig, opts?: { sync?: boolean }): void => {
    if (!runtime) return
    runtime.store.set(KV.persona.config, normalizeAssistantPersonaConfig(next))
    if (opts?.sync !== false) syncPersonaAfterMutation()
  }
  const getPersonaLearnings = (): PersonaLearningEntry[] => (runtime ? (runtime.store.get(KV.persona.learnings) ?? []) : [])
  const setPersonaLearnings = (next: PersonaLearningEntry[], opts?: { sync?: boolean; removedIds?: string[] }): void => {
    if (!runtime) return
    const removedIds = opts?.removedIds ?? getPersonaLearnings().filter(e => !next.some(n => n.id === e.id)).map(e => e.id)
    runtime.store.set(KV.persona.learnings, next)
    if (opts?.sync !== false) syncPersonaAfterMutation({ removedLearningIds: removedIds })
  }
  let stickerTimer: ReturnType<typeof setTimeout> | undefined
  let stickerJob: Promise<void> | undefined
  let stickerSyncError = ''
  const stickerStop = new AbortController()
  const queueStickerSync = () => {
    if (!liveAgents || stickerTimer || stickerStop.signal.aborted) return
    stickerTimer = setTimeout(() => { stickerTimer = undefined; void syncStickers() }, 1500)
    stickerTimer.unref()
  }
  const setStickerRecords = (next: StickerRecord[]): void => {
    if (!runtime) return
    const ids = new Set(next.map(item => item.id))
    const removed = (runtime.store.get(KV.persona.stickers) ?? []).filter(item => !ids.has(item.id))
    runtime.store.atomic(() => {
      if (removed.length) {
        const tombstones = runtime.store.get(KV.persona.stickerRemovals) ?? {}
        const now = new Date().toISOString()
        for (const item of removed) tombstones[item.id] = now
        runtime.store.set(KV.persona.stickerRemovals, tombstones)
      }
      runtime.store.set(KV.persona.stickers, next)
    })
    queueStickerSync()
  }
  // Reading stickers lazily purges trash entries past the configured retention window (files deleted, change persisted).
  const getStickerRecords = (): StickerRecord[] => {
    const all = runtime ? (runtime.store.get(KV.persona.stickers) ?? []) : []
    const { list, purged } = purgeExpiredStickerTrash(all, new Date(), getBackupCfg().stickerTrash.retentionHours)
    if (purged.length) setStickerRecords(list)
    return list
  }
  const getAmbientConfig = (): AssistantAmbientConfig => {
    if (!runtime) return defaultAssistantAmbientConfig()
    return normalizeAssistantAmbientConfig(runtime.store.get(KV.ambient.config) ?? defaultAssistantAmbientConfig())
  }
  const setAmbientConfig = (next: AssistantAmbientConfig, opts?: { sync?: boolean; removedIds?: string[] }): void => {
    if (!runtime) return
    const normalized = normalizeAssistantAmbientConfig(next)
    const removedIds = opts?.removedIds
      ?? getAmbientConfig().residentAddresses.filter(a => !normalized.residentAddresses.some(n => n.id === a.id)).map(a => a.id)
    runtime.store.set(KV.ambient.config, normalized)
    if (opts?.sync !== false) syncPersonaAfterMutation({ removedAddressIds: removedIds })
  }
  /** Amap key: env `RHARNESS_AMAP_KEY` wins; otherwise the UI-stored key. Never sent back to clients. */
  const getAmapApiKey = (): string | undefined => {
    const fromEnv = process.env.RHARNESS_AMAP_KEY?.trim()
    if (fromEnv) return fromEnv
    const stored = runtime?.store.get(KV.ambient.amap)?.apiKey?.trim()
    return stored || undefined
  }
  const getWeatherCache = (): WeatherCache | undefined => runtime?.store.get(KV.ambient.weather)
  const setWeatherCache = (next: WeatherCache): void => { if (runtime) runtime.store.set(KV.ambient.weather, next) }
  const getNewsCache = (): NewsCache | undefined => runtime?.store.get(KV.ambient.news)
  const setNewsCache = (next: NewsCache): void => { if (runtime) runtime.store.set(KV.ambient.news, next) }
  const getAmbientSnapshot = () => {
    const cfg = getAmbientConfig()
    const profiles = runtime?.store.get(KV.modelProfiles.config)
    return buildAmbientSnapshot(cfg, getWeatherCache(), new Date(), {
      ...(profiles?.dayModeOverride ? { dayModeOverride: profiles.dayModeOverride } : {}),
      ...(profiles?.customHolidays ? { customHolidays: profiles.customHolidays } : {}),
      ...(profiles?.customWorkdays ? { customWorkdays: profiles.customWorkdays } : {}),
    })
  }
  /** Background ambient refresh: home-city weather every ~45 min + news every ~90 min; failures degrade silently to stale cache. */
  const refreshAmbientCachesInBackground = async (): Promise<void> => {
    try {
      if (!runtime || !isPluginEnabled('dsh-assistant-persona')) return
      const cfg = getAmbientConfig()
      if (cfg.weatherEnabled && !isWeatherCacheFresh(getWeatherCache(), cfg.homeCity.name)) {
        try { setWeatherCache(await fetchWeatherForCity(cfg.homeCity)) } catch {}
      }
      if (cfg.newsEnabled && !isNewsCacheFresh(getNewsCache())) {
        try { setNewsCache(await fetchAllNews()) } catch {}
      }
    } catch { /* store may already be closed during shutdown/tests */ }
  }
  /** If the model appended `[sticker:...]`, validates it against the gallery + frequency/cooldown policy and attaches it. */
  const attachStickerToBotText = (rawText: string, selectedId?: string): { text: string; sticker?: StickerRecord } => {
    const records = getStickerRecords()
    const parsed = parseStickerMarker(rawText, records)
    const sticker = selectedId ? records.find(r => r.id === selectedId && !r.deletedAt) : parsed.sticker
    if (selectedId && !sticker) return { text: '表情包已不可用，未能附到本条回复。' }
    if (!sticker) return { text: parsed.cleanText }
    const cfg = getPersonaConfig()
    const recentBotFlags = (runtime.store.get(KV.assistant.messages) ?? []).filter(m => m.bot).slice(-6).map(m => Boolean(m.sticker))
    // Cooldown/frequency curbs casual-chat spam, but must not eat a sticker the user explicitly asked for
    // ("再来一张" right after a previous sticker should still send).
    const lastUserText = (runtime.store.get(KV.assistant.messages) ?? []).find(m => m.id === activeAssistantMessageId)?.text ?? ''
    const explicitUserRequest = /(表情|贴纸|sticker|gif|再来一?[张个]|来一?[张个]|发一?[张个]|丢一?[张个])/i.test(lastUserText)
      || (lastUserText.includes(sticker.name) && /发|来|贴|send|show/i.test(lastUserText))
    if (!explicitUserRequest && !stickerAllowedByPolicy(cfg, recentBotFlags)) return { text: parsed.cleanText }
    if (!readStickerFile(sticker)) return { text: '表情包原图缺失，未能附到本条回复。' }
    const used: StickerRecord = { ...sticker, useCount: sticker.useCount + 1, lastUsedAt: new Date().toISOString() }
    setStickerRecords(records.map(r => (r.id === used.id ? used : r)))
    return { text: parsed.cleanText, sticker: used }
  }
  /** Sends the attached sticker as a real Feishu image (uploaded once per sticker, `image_key` cached on the record). */
  const deliverFeishuSticker = async (sticker: StickerRecord): Promise<void> => {
    let key = sticker.feishuImageKey
    if (!key) {
      const bytes = readStickerFile(sticker)
      if (!bytes) throw new Error('表情包原图缺失')
      key = await uploadFeishuImage(bytes, sticker.mediaType)
      setStickerRecords(getStickerRecords().map(r => (r.id === sticker.id ? { ...r, feishuImageKey: key } : r)))
    }
    await sendFeishuImageMessage(key)
  }
  /** Accumulates persistence changes made/staged during the active `claw-assistant-main` turn, flushed onto `replyMeta.persistenceChanges`. */
  const inFlightPersistenceChanges: PersistenceChangeRecord[] = []
  const recordPersistenceChange = (input: Omit<PersistenceChangeRecord, 'id' | 'createdAt'>): PersistenceChangeRecord => {
    const rec: PersistenceChangeRecord = {
      ...input,
      id: `pchg-${Date.now()}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`,
      createdAt: new Date().toISOString(),
    }
    inFlightPersistenceChanges.push(rec)
    return rec
  }

  const saveChatMemory = (message: Pick<AssistantStoredMessage, 'id' | 'text' | 'at'>): void => {
    if (!isPluginEnabled('dsh-memory')) return
    const saved = rememberChatMessage(getMemoryEntries(), message)
    if (!saved) return
    setMemoryEntries(saved.list)
    recordPersistenceChange({
      domain: 'memory', mode: 'auto', status: 'applied', toolName: 'memory_auto_extract',
      summary: `自动记住「${saved.entry.title}」：${saved.entry.content.slice(0, 60)}`,
      patch: { domain: 'memory', op: 'add', entryId: saved.entry.id, after: saved.entry },
    })
  }

  const autoLearnPersonaFromUserText = (text: string): void => {
    if (!isPluginEnabled('dsh-assistant-persona')) return
    const cfg = getPersonaConfig()
    if (!cfg.learningEnabled || !text.trim()) return
    const learned = extractPersonaLearningFromUserMessage(text)
    if (learned) {
      const prevList = getPersonaLearnings()
      const before = prevList.find(e => e.content.toLowerCase() === learned.content.trim().replace(/\s+/g, ' ').slice(0, 240).toLowerCase())
      const saved = savePersonaLearning(prevList, { ...learned, source: 'auto' })
      setPersonaLearnings(saved.list)
      recordPersistenceChange({
        domain: 'learning',
        mode: 'auto',
        status: 'applied',
        summary: `自动记住默契（${saved.entry.kind}）：「${saved.entry.content}」`,
        toolName: 'persona_auto_learn',
        patch: { domain: 'learning', op: 'add', entryId: saved.entry.id, ...(before ? { before } : {}), after: saved.entry },
      })
    }
  }

  /**
   * Persona/ambient state (resident addresses, persona config, learnings, stored Amap key) has ONE
   * authoritative home: the node tagged `数据中心` (data center). Other nodes keep a
   * local cache — mutations push up to the data center, it broadcasts applied changes to every
   * cache, and a periodic pull reconciles anything edited while it was unreachable (offline
   * edits merge by id / newer `updatedAt`; deletions ride along as tombstones until acked).
   * With no data-center node in the group a node simply stays standalone-local. Sticker originals use a separate, verified transfer.
   */
  const isLocalDataCenter = (): boolean => {
    if (!runtime) return false
    return isDataCenterNode(getDeviceIdentity().tags)
  }
  const findDataCenterPeer = () => getRegisteredNodes()
    .filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    .find(n => isDataCenterNode(n.tags))
  const getPersonaSyncMeta = (): { dirty?: boolean; removedAddressIds?: string[]; removedLearningIds?: string[]; lastDataCenterSyncAt?: string } =>
    (runtime?.store.get(KV.persona.syncMeta) ?? {})
  const setPersonaSyncMeta = (patch: Partial<ReturnType<typeof getPersonaSyncMeta>>): void => {
    if (runtime) runtime.store.set(KV.persona.syncMeta, { ...getPersonaSyncMeta(), ...patch })
  }
  type PersonaSyncOpts = {
    removedAddressIds?: string[]
    removedLearningIds?: string[]
    /** Explicit Amap-key override ('' clears peers); defaults to the stored key when one exists. */
    amapApiKey?: string
  }
  const personaStatePayload = (opts?: PersonaSyncOpts): Record<string, unknown> => {
    const storedAmapKey = runtime?.store.get(KV.ambient.amap)?.apiKey?.trim()
    return {
      personaConfig: getPersonaConfig(),
      learnings: getPersonaLearnings(),
      ambientConfig: getAmbientConfig(),
      ...(opts?.removedAddressIds?.length ? { removedAddressIds: opts.removedAddressIds } : {}),
      ...(opts?.removedLearningIds?.length ? { removedLearningIds: opts.removedLearningIds } : {}),
      ...(storedAmapKey ? { amapApiKey: storedAmapKey } : {}),
      ...(opts?.amapApiKey !== undefined ? { amapApiKey: opts.amapApiKey } : {}),
    }
  }
  const postPersonaStateToNode = async (node: { endpoints?: string[]; url: string }, opts?: PersonaSyncOpts): Promise<boolean> => {
    const endpoints = [...new Set([...(node.endpoints ?? []), node.url])].filter(Boolean)
    for (const ep of endpoints) {
      try {
        const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/assistant/persona-sync`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
          body: JSON.stringify(personaStatePayload(opts)),
          signal: AbortSignal.timeout(4000),
        })
        if (res.ok) return true
      } catch {}
    }
    return false
  }
  /** Data center → every peer cache. */
  const broadcastPersonaAmbientStateToPeers = async (opts?: PersonaSyncOpts): Promise<void> => {
    if (!runtime) return
    const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    await Promise.allSettled(peers.map(peer => postPersonaStateToNode(peer, opts)))
  }
  /** Non-data-center → data-center push. Failures (or no data center yet) keep the change dirty + tombstones pending. */
  const pushPersonaStateToDataCenter = async (opts?: PersonaSyncOpts): Promise<void> => {
    try {
      if (!runtime || isLocalDataCenter()) return
      const meta = getPersonaSyncMeta()
      const removedAddressIds = [...new Set([...(meta.removedAddressIds ?? []), ...(opts?.removedAddressIds ?? [])])]
      const removedLearningIds = [...new Set([...(meta.removedLearningIds ?? []), ...(opts?.removedLearningIds ?? [])])]
      const hub = findDataCenterPeer()
      if (!hub) {
        setPersonaSyncMeta({ dirty: true, removedAddressIds, removedLearningIds })
        return
      }
      const ok = await postPersonaStateToNode(hub, { ...opts, removedAddressIds, removedLearningIds })
      setPersonaSyncMeta(ok
        ? { dirty: false, removedAddressIds: [], removedLearningIds: [], lastDataCenterSyncAt: new Date().toISOString() }
        : { dirty: true, removedAddressIds, removedLearningIds })
    } catch { /* store may already be closed during shutdown/tests */ }
  }
  /** Every persona/ambient mutation funnels through here: the data center broadcasts, others push up. */
  const syncPersonaAfterMutation = (opts?: PersonaSyncOpts): void => {
    if (!runtime) return
    if (isLocalDataCenter()) void broadcastPersonaAmbientStateToPeers(opts)
    else void pushPersonaStateToDataCenter(opts)
  }
  /**
   * Non-data-center reconciliation: adopt the data center's authoritative state; if local offline
   * edits are pending (`dirty`), merge them over its state (local scalars win, entries unioned,
   * tombstones honoured) and push the merged result back up as the new truth.
   */
  const pullPersonaStateFromDataCenter = async (): Promise<void> => {
    try {
      if (!runtime || isLocalDataCenter()) return
      const hub = findDataCenterPeer()
      if (!hub) return
      const endpoints = [...new Set([...(hub.endpoints ?? []), hub.url])].filter(Boolean)
      let remote: Record<string, unknown> | undefined
      for (const ep of endpoints) {
        try {
          const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/assistant/persona-sync`, {
            headers: { 'x-orchestrator-request': '1' },
            signal: AbortSignal.timeout(4000),
          })
          if (res.ok) { remote = (await res.json()) as Record<string, unknown>; break }
        } catch {}
      }
      if (!remote) return
      const remoteAmbient = normalizeAssistantAmbientConfig(remote.ambientConfig ?? defaultAssistantAmbientConfig())
      const remoteLearnings = Array.isArray(remote.learnings) ? (remote.learnings as PersonaLearningEntry[]) : []
      const meta = getPersonaSyncMeta()
      if (meta.dirty) {
        setAmbientConfig(mergeAmbientConfigForSync(remoteAmbient, getAmbientConfig(), meta.removedAddressIds ?? []), { sync: false })
        runtime.store.set(KV.persona.learnings, mergePersonaLearningsForSync(remoteLearnings, getPersonaLearnings(), meta.removedLearningIds ?? []))
        await pushPersonaStateToDataCenter()
        void refreshAmbientCachesInBackground()
        return
      }
      if (remote.personaConfig && typeof remote.personaConfig === 'object') {
        setPersonaConfig(remote.personaConfig as AssistantPersonaConfig, { sync: false })
      }
      runtime.store.set(KV.persona.learnings, mergePersonaLearningsForSync(getPersonaLearnings(), remoteLearnings))
      setAmbientConfig(mergeAmbientConfigForSync(getAmbientConfig(), remoteAmbient), { sync: false })
      if (typeof remote.amapApiKey === 'string' && remote.amapApiKey.trim()) {
        runtime.store.set(KV.ambient.amap, { apiKey: remote.amapApiKey.trim() })
      }
      setPersonaSyncMeta({ lastDataCenterSyncAt: new Date().toISOString() })
      // Also pull cluster-wide layered config overrides from the Data Center
      for (const ep of endpoints) {
        try {
          const cfgRes = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/config/cluster-doc`, {
            headers: { 'x-orchestrator-request': '1' },
            signal: AbortSignal.timeout(4000),
          })
          if (cfgRes.ok) {
            const cfgData = (await cfgRes.json()) as { doc?: ConfigLayerDocument | null }
            if (cfgData.doc && typeof cfgData.doc === 'object') {
              runtime.store.set(KV.config.cluster, cfgData.doc)
              layeredConfig.reload(true)
            }
            break
          }
        } catch {}
      }
      void refreshAmbientCachesInBackground()
    } catch { /* store may already be closed during shutdown/tests */ }
  }

  const broadcastMemoriesStateToPeers = async (mode: 'merge' | 'replace' = 'merge'): Promise<void> => {
    if (!runtime) return
    const memories = runtime.store.get(KV.memory.items) ?? defaultMemories()
    const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    await Promise.allSettled(
      peers.map(async peer => {
        const endpoints = [...new Set([...(peer.endpoints ?? []), peer.url])].filter(Boolean)
        for (const ep of endpoints) {
          try {
            const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/memories/sync`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-orchestrator-request': '1',
              },
              body: JSON.stringify({ mode, memories: memories.filter(m => m.scope !== 'device'), deletions: runtime.store.get(KV.memory.deletions) ?? {} }),
              signal: AbortSignal.timeout(4000),
            })
            if (res.ok) break
          } catch {}
        }
      }),
    )
  }

  const normalizeMemoryScopes = (entries: MemoryEntry[]) => entries.some(e => !e.scope && e.source === 'user')
    ? repairChatMemoryScopes(entries, runtime.store.get(KV.assistant.messages) ?? []) : entries
  const repairStoredMemoryScopes = () => {
    const entries = runtime.store.get(KV.memory.items)
    if (!entries) return
    const normalized = normalizeMemoryScopes(entries)
    if (normalized !== entries) runtime.store.set(KV.memory.items, normalized)
  }
  const setMemoryEntries = (next: MemoryEntry[], syncMode: 'merge' | 'replace' | 'none' = 'merge'): void => {
    if (!runtime) return
    if (syncMode !== 'none') {
      const current = getMemoryEntries()
      const syncedIds = new Set(next.filter(item => item.scope !== 'device').map(item => item.id))
      const deleted = { ...(runtime.store.get(KV.memory.deletions) ?? {}) }
      const at = new Date().toISOString()
      for (const item of current) if (!syncedIds.has(item.id) && item.scope !== 'device') deleted[item.id] = at
      // A deliberate restore advances the record past its replicated tombstone.
      next = next.map(item => deleted[item.id] && item.updatedAt <= deleted[item.id]! ? { ...item, updatedAt: new Date(Math.max(Date.now(), Date.parse(deleted[item.id]!) + 1)).toISOString() } : item)
      runtime.store.set(KV.memory.deletions, deleted)
    }
    runtime.store.set(KV.memory.items, normalizeMemoryScopes(next))
    if (syncMode !== 'none') {
      void broadcastMemoriesStateToPeers(syncMode)
    }
  }

  const getDeviceIdentity = () => {
    const existing = runtime?.store.get(KV.deviceGroup.identity)
    const identity = ensureDeviceIdentity(existing, actualPort)
    if (runtime && (!existing || existing.endpoints.join(',') !== identity.endpoints.join(','))) {
      runtime.store.set(KV.deviceGroup.identity, identity)
    }
    return identity
  }

  const trustedPeers = () => {
    const identity = getDeviceIdentity(), packet = runtime.store.get(KV.deviceGroup.packet)
    return [identity.publicKeyB64, ...(packet ? verifyAndExtractGroupMembers(packet).map(member => member.publicKeyB64) : [])]
  }

  const pairedGroupMembers = () => {
    const packet = runtime.store.get(KV.deviceGroup.packet)
    if (!packet) return []
    const self = runtime.store.get(KV.deviceGroup.identity)?.deviceId
    return verifyAndExtractGroupMembers(packet).filter(m => m.deviceId !== self)
  }
  const peerEndpoints = (m: ReturnType<typeof pairedGroupMembers>[number]) =>
    [...new Set([...(m.endpoints.filter(ep => {
      try { return m.tailscaleIps?.includes(new URL(ep).hostname) } catch { return false }
    })), ...m.endpoints])].filter(ep => /^https?:\/\//i.test(ep))
  let eventStore: AssistantEvents | undefined
  const events = () => eventStore ??= new AssistantEvents(join(stateDir, 'assistant-events.sqlite'), {
    maxSnapshotsPerNode: () => getBackupCfg().storageSnapshots.maxPerNode,
  })
  const storageIdentity = () => runtime.store.get(KV.deviceGroup.identity) ?? getDeviceIdentity()
  const centralizedDiscovery = () => {
    const packet = runtime.store.get(KV.deviceGroup.packet)
    return !!packet && !!verifySignedClaim(packet.root).discovery
  }
  const discoveryNotices = (shared = false): AssistantEvent[] => {
    if (shared) {
      try {
        const cfg = JSON.parse(readFileSync(join(stateDir,'discovery-sources.json'),'utf8'))
        if (cfg.sharePicks !== true || cfg.enabled !== true || cfg.notify !== true) return []
      } catch { return [] }
    }
    const ids = new Set((runtime.store.get(KV.clawfeed.items) ?? []).filter(n => n.tag === 'Proactive discovery').map(n => n.id))
    const feedback = runtime.store.get(KV.discovery.feedback) ?? {}
    const origin = storageIdentity().deviceId
    return (runtime.store.get(KV.discovery.state)?.candidates ?? [])
      .filter(c => (!shared || c.share === true) && ids.has(c.id) && feedback[c.id]?.action !== 'dismiss')
      .map(c => ({
        id:c.id, kind:'event', source:'主动发现', type:'discovery.news', severity:'info', at:c.firstSeenAt,
        origin, key:c.id, title:c.title.slice(0,200),
        text:[c.reason,c.nextStep,...c.sources].join('\n'), data:{sources:c.sources,publishedAt:c.publishedAt ?? null},
      }))
  }
  const storage = new StorageService({ db: events, identity: storageIdentity, enabled: () => isPluginEnabled('dsh-storage-health'),
    additionalEvents: () => centralizedDiscovery() ? [] : discoveryNotices(true),
    peers: () => pairedGroupMembers().map(m => ({ id:m.deviceId, name:m.deviceName, key:m.publicKeyB64, endpoints:peerEndpoints(m) })),
    once: (key,digest,run) => workspaceRecords().performOnce(key,digest,run),
    canDeliver: () => !!loadStandaloneFeishuCredentials()?.dmChatId,
    deliver: async (event: AssistantEvent) => {
      const name = storage.nodes().find(n => n.id === event.origin)?.name ?? event.source
      const r = await sendFeishuDirectMessage(name + ' · ' + event.title + '\n' + event.text, undefined, 'chat_id', event.id.slice(0,32))
      if (!r.ok) throw new Error(r.error ?? 'Feishu delivery failed')
    },
  })
  const connectivity = new NodeConnectivity(
    () => runtime.store.get(KV.deviceGroup.identity) ?? getDeviceIdentity(),
    () => {
      const paired = pairedGroupMembers()
      const slugs = new Set(paired.map(m => m.deviceName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || m.deviceId.slice(0, 8)))
      const manual = (runtime.store.get(KV.nodes.registry) ?? []).filter(n => n.id !== 'local' && !slugs.has(n.id))
      return [
        ...paired.map(m => ({ id: m.deviceId, name: m.deviceName, key: m.publicKeyB64, endpoints: diagnosticEndpoints(peerEndpoints(m)) })),
        ...manual.map(n => ({ id: 'manual:' + n.id, name: n.name, endpoints: diagnosticEndpoints([n.url, ...(n.endpoints ?? [])]) })),
      ]
    },
    () => {
      const pools = nativeModelQueue.snapshot()
      return { queued: pools.reduce((sum, p) => sum + p.queued, 0), cooldownMs: Math.max(0, ...pools.map(p => p.cooldownMs)) }
    },
  )

  const syncStickers = () => {
    if (stickerJob || stickerStop.signal.aborted || !runtime || isLocalDataCenter() || !isPluginEnabled('dsh-assistant-persona')) return stickerJob
    const packet = runtime.store.get(KV.deviceGroup.packet)
    if (!packet) return
    const center = verifyAndExtractGroupMembers(packet).find(member => isDataCenterNode(member.tags))
    if (!center) return
    const origin = center.endpoints.find(ep => ep.startsWith('https://')) ??
      (center.tailscaleDnsName?.endsWith('.ts.net') ? 'https://' + center.tailscaleDnsName : undefined)
    if (!origin) return
    const records = getStickerRecords(), removals = runtime.store.get(KV.persona.stickerRemovals) ?? {}
    stickerJob = publishStickerGallery(getDeviceIdentity(), { ...center, origin }, { records, removals }, stickerStop.signal)
      .then(() => { stickerSyncError = '' })
      .catch((error: unknown) => {
        if (stickerStop.signal.aborted) return
        stickerSyncError = error instanceof Error ? error.message : 'Sticker sync failed'
      })
      .finally(() => { stickerJob = undefined })
    return stickerJob
  }
  const getRegisteredNodes = (): WorkerNodeRecord[] => {
    const local = defaultLocalNode(actualPort)
    if (!runtime) return [local]
    const identity = getDeviceIdentity()
    const saved = runtime.store.get(KV.nodes.registry) ?? []
    const groupPacket = runtime.store.get(KV.deviceGroup.packet)
    const owner = groupPacket && verifySignedClaim(groupPacket.root).discovery
    local.tags = discoveryTags(identity.tags, owner?.tag === DISCOVERY_TAG && owner.deviceId === identity.deviceId)
    const merged = groupMembersToWorkerNodes(identity.deviceId, groupPacket, saved)
    return [local, ...merged.filter(n => n.id !== 'local')]
  }

  const resolveActiveRoleModels = () => {
    const s = runtime.store.settings()
    const fallback = { eval: s.eval.model, executor: s.executor.model }
    const savedProfiles = runtime.store.get(KV.modelProfiles.config)
    const defaults = defaultModelProfilesConfig(fallback)
    if (!savedProfiles) {
      const resolved = resolveEffectiveModelProfile(defaults, fallback)
      return {
        assistant: resolved.assistantModel,
        eval: s.eval.model,
        executor: s.executor.model,
        profilesState: {
          config: defaults,
          ...resolved,
        },
      }
    }
    const normalizedConfig: ModelProfilesConfig = {
      activeProfileId: savedProfiles.activeProfileId || 'profile-1',
      ...(savedProfiles.dayModeOverride ? { dayModeOverride: savedProfiles.dayModeOverride } : {}),
      ...(savedProfiles.customHolidays ? { customHolidays: savedProfiles.customHolidays } : {}),
      ...(savedProfiles.customWorkdays ? { customWorkdays: savedProfiles.customWorkdays } : {}),
      profiles: (savedProfiles.profiles?.length ? savedProfiles.profiles : defaults.profiles).map(p =>
        normalizeProfileGroup(p, defaults.profiles[0]!.eval.defaultModel, defaults.profiles[0]!.executor.defaultModel),
      ),
    }
    const resolved = resolveEffectiveModelProfile(normalizedConfig, fallback)
    return {
      assistant: resolved.assistantModel,
      eval: resolved.evalModel,
      executor: resolved.executorModel,
      profilesState: {
        config: normalizedConfig,
        ...resolved,
      },
    }
  }

  const getAssistantContextConfig = (): AssistantContextConfig => {
    if (!runtime) return DEFAULT_ASSISTANT_CONTEXT_CONFIG
    return runtime.store.get(KV.assistant.contextConfig) ?? DEFAULT_ASSISTANT_CONTEXT_CONFIG
  }

  const host = createStandaloneHost({
    stateDir,
    port,
    liveAgents,
    roleModel: sessionId => {
      if (!runtime) return undefined
      const savedProfiles = runtime.store.get(KV.modelProfiles.config)
      if (!savedProfiles) {
        const s = runtime.store.settings()
        return sessionId === runtime.masterId || sessionId === ASSISTANT_SESSION_ID ? s.eval.model : s.executor.model
      }
      const active = resolveActiveRoleModels()
      if (sessionId === ASSISTANT_SESSION_ID) return active.assistant
      if (sessionId === runtime.masterId) return active.eval
      return active.executor
    },
    eventWindowFilter: (sessionId, events) => {
      if (sessionId !== ASSISTANT_SESSION_ID || !runtime || events.length <= 1) return events
      const cfg = getAssistantContextConfig()
      const lcmCfg = runtime.store.get(KV.plugins.config('dsh-lossless-context')) ?? {}
      const limit = Number.isFinite(Number(lcmCfg.freshTailCount))
        ? Math.max(0, Number(lcmCfg.freshTailCount))
        : cfg.recentMessagesLimit
      let sliceStart = 0
      if (cfg.contextResetAt) {
        const resetIdx = events.findIndex(e => e.at >= cfg.contextResetAt!)
        sliceStart = resetIdx >= 0 ? resetIdx : events.length - 1
      }
      if (limit > 0) {
        let msgCount = 0
        for (let i = events.length - 1; i >= sliceStart; i--) {
          const t = events[i]!.type
          if (t === 'user/message' || t === 'assistant/message') {
            msgCount++
            if (msgCount >= limit) {
              sliceStart = Math.max(sliceStart, i)
              break
            }
          }
        }
      }
      return events.slice(sliceStart)
    },
    driver: async req => {
      const turnStartMs = Date.now()
      const roleForUsage: 'assistant' | 'eval' | 'worker' =
        req.sessionId === ASSISTANT_SESSION_ID
          ? 'assistant'
          : req.sessionId.startsWith('worker-')
            ? 'worker'
            : 'eval'
      loopDetector.resetSession(req.sessionId)

      // Wrap tools for Assistant & Worker sessions with Runtime Guardrails (Loop Detection + Anti-Injection + Tokenjuice)
      const guardedTools = new Map(req.tools)
      if (roleForUsage !== 'eval' && isPluginEnabled('dsh-runtime-guard')) {
        const externalTools = new Set([
          'email_check',
          'email_read',
          'web_readability',
          'research_search',
          'siyuan_search',
          'siyuan_read',
          'clawfeed_recent',
        ])
        const guardCfg = runtime?.store.get(KV.plugins.config('dsh-runtime-guard')) ?? {}
        const maxRepeats = Math.max(2, Math.min(8, Number(guardCfg.maxIdenticalToolRepeats ?? 3)))
        const maxChars = Math.max(1500, Math.min(40000, Number(guardCfg.tokenjuiceMaxChars ?? 10000)))

        for (const [tName, spec] of req.tools.entries()) {
          guardedTools.set(tName, {
            ...spec,
            execute: async (args: unknown, execCtx: { signal: AbortSignal }) => {
              const check = loopDetector.checkBeforeCall(req.sessionId, tName, args, maxRepeats)
              if (check.blocked) {
                if (runtime) {
                  const st = getRuntimeGuardStats()
                  st.loopsBroken++
                  st.recentEvents.unshift({
                    id: `grd-${Date.now()}`,
                    kind: 'loop-breaker',
                    sessionId: req.sessionId,
                    toolName: tName,
                    detail: `拦截连续重复调用 (${tName})`,
                    at: new Date().toISOString(),
                  })
                  st.recentEvents = st.recentEvents.slice(0, 30)
                  runtime.store.set(KV.runtimeGuard.stats, st)
                }
                return { ok: false, blockedByLoopGuard: true, error: check.reason }
              }
              try {
                const rawOut = await spec.execute(args, execCtx)
                loopDetector.recordOutcome(req.sessionId, check.signature, rawOut)
                const processed = processToolResultWithGuards(rawOut, {
                  enableTokenjuice: guardCfg.enableTokenjuice !== false,
                  enableAntiInjection: guardCfg.enableAntiInjection !== false,
                  maxStringChars: maxChars,
                  isExternalSourceTool: externalTools.has(tName),
                })
                if (runtime && (processed.compacted || processed.injectionsDetected > 0)) {
                  const st = getRuntimeGuardStats()
                  if (processed.compacted) {
                    st.compactedCalls++
                    st.compactedCharsTotal += processed.savedChars
                    st.estimatedTokensSaved += Math.max(1, Math.ceil(processed.savedChars * 0.3))
                    st.recentEvents.unshift({
                      id: `grd-${Date.now()}-tj`,
                      kind: 'tokenjuice',
                      sessionId: req.sessionId,
                      toolName: tName,
                      detail: `脱水压缩节省 ${processed.savedChars} 字符`,
                      at: new Date().toISOString(),
                    })
                  }
                  if (processed.injectionsDetected > 0) {
                    st.injectionsNeutralized += processed.injectionsDetected
                    st.recentEvents.unshift({
                      id: `grd-${Date.now()}-ai`,
                      kind: 'anti-injection',
                      sessionId: req.sessionId,
                      toolName: tName,
                      detail: `净化 ${processed.injectionsDetected} 处可疑注入 (${processed.injectionLabels.join(',')})`,
                      at: new Date().toISOString(),
                    })
                  }
                  st.recentEvents = st.recentEvents.slice(0, 30)
                  runtime.store.set(KV.runtimeGuard.stats, st)
                }
                return processed.result
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err)
                loopDetector.recordOutcome(req.sessionId, check.signature, { error: errMsg })
                if (runtime && isPluginEnabled('dsh-self-improving')) {
                  const rec = recordLearningEvent(getLearnings(), {
                    kind: 'tool_error',
                    title: `工具异常 (${tName})`,
                    detail: errMsg.slice(0, 400),
                    suggestedRule: `调用 ${tName} 时注意参数与前置条件：${errMsg.slice(0, 120)}`,
                    sourceSessionId: req.sessionId,
                  })
                  setLearnings(rec.list)
                }
                throw err
              }
            },
          })
        }
      }

      const recordUsageAfterTurn = (replyText: string) => {
        if (!runtime || !isPluginEnabled('dsh-model-usage')) return
        const inputChars =
          req.systemPrompt.length +
          req.messages.reduce(
            (sum, m) => sum + m.content.reduce((s2, p) => s2 + (typeof p.text === 'string' ? p.text.length : 200), 0),
            0,
          )
        const nextUsage = recordModelTurnUsage(getModelUsageState(), {
          provider: req.provider,
          model: req.model,
          role: roleForUsage,
          inputChars,
          outputChars: replyText.length,
          durationMs: Date.now() - turnStartMs,
        })
        runtime.store.set(KV.modelUsage.state, nextUsage)
      }

      const effectiveReq = { ...req, tools: guardedTools }

      if (runtime && effectiveReq.sessionId.startsWith('worker-')) {
        const ticketId = effectiveReq.sessionId.slice('worker-'.length)
        const ticket = runtime.store.tickets.get(ticketId)
        const nodes = getRegisteredNodes()
        let assigned = runtime.store.get(KV.nodes.ticketNode(ticketId))
        if (!assigned) {
          const originText = ticket ? (runtime.store.triggers.get(ticket.origin.triggerId)?.text ?? ticket.title) : ''
          const chosen = selectWorkerNode(nodes, undefined, originText)
          assigned = {
            nodeId: chosen.id,
            nodeName: chosen.name,
            ...(chosen.gitUrl ? { gitSource: chosen.gitUrl } : {}),
          }
          runtime.store.set(KV.nodes.ticketNode(ticketId), assigned)
        }
        const targetNode = nodes.find(n => n.id === assigned.nodeId && n.status === 'online' && n.id !== 'local' && (n.url || n.tags.includes('pull-worker')))
        if (targetNode) {
          const hubIdentity = getDeviceIdentity()
          const hubEndpoints = listenHost === '0.0.0.0'
            ? [...new Set([...(hubIdentity.endpoints ?? []), `http://127.0.0.1:${actualPort}`])]
            : [`http://127.0.0.1:${actualPort}`]
          const remoteRes = await dispatchTurnToRemoteNode({
            node: targetNode,
            hubIdentity,
            pull: (...args) => pullMailbox().dispatch(...args),
            rememberDispatch: (token, tools) => {
              const key = KV.nodes.dispatch(effectiveReq.sessionId)
              const digest = sha256Hex(token)
              runtime.store.set(key, { digest, tools, expiresAt: Date.now() + 24 * 3600_000 })
              return () => { if (runtime.store.get(key)?.digest === digest) runtime.store.delete(key) }
            },
            hubUrl: hubEndpoints[0] ?? `http://127.0.0.1:${actualPort}`,
            hubEndpoints,
            sessionId: effectiveReq.sessionId,
            ticketId,
            ...(ticket?.execution?.name ? { worktreeName: ticket.execution.name } : {}),
            provider: effectiveReq.provider,
            model: effectiveReq.model,
            ...(effectiveReq.reasoningEffort ? { reasoningEffort: effectiveReq.reasoningEffort } : {}),
            systemPrompt: effectiveReq.systemPrompt,
            messages: effectiveReq.messages,
            tools: effectiveReq.tools,
            signal: effectiveReq.signal,
            onEvent: effectiveReq.onEvent,
            onToolResult: effectiveReq.onToolResult,
          })
            const gitSource = remoteRes.worktreeDir || remoteRes.repoRoot || targetNode.gitUrl || targetNode.url
            if (gitSource && remoteRes.branch) {
              const synced = syncRemoteNodeGitBranch({
                hubRepoRoot: process.cwd(),
                remoteGitSource: gitSource,
                branch: remoteRes.branch,
                ...(ticket?.title ? { title: ticket.title } : {}),
                ...(remoteRes.gitBundleB64 ? { gitBundleB64: remoteRes.gitBundleB64 } : {}),
                ...(ticket?.execution?.directory ? { localWorktreeDir: ticket.execution.directory } : {}),
                ...(remoteRes.syncedFiles ? { syncedFiles: remoteRes.syncedFiles } : {}),
              })
              runtime.store.set(KV.nodes.ticketNode(ticketId), {
                ...assigned,
                gitSource,
                branch: remoteRes.branch,
                synced: synced.merged,
              })
            }
          recordUsageAfterTurn(remoteRes.replyText)
          return remoteRes.replyText
        }
      }
      if (options.driver) {
        const out = (await options.driver(effectiveReq)) ?? ''
        recordUsageAfterTurn(out)
        return out
      }
      if (!liveAgents) {
        return await new Promise<string>(() => {})
      }
      const { onToolResult: _onToolResult, ...nativeRequest } = effectiveReq
      const { runNativeModelTurn } = await import('../app/local-drivers.ts')
      const out = await runNativeModelTurn(nativeRequest)
      recordUsageAfterTurn(out)
      return out
    },
  })
  const native = new NativeRuntime(stateDir,
    options.discoveryEndpoints ? {
      RHARNESS_OLLAMA_URL: options.discoveryEndpoints.ollama, SEARXNG_URL: options.discoveryEndpoints.searxng, TAVILY_API_KEY: '',
    } : { RHARNESS_DISCOVERY_MODEL_DISABLED: liveAgents ? '0' : '1' })
  const conversationHistory = new ConversationHistory(native)
  const discovery = new DiscoveryRouter({
    identity: storageIdentity, packet: () => runtime.store.get(KV.deviceGroup.packet),
    save: packet => runtime.store.set(KV.deviceGroup.packet, packet), endpoints: peerEndpoints,
    invoke: async (method,body,remote) => {
      if (method === 'discovery.notices') return discoveryNotices(remote)
      // A paired gateway can maintain subscriptions, but cannot browse or select files on the owner.
      const localFields = ['platforms','sources','noteFolders','includePersonalAssistant','includeRharnessConversations']
      if (remote && method === 'discovery.configure') {
        const current = await native.request('news.discovery','discovery.settings',{}) as {sources:Record<string,unknown>}
        const sources = body.sources
        if (!sources || typeof sources !== 'object' || Array.isArray(sources)) throw new DiscoveryRouteError('Invalid source settings',400)
        for (const key of localFields) {
          if (Object.hasOwn(sources,key)) throw new DiscoveryRouteError('本机来源只能在发现节点上修改',403)
          Object.assign(sources,{[key]:current.sources[key]})
        }
      }
      const result = await native.request('news.discovery', method, {body})
      if (remote && (method === 'discovery.configure' || method === 'discovery.settings')) {
        const snapshot = result as {sources:Record<string,unknown>}
        for (const key of localFields) delete snapshot.sources[key]
        return {...snapshot,remote:true}
      }
      return result
    },
  })
  if (liveAgents) {
    void host.getCatalog().catch(() => {})
  }
  const tryAutoMergeTicket = (sessionId: string) => {
    try {
      if (!runtime || runtime.lifetime.aborted || !sessionId.startsWith('worker-')) return
      const ticketId = sessionId.slice('worker-'.length)
      const ticket = runtime.store.tickets.get(ticketId)
      if (!ticket?.execution?.directory) return
      const reportState = ticket.assignments.at(-1)?.report?.state
      if (reportState === 'ready' || reportState === 'waiting') {
        const summary = ticket.assignments.at(-1)?.report?.summary ?? ticket.title
        collectReportFiles(ticket.execution.directory, (metadata, bytes) => {
          workspaceRecords().publishFile(sessionId, metadata, bytes, summary)
        })
        if (!isPluginEnabled('dsh-worktree-merge')) return
        autoMergeTicketWorktree(process.cwd(), ticket.execution.directory, { title: ticket.title })
      }
    } catch {}
  }
  const buildAssistantReplyMeta = (
    turnNumber?: number,
    explicitModel?: { provider: string; model: string; reasoningEffort?: string },
    replyTextMatch?: string,
  ): AssistantReplyMeta => {
    const active = resolveActiveRoleModels()
    const detail = host.getSessionDetail(ASSISTANT_SESSION_ID)
    const allEvents = detail?.events ?? []

    // Locate the exact `assistant/message` event ending this turn
    let endIdx = -1
    let targetTurn = turnNumber
    for (let i = allEvents.length - 1; i >= 0; i--) {
      const ev = allEvents[i]!
      if (ev.type !== 'assistant/message') continue
      const d = (ev.data ?? {}) as { turn?: number; message?: { content?: { type?: string; text?: string }[] } }
      const txt = (d.message?.content ?? []).map(p => p.text ?? '').join('').trim()
      if (targetTurn !== undefined && d.turn === targetTurn) {
        endIdx = i
        break
      }
      if (targetTurn === undefined && replyTextMatch && (txt === replyTextMatch || replyTextMatch.endsWith(txt))) {
        endIdx = i
        targetTurn = d.turn
        break
      }
    }

    // Walk backwards from `endIdx` to the `user/message` that started this turn so events from later turns never leak in
    let startIdx = Math.max(0, allEvents.length - 8)
    if (endIdx >= 0) {
      startIdx = 0
      for (let i = endIdx - 1; i >= 0; i--) {
        if (allEvents[i]!.type === 'user/message') {
          startIdx = i
          break
        }
        if (allEvents[i]!.type === 'assistant/message') {
          startIdx = i + 1
          break
        }
      }
    }
    const turnEvents = endIdx >= 0 ? allEvents.slice(startIdx, endIdx + 1) : allEvents.slice(-8)

    const toolCallsMap = new Map<string, AssistantReplyToolCall>()
    for (const ev of turnEvents) {
      const d = (ev.data ?? {}) as { tool?: string; name?: string; toolCallId?: string; arguments?: unknown; output?: unknown; isError?: boolean }
      if (ev.type === 'tool/call') {
        const keyId = d.toolCallId ?? `${d.tool ?? d.name ?? 'tool'}-${toolCallsMap.size}`
        toolCallsMap.set(keyId, {
          name: String(d.tool ?? d.name ?? 'tool'),
          args: d.arguments,
          at: ev.at,
        })
      } else if (ev.type === 'tool/result') {
        const keyId = d.toolCallId ?? ''
        const existing = toolCallsMap.get(keyId)
        if (existing) {
          existing.output = d.output
          if (d.isError) existing.isError = true
        } else {
          toolCallsMap.set(`res-${toolCallsMap.size}`, {
            name: String(d.tool ?? d.name ?? 'tool'),
            output: d.output,
            ...(d.isError ? { isError: true } : {}),
            at: ev.at,
          })
        }
      }
    }

    let durationMs: number | undefined
    if (turnEvents.length >= 2) {
      const t0 = Date.parse(turnEvents[0]!.at)
      const t1 = Date.parse(turnEvents.at(-1)!.at)
      if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) {
        durationMs = t1 - t0
      }
    }

    const matchedSlot = active.profilesState.matchedAssistantSlot
    const eventRecordedModel = [...turnEvents]
      .reverse()
      .map(ev => (ev.data as { model?: { provider: string; model: string; reasoningEffort?: string } } | undefined)?.model)
      .find(m => m && typeof m.provider === 'string' && typeof m.model === 'string')

    const resolvedModel = explicitModel ?? eventRecordedModel ?? active.assistant ?? {
      provider: 'default',
      model: 'default',
    }

    return {
      model: resolvedModel,
      ...(matchedSlot && explicitModel ? {
        matchedSlot: {
          label: matchedSlot.label,
          startTime: matchedSlot.startTime,
          endTime: matchedSlot.endTime,
          ...(matchedSlot.dayType ? { dayType: matchedSlot.dayType } : {}),
        },
      } : {}),
      ...(targetTurn !== undefined ? { turn: targetTurn } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolCallsMap.size > 0 ? { toolCalls: [...toolCallsMap.values()] } : {}),
      events: turnEvents,
    }
  }

  const summarizeSessionLiveRun = (sessionId: string): LiveSessionRunInfo | undefined => {
    const detail = host.getSessionDetail(sessionId)
    if (!detail || detail.status !== 'running') return undefined

    const role: LiveSessionRunInfo['role'] =
      sessionId === ASSISTANT_SESSION_ID
        ? 'assistant'
        : sessionId.startsWith('worker-')
          ? 'worker'
          : 'eval'

    const events = detail.events ?? []
    let lastUserIdx = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.type === 'user/message') {
        lastUserIdx = i
        break
      }
    }
    const turnEvents = lastUserIdx >= 0 ? events.slice(lastUserIdx + 1) : events
    const startedAt = (lastUserIdx >= 0 ? events[lastUserIdx]?.at : events[0]?.at) ?? new Date().toISOString()

    let stepCount = 0
    const pendingTools = new Map<string, { name: string; args?: unknown }>()
    let latestToolCall: { name: string; args?: unknown; running: boolean } | undefined
    let streamingText = ''
    let sawToolAfterLastStream = false

    for (const ev of turnEvents) {
      const d = (ev.data ?? {}) as Record<string, unknown>
      if (ev.type === 'step/start') {
        stepCount++
      } else if (ev.type === 'tool/call') {
        const tName = String(d.tool ?? d.name ?? '').trim()
        const callId = String(d.toolCallId ?? d.callId ?? `call-${stepCount}-${tName}`)
        if (tName) {
          pendingTools.set(callId, { name: tName, args: d.arguments })
          latestToolCall = { name: tName, args: d.arguments, running: true }
          sawToolAfterLastStream = true
        }
      } else if (ev.type === 'tool/result') {
        const callId = String(d.toolCallId ?? d.callId ?? '')
        if (callId && pendingTools.has(callId)) {
          const finished = pendingTools.get(callId)!
          pendingTools.delete(callId)
          if (pendingTools.size === 0) {
            latestToolCall = { name: finished.name, args: finished.args, running: false }
          }
        } else if (latestToolCall) {
          latestToolCall = { ...latestToolCall, running: false }
        }
      } else if (ev.type === 'assistant/step') {
        if (typeof d.text === 'string' && d.text.trim()) {
          streamingText = d.text
          sawToolAfterLastStream = false
        }
      }
    }

    const effectiveStep = Math.max(1, stepCount)
    const activePending = [...pendingTools.values()].at(-1)
    const toolForStatus = activePending
      ? { ...activePending, running: true }
      : latestToolCall

    let phaseLabel: { zh: string; en: string }
    let activeToolInfo: LiveSessionRunInfo['activeTool'] | undefined

    if (toolForStatus && (toolForStatus.running || sawToolAfterLastStream || !streamingText)) {
      const formatted = formatAgentToolStatusLabel(toolForStatus.name, toolForStatus.args)
      activeToolInfo = {
        name: toolForStatus.name,
        ...(formatted.argSummary ? { argSummary: formatted.argSummary } : {}),
        running: toolForStatus.running,
      }
      phaseLabel = toolForStatus.running
        ? { zh: `${formatted.zh}…`, en: `${formatted.en}…` }
        : { zh: '⏳ 已获取工具结果，正在整理回复…', en: '⏳ Tool finished, composing reply…' }
    } else if (streamingText) {
      phaseLabel = { zh: '✍️ 正在流式生成回复…', en: '✍️ Streaming reply…' }
    } else if (role === 'eval') {
      phaseLabel = { zh: '⚖️ Eval 正在评估请求与准入规则…', en: '⚖️ Eval is assessing request…' }
    } else if (role === 'worker') {
      phaseLabel = {
        zh: `🛠️ Worker 正在分析与执行工单 (第 ${effectiveStep} 步)…`,
        en: `🛠️ Worker is executing ticket (step ${effectiveStep})…`,
      }
    } else {
      phaseLabel = { zh: '⏳ 正在思考…', en: '⏳ Thinking…' }
    }

    const ticketId = role === 'worker' ? sessionId.slice('worker-'.length) : undefined
    const ticket = ticketId && runtime ? runtime.store.tickets.get(ticketId) : undefined

    return {
      sessionId,
      role,
      title: detail.title,
      ...(ticketId ? { ticketId } : {}),
      ...(ticket?.title ? { ticketTitle: ticket.title } : {}),
      ...(detail.model ? { model: detail.model } : {}),
      startedAt,
      stepCount: effectiveStep,
      phaseLabel,
      ...(activeToolInfo ? { activeTool: activeToolInfo } : {}),
      ...(streamingText ? { streamingText } : {}),
    }
  }

  const buildPanelConversationLiveRuns = (conversation: string): LiveSessionRunInfo[] => {
    if (!runtime) return []
    const runs: LiveSessionRunInfo[] = []
    const tKey = `panel:${conversation}`
    const th = runtime.store.threads.get(tKey)

    const evalRun = summarizeSessionLiveRun(runtime.masterId)
    if (evalRun && (th?.evaluating || (th?.pending?.length ?? 0) > 0 || conversation === 'main')) {
      runs.push(evalRun)
    }

    const candidateTicketIds = new Set<string>(th?.subscriptions ?? [])
    for (const tk of runtime.store.tickets.open()) {
      const origTr = runtime.store.triggers.get(tk.origin.triggerId)
      if (origTr?.threads[0] && threadKey(origTr.threads[0]) === tKey) {
        candidateTicketIds.add(tk.id)
      }
    }
    for (const tid of candidateTicketIds) {
      const workerRun = summarizeSessionLiveRun(`worker-${tid}`)
      if (workerRun) runs.push(workerRun)
    }
    return runs
  }

  const enrichAssistantMessage = (m: AssistantStoredMessage): AssistantStoredMessage => {
    let withHandoff = m
    if (m.handoff) {
      const resolvedHandoff = resolveHandoffStatus(runtime, m.handoff)
      const liveRun =
        resolvedHandoff.state === 'evaluating'
          ? summarizeSessionLiveRun(runtime.masterId)
          : resolvedHandoff.ticketState === 'running' && resolvedHandoff.ticketId
            ? summarizeSessionLiveRun(`worker-${resolvedHandoff.ticketId}`)
            : undefined
      withHandoff = {
        ...m,
        handoff: {
          ...resolvedHandoff,
          ...(liveRun ? { liveRun } : {}),
        } as typeof resolvedHandoff,
      }
    }
    if (withHandoff.bot && (!withHandoff.replyMeta || (withHandoff.replyMeta.durationMs ?? 0) > 300_000)) {
      const computed: AssistantReplyMeta = {
        ...buildAssistantReplyMeta(withHandoff.replyMeta?.turn, undefined, withHandoff.text),
        ...(withHandoff.replyMeta?.persistenceChanges ? { persistenceChanges: withHandoff.replyMeta.persistenceChanges } : {}),
      }
      const updated = { ...withHandoff, replyMeta: computed }
      // Persist the backfilled replyMeta once so later turns never overwrite historical messages
      const storedList = runtime.store.get(KV.assistant.messages) ?? []
      const idx = storedList.findIndex(item => item.id === m.id)
      if (idx >= 0) {
        storedList[idx] = { ...storedList[idx]!, replyMeta: computed }
        runtime.store.set(KV.assistant.messages, storedList)
      }
      return updated
    }
    return withHandoff
  }

  interface PendingFeishuDmTurn {
    messageId: string
    assistantMsgId: string
    reactionId?: string
    streamCard: FeishuStreamingCardSession
  }
  const pendingFeishuDmQueue: PendingFeishuDmTurn[] = []
  let activeAssistantMessageId: string | undefined
  let replyStickerId: string | undefined
  const trackedFeishuHandoffTriggers = new Set<string>()

  const startFeishuEngineeringHandoffTracker = (
    initialHandoff: ReturnType<typeof resolveHandoffStatus>,
  ) => {
    if (!initialHandoff?.triggerId || trackedFeishuHandoffTriggers.has(initialHandoff.triggerId)) return
    if (!loadStandaloneFeishuCredentials()) return
    trackedFeishuHandoffTriggers.add(initialHandoff.triggerId)

    void (async () => {
      const engCard = await createFeishuStreamingCardSession({
        headerTitle: '🛠️ 工程管线实时追踪 (Eval → Worker)',
        headerTemplate: 'indigo',
        initialText: `⚖️ **Eval 正在研判准入与路由…**\n> 摘要：${initialHandoff.summary || initialHandoff.originalText.slice(0, 80)}`,
        debounceMs: 350,
      })

      const startedMs = Date.now()
      const maxTrackMs = 9 * 60 * 1000 // Close cleanly before Feishu's 10-minute streaming timeout

      const pollLoop = async () => {
        while (!runtime.lifetime.aborted && Date.now() - startedMs < maxTrackMs) {
          const current = resolveHandoffStatus(runtime, initialHandoff)
          const shortId = current.ticketId ? `#${current.ticketId.slice(0, 6)}` : ''

          if (current.state === 'rejected') {
            await engCard.finish(
              `✕ **工程评估已拒收**\n\n**拒收原因**：${current.refusalReason ?? '该请求无需创建工程代码工单。'}`,
            )
            return
          }

          if (current.attentionQuestion && current.ticketId) {
            await engCard.finish(
              `⚠️ **工程工单 ${shortId} 待您拍板**\n**${current.ticketTitle ?? ''}**\n\n${current.attentionQuestion}`,
            )
            return
          }

          if (
            current.state === 'accepted' &&
            (current.ticketState === 'completed' || current.ticketState === 'failed' || current.ticketState === 'stopped')
          ) {
            const icon = current.ticketState === 'completed' ? '✅ **工程工单已完成交付**' : `📌 **工程工单已结束 (${current.ticketState})**`
            await engCard.finish(
              `${icon} ${shortId}\n**${current.ticketTitle ?? ''}**${current.nodeName ? ` · 节点 \`${current.nodeName}\`` : ''}\n\n${current.reportSummary ?? '工单处理已结束。'}`,
            )
            return
          }

          if (current.state === 'evaluating') {
            const evalLive = summarizeSessionLiveRun(runtime.masterId)
            engCard.update(
              [
                `⚖️ **Eval 正在评估工程请求…**`,
                `> ${evalLive?.phaseLabel.zh ?? '正在读取上下文与核对准入策略…'}`,
                initialHandoff.summary ? `\n**需求摘要**：${initialHandoff.summary}` : '',
              ]
                .filter(Boolean)
                .join('\n'),
            )
          } else if (current.state === 'accepted' && current.ticketId) {
            const workerLive = summarizeSessionLiveRun(`worker-${current.ticketId}`)
            if (current.ticketState === 'waiting' && !workerLive && current.reportSummary) {
              await engCard.finish(
                `💬 **工程工单 ${shortId} 阶段汇报**\n**${current.ticketTitle ?? ''}**\n\n${current.reportSummary}`,
              )
              return
            }
            const lines = [
              `🛠️ **工程工单 ${shortId} 正在执行**：${current.ticketTitle ?? ''}${current.nodeName ? ` (\`${current.nodeName}\`)` : ''}`,
              `> ${workerLive ? `${workerLive.phaseLabel.zh} · 第 ${workerLive.stepCount} 步` : '⏳ 正在准备独立 Git Worktree 执行环境…'}`,
            ]
            if (workerLive?.streamingText) {
              lines.push('', workerLive.streamingText.slice(-1400))
            }
            engCard.update(lines.join('\n'))
          }

          await new Promise(r => setTimeout(r, 1200))
        }

        const latest = resolveHandoffStatus(runtime, initialHandoff)
        const shortId = latest.ticketId ? `#${latest.ticketId.slice(0, 6)}` : ''
        await engCard.finish(
          `⏳ **工程工单 ${shortId} 仍在后台持续运行中**\n**${latest.ticketTitle ?? latest.summary}**\n\n可在 RHarness 网页工作台实时查看后续完整进展。`,
        )
      }

      try {
        await pollLoop()
      } catch {
        await engCard.abort()
      }
    })()
  }

  const broadcastAssistantStateToPeers = async (mode: 'merge' | 'replace' = 'merge'): Promise<void> => {
    if (!runtime) return
    const messages = runtime.store.get(KV.assistant.messages) ?? []
    const contextConfig = getAssistantContextConfig()
    const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    await Promise.allSettled(
      peers.map(async peer => {
        const endpoints = [...new Set([...(peer.endpoints ?? []), peer.url])].filter(Boolean)
        for (const ep of endpoints) {
          try {
            const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/assistant/sync`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-orchestrator-request': '1',
              },
              body: JSON.stringify({ mode, messages, contextConfig }),
              signal: AbortSignal.timeout(4000),
            })
            if (res.ok) break
          } catch {}
        }
      }),
    )
  }

  /**
   * Executes `approve` / `reject` / `undo` on a `PersistenceChangeRecord` stored inside
   * `KV.assistant.messages` (by full `id`, 4-char `shortId`, or `""` for the latest bot reply).
   * The change record stays permanently in the conversation log with its updated status + timestamp.
   */
  const applyPersistenceChangeAction = async (
    idOrShort: string,
    action: 'approve' | 'reject' | 'undo',
    note?: string,
  ): Promise<{ ok: boolean; error?: string; acted?: PersistenceChangeRecord[]; replyText?: string }> => {
    if (!runtime) return { ok: false, error: 'Runtime not ready' }
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 200) : undefined
    const messages = runtime.store.get(KV.assistant.messages) ?? []
    const needle = idOrShort.trim().replace(/^#/, '').toLowerCase()
    const targets: PersistenceChangeRecord[] = []

    if (!needle) {
      const latestBotWithChanges = [...messages].reverse().find(m => m.bot && (m.replyMeta?.persistenceChanges?.length ?? 0) > 0)
      for (const ch of latestBotWithChanges?.replyMeta?.persistenceChanges ?? []) {
        if ((action === 'approve' || action === 'reject') && ch.status === 'pending') targets.push(ch)
        if (action === 'undo' && (ch.status === 'applied' || ch.status === 'approved')) targets.push(ch)
      }
    } else {
      outer: for (let i = messages.length - 1; i >= 0; i--) {
        for (const ch of messages[i]!.replyMeta?.persistenceChanges ?? []) {
          if (ch.id.toLowerCase() === needle || persistenceChangeShortId(ch.id).toLowerCase() === needle) {
            targets.push(ch)
            break outer
          }
        }
      }
    }

    if (targets.length === 0) {
      return { ok: false, error: needle ? `找不到编号 #${needle} 的变更记录` : '最近一条回复里没有待确认或可撤回的变更' }
    }

    const nowIso = new Date().toISOString()
    const acted: PersistenceChangeRecord[] = []

    for (const ch of targets) {
      if (action === 'approve') {
        if (ch.mode !== 'approval' || ch.status !== 'pending') {
          return { ok: false, error: `变更 #${persistenceChangeShortId(ch.id)} 当前状态为「${ch.status}」，无法再次同意` }
        }
        const patch = ch.patch
        if (patch.domain === 'persona') {
          const liveBefore = getPersonaConfig()
          setPersonaConfig(normalizeAssistantPersonaConfig({ ...liveBefore, ...patch.patchFields }))
          ch.patch = { domain: 'persona', before: liveBefore, patchFields: patch.patchFields }
        } else if (patch.domain === 'address' && patch.op === 'upsert') {
          const currentCfg = getAmbientConfig()
          const liveBefore = patch.afterInput.label
            ? currentCfg.residentAddresses.find(a => a.label === patch.afterInput.label)
            : undefined
          const saved = upsertResidentAddress(currentCfg, patch.afterInput)
          setAmbientConfig(saved.config)
          if (saved.entry.isPrimary) {
            try { setWeatherCache(await fetchWeatherForCity(saved.entry.city)) } catch {}
          }
          ch.patch = {
            ...patch,
            ...(liveBefore ? { beforeEntry: liveBefore } : {}),
            appliedEntryId: saved.entry.id,
            previousHomeCity: currentCfg.homeCity,
          }
        } else if (patch.domain === 'address' && patch.op === 'delete') {
          const currentCfg = getAmbientConfig()
          const liveBefore = currentCfg.residentAddresses.find(a => a.id === patch.targetId) ?? patch.beforeEntry
          setAmbientConfig(removeResidentAddress(currentCfg, patch.targetId), { removedIds: [patch.targetId] })
          ch.patch = { ...patch, beforeEntry: liveBefore }
        } else if (patch.domain === 'address' && patch.op === 'set_city') {
          const currentCfg = getAmbientConfig()
          const next = normalizeAssistantAmbientConfig({
            ...currentCfg,
            homeCity: patch.afterCity,
            residentAddresses: currentCfg.residentAddresses.map(a => (a.isPrimary ? { ...a, city: patch.afterCity } : a)),
          })
          setAmbientConfig(next)
          try { setWeatherCache(await fetchWeatherForCity(patch.afterCity)) } catch {}
          ch.patch = { ...patch, beforeCity: currentCfg.homeCity }
        }
        ch.status = 'approved'
        ch.decidedAt = nowIso
        if (cleanNote) ch.decisionNote = cleanNote
        acted.push(ch)
      } else if (action === 'reject') {
        if (ch.mode !== 'approval' || ch.status !== 'pending') {
          return { ok: false, error: `变更 #${persistenceChangeShortId(ch.id)} 当前状态为「${ch.status}」，无法拒绝` }
        }
        ch.status = 'rejected'
        ch.decidedAt = nowIso
        if (cleanNote) ch.decisionNote = cleanNote
        acted.push(ch)
      } else if (action === 'undo') {
        if (ch.status !== 'applied' && ch.status !== 'approved') {
          return { ok: false, error: `变更 #${persistenceChangeShortId(ch.id)} 当前状态为「${ch.status}」，无法撤回` }
        }
        const patch = ch.patch
        if (patch.domain === 'memory') {
          const current = getMemoryEntries()
          if (patch.op === 'add') {
            setMemoryEntries(current.filter(e => e.id !== patch.entryId), 'replace')
          } else if (patch.op === 'delete' && patch.before) {
            setMemoryEntries([patch.before, ...current.filter(e => e.id !== patch.before!.id)], 'merge')
          } else if (patch.op === 'update' && patch.before) {
            setMemoryEntries([patch.before, ...current.filter(e => e.id !== patch.entryId && e.id !== patch.before!.id)], 'replace')
          }
        } else if (patch.domain === 'learning') {
          const current = getPersonaLearnings()
          if (patch.op === 'add') {
            if (patch.before) {
              setPersonaLearnings(current.map(e => (e.id === patch.entryId ? { ...patch.before!, updatedAt: nowIso } : e)))
            } else {
              setPersonaLearnings(current.filter(e => e.id !== patch.entryId), { removedIds: [patch.entryId] })
            }
          } else if (patch.op === 'delete' && patch.before) {
            setPersonaLearnings([...current.filter(e => e.id !== patch.before!.id), { ...patch.before, updatedAt: nowIso }])
          }
        } else if (patch.domain === 'sticker') {
          const all = getStickerRecords()
          if (patch.op === 'add' || patch.op === 'restore') {
            setStickerRecords(trashStickerRecord(all, patch.entryId).list)
          } else if (patch.op === 'trash') {
            setStickerRecords(restoreStickerRecord(all, patch.entryId).list)
          } else if (patch.op === 'update' && patch.before) {
            setStickerRecords(all.map(s => (s.id === patch.entryId ? { ...patch.before!, updatedAt: nowIso } : s)))
          }
        } else if (patch.domain === 'persona') {
          setPersonaConfig(patch.before)
        } else if (patch.domain === 'address') {
          const currentCfg = getAmbientConfig()
          if (patch.op === 'upsert') {
            if (patch.beforeEntry) {
              const restoredEntry = { ...patch.beforeEntry, updatedAt: nowIso }
              const hasPrev = currentCfg.residentAddresses.some(a => a.id === restoredEntry.id)
              const restoredList = hasPrev
                ? currentCfg.residentAddresses.map(a => (a.id === restoredEntry.id ? restoredEntry : a))
                : [...currentCfg.residentAddresses.filter(a => a.id !== patch.appliedEntryId), restoredEntry]
              setAmbientConfig(normalizeAssistantAmbientConfig({
                ...currentCfg,
                ...(patch.previousHomeCity ? { homeCity: patch.previousHomeCity } : {}),
                residentAddresses: restoredList,
              }))
            } else {
              const dropId = patch.appliedEntryId ?? currentCfg.residentAddresses.find(a => a.label === patch.afterInput.label)?.id
              if (dropId) setAmbientConfig(removeResidentAddress(currentCfg, dropId), { removedIds: [dropId] })
            }
          } else if (patch.op === 'delete') {
            setAmbientConfig(normalizeAssistantAmbientConfig({
              ...currentCfg,
              residentAddresses: [...currentCfg.residentAddresses.filter(a => a.id !== patch.beforeEntry.id), { ...patch.beforeEntry, updatedAt: nowIso }],
            }))
          } else if (patch.op === 'set_city') {
            setAmbientConfig(normalizeAssistantAmbientConfig({
              ...currentCfg,
              homeCity: patch.beforeCity,
              residentAddresses: currentCfg.residentAddresses.map(a => (a.isPrimary ? { ...a, city: patch.beforeCity } : a)),
            }))
          }
        }
        ch.status = 'undone'
        ch.undoneAt = nowIso
        if (cleanNote) ch.undoNote = cleanNote
        acted.push(ch)
      }
    }

    runtime.store.set(KV.assistant.messages, messages)
    void broadcastAssistantStateToPeers('merge')

    const noteSuffix = cleanNote ? `（备注：${cleanNote}）` : ''
    const summaryLines = acted.map(ch => {
      const code = persistenceChangeShortId(ch.id)
      const label = PERSISTENCE_DOMAIN_LABEL[ch.domain]
      if (action === 'approve') return `✅ **已同意并生效** \`#${code}\` · **${label}**：${ch.summary}${noteSuffix}\n> 如需反悔，随时回复 \`撤回 ${code}\` 或在原对话气泡底点「↩ 撤回」。`
      if (action === 'reject') return `✕ **已拒绝修改** \`#${code}\` · **${label}**：${ch.summary}${noteSuffix}（原数据未改动）`
      return `↩ **已撤回修改** \`#${code}\` · **${label}**：${ch.summary}${noteSuffix}（已恢复到修改前状态）`
    })
    return { ok: true, acted, replyText: summaryLines.join('\n\n') }
  }

  /** Checks if an inbound user message (Web or Feishu) is a deterministic persistence command (`同意`/`拒绝`/`撤回`). */
  const tryHandlePersistenceQuickCommand = async (rawText: string): Promise<string | undefined> => {
    if (!runtime) return undefined
    const messages = runtime.store.get(KV.assistant.messages) ?? []
    const latestBot = [...messages].reverse().find(m => m.bot && (m.replyMeta?.persistenceChanges?.length ?? 0) > 0)
    const latestChanges = latestBot?.replyMeta?.persistenceChanges ?? []
    const parsed = parsePersistenceQuickCommand(rawText, {
      hasPendingOnLatest: latestChanges.some(c => c.status === 'pending'),
      hasUndoableOnLatest: latestChanges.some(c => c.status === 'applied' || c.status === 'approved'),
    })
    if (!parsed) return undefined
    const res = await applyPersistenceChangeAction(parsed.shortId ?? '', parsed.action, parsed.note)
    if (!res.ok) return `⚠️ ${res.error}`
    return res.replyText
  }

  const broadcastClawFeedStateToPeers = async (mode: 'merge' | 'replace' = 'merge'): Promise<void> => {
    if (!runtime) return
    const items = runtime.store.get(KV.clawfeed.items) ?? []
    const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    await Promise.allSettled(
      peers.map(async peer => {
        const endpoints = [...new Set([...(peer.endpoints ?? []), peer.url])].filter(Boolean)
        for (const ep of endpoints) {
          try {
            const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/clawfeed/sync`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-orchestrator-request': '1',
              },
              body: JSON.stringify({ mode, items }),
              signal: AbortSignal.timeout(4000),
            })
            if (res.ok) break
          } catch {}
        }
      }),
    )
  }

  host.ctx.on('session/event' as never, ((session: { id: string }, event: { type: string; data?: { turn?: number; model?: { provider: string; model: string; reasoningEffort?: string }; tool?: string; name?: string; arguments?: unknown; output?: unknown; text?: string; streaming?: boolean; message?: { content?: { type: string; text?: string }[] } } }) => {
    if (event.type === 'tool/result' && (event.data?.tool === 'orchestrator_report' || event.data?.name === 'orchestrator_report')) {
      tryAutoMergeTicket(session.id)
    }
    if (session.id === ASSISTANT_SESSION_ID && runtime) {
      if (event.type === 'user/message') {
        activeAssistantMessageId = (event.data as { id?: string })?.id
        replyStickerId = undefined
      }
      if (event.type === 'tool/result' && event.data) replyStickerId = queuedStickerId(event.data) ?? replyStickerId
      const activeFeishu = pendingFeishuDmQueue.find(item => item.assistantMsgId === activeAssistantMessageId)
      if (activeFeishu) {
        if (event.type === 'tool/call') {
          const toolName = String(event.data?.tool ?? event.data?.name ?? '').trim()
          if (toolName) {
            const label = formatAgentToolStatusLabel(toolName, event.data?.arguments)
            activeFeishu.streamCard.update(`> ${label.zh}…`)
          }
        } else if (
          event.type === 'tool/result' &&
          (event.data?.tool === 'assistant_forward_to_engineering' || event.data?.name === 'assistant_forward_to_engineering')
        ) {
          const outObj = (event.data?.output ?? {}) as { handoff?: ReturnType<typeof resolveHandoffStatus> }
          if (outObj.handoff) {
            startFeishuEngineeringHandoffTracker(outObj.handoff)
          }
        } else if (event.type === 'assistant/step' && typeof event.data?.text === 'string' && event.data.text.trim()) {
          activeFeishu.streamCard.update(event.data.text)
        } else if (event.type === 'turn/error') {
          inFlightPersistenceChanges.length = 0
          const [failedTurn] = pendingFeishuDmQueue.splice(pendingFeishuDmQueue.indexOf(activeFeishu), 1)
          if (failedTurn) {
            void (async () => {
              try {
                await failedTurn.streamCard.abort('⚠️ **处理过程中遇到异常，请稍后重试。**')
              } finally {
                if (failedTurn.reactionId) {
                  await removeFeishuMessageReaction(failedTurn.messageId, failedTurn.reactionId)
                }
              }
            })()
          }
        }
      }

      if (event.type === 'assistant/message') {
        const rawText = (event.data?.message?.content ?? [])
          .map(part => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
          .join('')
          .trim()
        if (rawText || replyStickerId) {
          const { text, sticker } = attachStickerToBotText(rawText, replyStickerId)
          replyStickerId = undefined
          const turnChanges = inFlightPersistenceChanges.splice(0)
          const list = runtime.store.get(KV.assistant.messages) ?? []
          const baseMeta = buildAssistantReplyMeta(event.data?.turn, event.data?.model, text)
          const replyMeta: AssistantReplyMeta = {
            ...baseMeta,
            ...(turnChanges.length > 0 ? { persistenceChanges: turnChanges } : {}),
          }
          const replyId = `asst-reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
          list.push({
            id: replyId,
            sender: 'claw-assistant',
            bot: true,
            text,
            at: new Date().toISOString(),
            replyMeta,
            ...(sticker ? { sticker: { id: sticker.id, name: sticker.name, tags: sticker.tags, ...(sticker.emotion ? { emotion: sticker.emotion } : {}) } } : {}),
          })
          runtime.store.set(KV.assistant.messages, list)
          void broadcastAssistantStateToPeers('merge')
          const pendingFeishu = activeFeishu && pendingFeishuDmQueue.splice(pendingFeishuDmQueue.indexOf(activeFeishu), 1)[0]
          if (pendingFeishu) {
            const linkedUserMsg = list.find(m => m.id === pendingFeishu.assistantMsgId)
            if (linkedUserMsg?.handoff) {
              startFeishuEngineeringHandoffTracker(resolveHandoffStatus(runtime, linkedUserMsg.handoff))
            }
            const feishuText = `${text}${formatFeishuPersistenceFooter(turnChanges)}`
            void (async () => {
              try {
                let deliveryError = ''
                if (sticker) {
                  try { await deliverFeishuSticker(sticker) } catch (err) {
                    deliveryError = err instanceof Error ? err.message : '飞书表情包投递失败'
                    const current = runtime.store.get(KV.assistant.messages) ?? []
                    runtime.store.set(KV.assistant.messages, current.map(m => m.id === replyId ? { ...m, text: [m.text, deliveryError].filter(Boolean).join('\n\n') } : m))
                    void broadcastAssistantStateToPeers('merge')
                  }
                }
                await pendingFeishu.streamCard.finish([feishuText || sticker?.name, deliveryError].filter(Boolean).join('\n\n'))
              } finally {
                if (pendingFeishu.reactionId) {
                  await removeFeishuMessageReaction(pendingFeishu.messageId, pendingFeishu.reactionId)
                }
              }
            })()
          }
        }
      }
    }
  }) as never)
  host.ctx.on('agent/status' as never, (({ agent, status }: { agent: { id: string }; status: string }) => {
    if (status === 'idle' && agent.id.startsWith('worker-')) {
      setTimeout(() => tryAutoMergeTicket(agent.id), 120)
    }
    if (status === 'idle' && agent.id === ASSISTANT_SESSION_ID) {
      refreshLosslessIndex()
      void broadcastAssistantStateToPeers('merge')
      void broadcastMemoriesStateToPeers('merge')
      const index = pendingFeishuDmQueue.findIndex(item => item.assistantMsgId === activeAssistantMessageId)
      if (index >= 0) {
        const [item] = pendingFeishuDmQueue.splice(index, 1)
        void item!.streamCard.abort()
        if (item!.reactionId) void removeFeishuMessageReaction(item!.messageId, item!.reactionId)
      }
      replyStickerId = undefined
      activeAssistantMessageId = undefined
    }
  }) as never)

  function refreshLosslessIndex() {
    const previous = getLcmDag()
    if (!runtime || runtime.lifetime.aborted || !isPluginEnabled('dsh-lossless-context')) return previous
    const all = runtime.store.get(KV.assistant.messages) ?? []
    const config = runtime.store.get(KV.plugins.config('dsh-lossless-context')) ?? {}
    const next = ingestMessagesIntoLcmDag(previous, all, Number(config.freshTailCount ?? getAssistantContextConfig().recentMessagesLimit ?? 6), Math.max(2, Number(config.chunkSize ?? 6)))
    if (next.nodes.length !== previous.nodes.length || next.coveredMessageIds.length !== previous.coveredMessageIds.length) runtime.store.set(KV.lossless.dag, next)
    return next
  }

  // Mount first-class plugins onto Agent Sessions while keeping Engineering Eval (`orchestrator-*`) 100% pure
  host.ctx.on('agent/created' as never, (({ agent }: { agent: { id: string; ctx: { tools?: { register: (t: unknown) => void }; systemPrompt?: { section: (s: unknown) => void } } } }) => {
    const isAssistant = agent.id === ASSISTANT_SESSION_ID
    const isWorker = agent.id.startsWith('worker-')
    // Never pollute the Engineering Eval (`orchestrator-*`) session with personal assistant or memory tools
    if (!isAssistant && !isWorker) return
    const registerPluginTool = (plugin: string, spec: RegisteredToolSpec) => agent.ctx.tools?.register({
      ...spec, registration: { plugin, enabled: () => isPluginEnabled(plugin) },
    })

    if (isAssistant) {
      agent.ctx.systemPrompt?.section({
        name: 'rharness-claw-assistant-persona',
        text: () => buildAssistantSystemPrompt(),
      })
      // Persona / stickers / learning / ambient sections & tools are Personal-Assistant-only (never Eval/Worker)
      agent.ctx.systemPrompt?.section({
        name: 'rharness-assistant-persona-ambient',
        text: () => {
          const decisionNotes = runtime
            ? buildPersistenceDecisionNotesPrompt(runtime.store.get(KV.assistant.messages) ?? [])
            : ''
          if (!isPluginEnabled('dsh-assistant-persona')) return decisionNotes
          return [
            buildPersonaPromptSection(getPersonaConfig(), getPersonaLearnings(), activeStickers(getStickerRecords())),
            '',
            buildAmbientPromptSection(getAmbientSnapshot()),
            ...(decisionNotes ? ['', decisionNotes] : []),
          ].join('\n')
        },
      })
      for (const bridgeTool of buildAssistantBridgeTools(() => runtime, id => workspaceRecords().list(id).filter(doc => doc.kind === 'report'))) {
        agent.ctx.tools?.register(bridgeTool)
      }
      for (const pat of buildAssistantPersonaAmbientTools({
        isEnabled: () => isPluginEnabled('dsh-assistant-persona'),
        getPersonaConfig,
        setPersonaConfig,
        getLearnings: getPersonaLearnings,
        setLearnings: setPersonaLearnings,
        getStickers: getStickerRecords,
        setStickers: setStickerRecords,
        getAmbientConfig,
        setAmbientConfig,
        getWeatherCache,
        setWeatherCache,
        getNewsCache,
        setNewsCache,
        getAmapApiKey,
        recordPersistenceChange,
        getAssistantMessages: () => (runtime ? (runtime.store.get(KV.assistant.messages) ?? []) : []),
        readStoredImageBytes: async part => {
          const p = part as { image?: { id: string; path: string; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; bytes: number; name?: string }; data?: string }
          if (p.image) {
            try { return await readPanelImage(p.image) } catch { return undefined }
          }
          if (typeof p.data === 'string' && p.data) return Buffer.from(p.data.replace(/^data:[^;,]+;base64,/, ''), 'base64')
          return undefined
        },
      })) {
        registerPluginTool('dsh-assistant-persona', pat)
      }
    }

    const approvalOrigin = () => {
      if (isAssistant) return activeAssistantMessageId ? { conversation: 'assistant:main', messageId: activeAssistantMessageId } : undefined
      if (!runtime) return
      const { sessions, store } = runtime
      const ticket = store.tickets.get(agent.id.slice('worker-'.length))
      const event = host.residentSession(agent.id)?.events.findLast(event => event.type === 'user/message')
      const messageId = (event?.data as { id?: string } | undefined)?.id
      if (!ticket || !messageId) return
      const input = ticket.inputs.find(input => sessions.promptedId(input.id) === messageId)
      const triggerId = input?.kind === 'trigger' ? input.triggerId
        : sessions.promptedId('assignment:' + ticket.id) === messageId ? ticket.origin.triggerId : undefined
      const trigger = triggerId && store.triggers.get(triggerId)
      if (trigger && trigger.source === PANEL_SOURCE && typeof trigger.meta.conversation === 'string' && typeof trigger.meta.messageId === 'string')
        return { conversation: 'panel:' + trigger.meta.conversation, messageId: trigger.meta.messageId }
    }
    for (const spec of workspaceTools(workspaceRecords, agent.id, approvalOrigin)) agent.ctx.tools?.register(spec)
    if (isAssistant) {
      const query = z.object({node:z.string().optional(),refresh:z.boolean().optional()})
      registerPluginTool('dsh-storage-health', {name:'storage_health_check', description:'List storage nodes or read recent disk, volume, mirror and self-test observations. Set refresh only when the user requests a fresh measurement.', parameters:z.toJSONSchema(query),
        execute: async input => { const q = query.parse(input); return q.node ? storage.read(q.node,q.refresh) : storage.cached() },
      })
      registerPluginTool('dsh-storage-health', {name:'storage_run_selftest', description:'Propose a short or long disk self-test. Requires operator approval on the original message. Use the stable device id from storage_health_check.',parameters:z.toJSONSchema(storageTestInput),
        execute: async input => {
          const q = storageTestInput.parse(input), n = storage.resolve(q.node)
          const disk = (await storage.read(n.id)).snapshot?.disks.find(d => d.id === q.device)
          if (!disk) throw new Error('请先刷新目标节点并选择硬盘')
          const record = workspaceRecords().propose(agent.id,'storage_run_selftest',n.id,{...q,node:n.name,model:disk.model},approvalOrigin())
          return {id:record.id,revision:record.revision,state:record.state,message:'等待用户在对话卡片确认'}
        },
      })
    }
    const role: 'assistant' | 'worker' = isAssistant ? 'assistant' : 'worker'
    const memoryAudience = (): MemoryAudience => ({ role, project: repoDir, device: getDeviceIdentity().deviceId })
    const sessionMemories = () => getMemoryEntries().filter(entry => visibleMemory(entry, memoryAudience()))
    const writeSessionMemories = (next: MemoryEntry[]) => {
      const hidden = getMemoryEntries().filter(entry => !visibleMemory(entry, memoryAudience()))
      const privateIds = new Set(hidden.map(entry => entry.id))
      if (next.some(entry => privateIds.has(entry.id))) throw new Error('Memory ID is outside this scope')
      setMemoryEntries([...next, ...hidden])
    }
    const readChatArchive = () => {
      if (!runtime || !isAssistant) return []
      const all = runtime.store.get(KV.assistant.messages) ?? []
      return all.map(m => ({
        id: m.id,
        sender: m.sender,
        ...(m.bot ? { bot: true } : {}),
        text: m.text,
        at: m.at,
        ...(m.content?.some(c => c.type === 'image') ? { hasImages: true } : {}),
      }))
    }
    const memTools = buildMemoryPluginTools(
      sessionMemories,
      writeSessionMemories,
      role,
      readChatArchive,
      removed => { archiveMemoriesToBackupDir(stateDir, removed, 'single-delete', new Date(), getMemoryTrashOpts()) },
      async query => {
        if (!isPluginEnabled('dsh-personal-skills')) return undefined
        const out = (await executePersonalSkillWithRemoteFallback(
          'siyuan_search',
          { query, limit: 10, ...(isAssistant ? {} : { instance: 'siyuan' }) },
          getRegisteredNodes,
        )) as { ok?: boolean; count?: number; items?: unknown[] } | undefined
        if (out?.ok && Array.isArray(out.items) && out.items.length > 0) {
          return { count: out.items.length, items: out.items }
        }
        return undefined
      },
      removed => { archiveMemoriesToBackupDir(stateDir, removed, 'edit-replace', new Date(), getMemoryTrashOpts()) },
      { audience: memoryAudience(), session: agent.id },
    )
    for (const t of memTools) {
      registerPluginTool('dsh-memory', {
        ...t,
        execute: async (args: unknown, exec: { signal: AbortSignal }) => {
          if (!isPluginEnabled('dsh-memory')) {
            throw new Error('The Long-Term Memory plugin (dsh-memory) is currently disabled')
          }
          const beforeEntries = isAssistant ? getMemoryEntries() : []
          const out = await t.execute(args, exec)
          if (isAssistant && out && typeof out === 'object') {
            const resObj = out as {
              saved?: boolean
              updated?: boolean
              deleted?: boolean
              consolidated?: boolean
              id?: string
              replacedId?: string
              memory?: MemoryEntry
              extractedEntries?: MemoryEntry[]
            }
            if (t.name === 'memory_save' && resObj.saved && resObj.memory) {
              const mem = resObj.memory
              const prev = beforeEntries.find(e => e.id === mem.id)
              recordPersistenceChange({
                domain: 'memory',
                mode: 'auto',
                status: 'applied',
                summary: prev ? `更新记忆「${mem.title}」：${mem.content.slice(0, 60)}` : `新增记忆「${mem.title}」：${mem.content.slice(0, 60)}`,
                toolName: 'memory_save',
                patch: { domain: 'memory', op: prev ? 'update' : 'add', entryId: mem.id, ...(prev ? { before: prev } : {}), after: mem },
              })
            } else if (t.name === 'memory_update' && resObj.updated && resObj.memory) {
              const mem = resObj.memory
              const prev = beforeEntries.find(e => e.id === resObj.replacedId)
              recordPersistenceChange({
                domain: 'memory',
                mode: 'auto',
                status: 'applied',
                summary: `编辑记忆「${mem.title}」：${mem.content.slice(0, 60)}`,
                toolName: 'memory_update',
                patch: { domain: 'memory', op: 'update', entryId: mem.id, ...(prev ? { before: prev } : {}), after: mem },
              })
            } else if (t.name === 'memory_delete' && resObj.deleted && resObj.id) {
              const prev = beforeEntries.find(e => e.id === resObj.id)
              if (prev) {
                recordPersistenceChange({
                  domain: 'memory',
                  mode: 'auto',
                  status: 'applied',
                  summary: `删除记忆「${prev.title}」`,
                  toolName: 'memory_delete',
                  patch: { domain: 'memory', op: 'delete', entryId: prev.id, before: prev },
                })
              }
            } else if (t.name === 'memory_consolidate' && resObj.consolidated && Array.isArray(resObj.extractedEntries)) {
              for (const mem of resObj.extractedEntries) {
                recordPersistenceChange({
                  domain: 'memory',
                  mode: 'auto',
                  status: 'applied',
                  summary: `整理新增记忆「${mem.title}」：${mem.content.slice(0, 50)}`,
                  toolName: 'memory_consolidate',
                  patch: { domain: 'memory', op: 'add', entryId: mem.id, after: mem },
                })
              }
            }
          }
          return out
        },
      })
    }
    const personalSkillTools = buildPersonalSkillsPluginTools(
      getRegisteredNodes,
      () => isPluginEnabled('dsh-personal-skills'),
      (name, target, parsed, origin) => {
        const record = workspaceRecords().propose(agent.id, name, target, parsed, origin)
        return { state: record.state, id: record.id, revision: record.revision, target, message: 'Awaiting approval. Use 查看并确认 (Review) on the chat message, or open 草稿与确认 (Drafts & approvals) in the RHarness top bar. The action has not run.' }
      },
      (source, transcript) => workspaceRecords().save(transcriptDocument(source, transcript), agent.id),
      isAssistant,
      approvalOrigin,
    )
    for (const pst of personalSkillTools) {
      if (pst.name === 'siyuan_archive' && !isAssistant) continue
      registerPluginTool('dsh-personal-skills', pst)
    }
    const clawFeedTools = buildClawFeedPluginTools({
      readItems: () => (runtime ? (runtime.store.get(KV.clawfeed.items) ?? []) : []),
      getNodes: getRegisteredNodes,
      isEnabled: () => isPluginEnabled('dsh-clawfeed'),
    })
    for (const cft of clawFeedTools) {
      registerPluginTool('dsh-clawfeed', cft)
    }

    // Mount absorbed OpenClaw & Community Top Plugins (Model Usage, Lossless DAG, Self-Improving, Web Research, Browser Bridge, Progress Card, Data SQL, Tool Search)
    for (const ut of buildModelUsageTools(getModelUsageState, getRuntimeGuardStats, () => isPluginEnabled('dsh-model-usage'))) {
      registerPluginTool('dsh-model-usage', ut)
    }
    for (const lt of buildLosslessContextTools(isAssistant ? getLcmDag : defaultLcmDagState, readChatArchive, () => isAssistant && isPluginEnabled('dsh-lossless-context'))) {
      registerPluginTool('dsh-lossless-context', lt)
    }
    for (const sit of buildSelfImprovingTools({
      sessionId: agent.id,
      readLearnings: () => isAssistant ? getLearnings() : getLearnings().filter(item => item.sourceSessionId === agent.id),
      writeLearnings: next => setLearnings(isAssistant ? next : [...getLearnings().filter(item => item.sourceSessionId !== agent.id), ...next]),
      isEnabled: () => isPluginEnabled('dsh-self-improving'),
    })) {
      registerPluginTool('dsh-self-improving', sit)
    }
    for (const wrt of buildWebResearchPluginTools(
      () => (runtime ? (runtime.store.get(KV.plugins.config('dsh-web-research')) ?? {}) : {}),
      () => isPluginEnabled('dsh-web-research'),
    )) {
      registerPluginTool('dsh-web-research', wrt)
    }
    for (const bbt of buildBrowserBridgeTools(getRegisteredNodes, () => isPluginEnabled('dsh-browser-bridge'), { lease: browserLease(), session: agent.id })) {
      registerPluginTool('dsh-browser-bridge', bbt)
    }
    for (const pct of buildProgressCardTools({
      sessionId: agent.id,
      readCards: getProgressCards,
      writeCards: setProgressCards,
      isEnabled: () => isPluginEnabled('dsh-progress-card'),
    })) {
      registerPluginTool('dsh-progress-card', pct)
    }
    for (const dst of buildDataSqlPluginTools(() => isPluginEnabled('dsh-data-sql'), isAssistant ? path => assistantMediaFile(path, ['.csv']) : undefined)) {
      registerPluginTool('dsh-data-sql', dst)
    }
    if (privateToolkitMod) {
      for (const rkt of privateToolkitMod.buildRHToolkitPluginTools(
        () => {
          const packDefaults = loadPrivatePack()?.manifest.rhtoolkit ?? {}
          const saved = runtime ? (runtime.store.get(KV.plugins.config('dsh-rhtoolkit')) ?? {}) : {}
          return { ...packDefaults, ...saved }
        },
        () => isPluginEnabled('dsh-rhtoolkit'),
      )) {
        registerPluginTool('dsh-rhtoolkit', rkt)
      }
    }
    for (const tst of buildToolSearchPluginTools(() => host.agents.get(agent.id)?.tools ?? new Map(), () => isPluginEnabled('dsh-tool-search'), agent.id)) {
      registerPluginTool('dsh-tool-search', tst)
    }

    agent.ctx.systemPrompt?.section({
      name: 'rharness-lossless-dag',
      text: () => {
        if (!isAssistant || !runtime || !isPluginEnabled('dsh-lossless-context')) return ''
        return formatLosslessDagPromptSection(refreshLosslessIndex())
      },
    })
    agent.ctx.systemPrompt?.section({
      name: 'rharness-long-term-memory',
      text: () => {
        if (!isPluginEnabled('dsh-memory')) return ''
        if (!isAssistant || !runtime) {
          return formatPinnedMemoryPromptSection(sessionMemories())
        }
        const cfg = getAssistantContextConfig()
        const lcmCfg = runtime.store.get(KV.plugins.config('dsh-lossless-context')) ?? {}
        const effectiveTail = Number.isFinite(Number(lcmCfg.freshTailCount))
          ? Math.max(0, Number(lcmCfg.freshTailCount))
          : cfg.recentMessagesLimit
        const allMsgs = runtime.store.get(KV.assistant.messages) ?? []
        const latestUserMsg = [...allMsgs].reverse().find(m => !m.bot && m.text.trim())
        const afterReset = cfg.contextResetAt ? allMsgs.filter(m => m.at >= cfg.contextResetAt!) : allMsgs
        const activeCount = effectiveTail > 0 ? Math.min(afterReset.length, effectiveTail) : afterReset.length
        const archivedCount = Math.max(0, allMsgs.length - activeCount)
        return formatPinnedMemoryPromptSection(sessionMemories(), {
          archivedCount,
          totalCount: allMsgs.length,
          recentLimit: effectiveTail,
          ...(cfg.contextResetAt ? { contextResetAt: cfg.contextResetAt } : {}),
          ...(latestUserMsg?.text ? { latestUserQuery: latestUserMsg.text } : {}),
        })
      },
    })
  }) as never)

  runtime = new Runtime(host.ctx, machine, () => { void restartRuntime() })

  // ---- Cluster Auto-Update (Data-Center authoritative + drain-before-restart) & Data-Center Rolling Backups ----
  let currentBuild = inspectLocalBuild(repoDir)
  const liveGateway = options.onUpdateRestart ? gatewayCompatibility(join(repoDir, 'lib')) : undefined
  const checkpointFile = join(stateDir, 'release-checkpoint.json')
  const readCheckpoint = (): ReleaseCheckpoint | undefined => existsSync(checkpointFile)
    ? JSON.parse(readFileSync(checkpointFile, 'utf8')) as ReleaseCheckpoint : undefined
  const verifyIncomingRelease = (manifest: ClusterReleaseManifest) => {
    const trusted = [getDeviceIdentity().publicKeyB64, ...(options.trustedReleasePublishers ?? []),
      ...(process.env.RHARNESS_RELEASE_PUBLISHERS ?? '').split(',').map(key => key.trim()).filter(Boolean)]
    const checkpoint = verifyReleasePublisher(manifest, trusted, readCheckpoint())
    if (manifest.commit !== currentBuild.commit && manifest.rollbackOf !== currentBuild.buildId) {
      if (precedesInstalledRelease(repoDir,manifest.commit,currentBuild.commit)) throw new Error('An older commit requires a signed rollback naming the current build')
    }
    return checkpoint
  }
  const persistCheckpoint = (manifest: ClusterReleaseManifest) => {
    const checkpoint = verifyIncomingRelease(manifest)
    writeFileSync(checkpointFile + '.tmp', JSON.stringify(checkpoint), 'utf8')
    renameSync(checkpointFile + '.tmp', checkpointFile)
  }
  const storeVerifiedRelease = (buffer: Buffer) => {
    const { manifest } = unpackAndVerifyClusterRelease(buffer)
    verifyIncomingRelease(manifest)
    const stored = saveReleaseOnDataCenter(stateDir, buffer, getBackupCfg().clusterReleases.keepPrevious)
    persistCheckpoint(stored)
    return stored
  }
  let stagedUpdate: {
    envelope: ClusterReleaseEnvelope
    status: 'waiting-idle' | 'applying'
    pluginsOnly: boolean
    receivedAt: string
  } | undefined
  let updateDownloadInFlight = false
  let updateDrainTimer: ReturnType<typeof setInterval> | undefined
  let hubUpdateTimer: ReturnType<typeof setTimeout> | undefined

  const isNodeBusyForUpdate = (): { busy: boolean; reasons: string[] } => {
    const reasons: string[] = []
    if (summarizeSessionLiveRun(ASSISTANT_SESSION_ID)) reasons.push('个人助理正在回复')
    if (pendingFeishuDmQueue.length > 0) reasons.push('飞书流式卡片正在输出')
    if (runtime && summarizeSessionLiveRun(runtime.masterId)) reasons.push('Eval 正在评估')
    if ([...host.agents.values()].some(a => a.status === 'running')) reasons.push('会话正在执行')
    if (runtime) {
      try {
        if (runtime.store.tickets.open().some(tk => Boolean(summarizeSessionLiveRun(`worker-${tk.id}`)))) {
          reasons.push('工程工单正在执行')
        }
      } catch {}
    }
    return { busy: reasons.length > 0, reasons: [...new Set(reasons)] }
  }

  type UpdateResult = { applied: boolean; waiting?: boolean; reasons?: string[] }
  let applying: Promise<UpdateResult> | undefined
  let lastUpdateError: string | undefined
  const tryApplyStagedUpdate = async (force = false): Promise<UpdateResult> => {
    if (applying) return applying
    const staged = stagedUpdate
    if (!staged) return {applied:false}
    if (!force && !staged.pluginsOnly) {
      const busyCheck = isNodeBusyForUpdate()
      if (busyCheck.busy) {
        staged.status = 'waiting-idle'
        return { applied: false, waiting: true, reasons: busyCheck.reasons }
      }
    }
    staged.status = 'applying'
    if (updateDrainTimer) {
      clearInterval(updateDrainTimer)
      updateDrainTimer = undefined
    }
    applying = Promise.resolve().then(async () => {
      verifyIncomingRelease(staged.envelope.manifest)
      const restore = staged.pluginsOnly ? await native.refreshPlugins(staged.envelope) : undefined
      try {
        applyVerifiedReleaseToRepo(repoDir, staged.envelope, stateDir)
      } catch (error) {
        await restore?.()
        throw error
      }
      currentBuild = inspectLocalBuild(repoDir)
      lastUpdateError = undefined
      if (!staged.pluginsOnly) options.onUpdateRestart?.()
      return { applied: true }
    }).catch(error => {
      lastUpdateError = error instanceof Error ? error.message : 'Update failed'
      throw error
    }).finally(() => { applying = undefined; stagedUpdate = undefined })
    return applying
  }

  const stageVerifiedReleaseBuffer = async (packageGz: Buffer, force = false) => {
    while (applying) await applying.catch(() => {})
    const envelope = unpackAndVerifyClusterRelease(packageGz)
    persistCheckpoint(envelope.manifest)
    if (envelope.manifest.buildId === currentBuild.buildId) {
      return { upToDate: true, staged: envelope.manifest }
    }
    stagedUpdate = {
      envelope,
      status: 'waiting-idle',
      pluginsOnly: !!liveGateway && liveGateway === gatewayCompatibility(join(repoDir,'lib'),envelope),
      receivedAt: new Date().toISOString(),
    }
    if (!updateDrainTimer) {
      updateDrainTimer = setInterval(() => {
        if (!stagedUpdate) {
          if (updateDrainTimer) { clearInterval(updateDrainTimer); updateDrainTimer = undefined }
          return
        }
        void tryApplyStagedUpdate(false).catch(() => {})
      }, 2500)
      updateDrainTimer.unref?.()
    }
    const res = await tryApplyStagedUpdate(force)
    return { staged: envelope.manifest, ...res }
  }

  const notifyOnlinePeersOfRelease = async (manifest: ClusterReleaseManifest): Promise<number> => {
    const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
    let notified = 0
    await Promise.allSettled(
      peers.map(async peer => {
        const endpoints = [...new Set([...(peer.endpoints ?? []), peer.url])].filter(Boolean)
        for (const ep of endpoints) {
          try {
            const res = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/cluster-update/notify`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
              body: JSON.stringify({ manifest }),
              signal: AbortSignal.timeout(5000),
            })
            if (res.ok) { notified++; break }
          } catch {}
        }
      }),
    )
    return notified
  }

  // A Hub publishing its own build must also switch the running service after notifying its peers.
  const distributeHubRelease = async (packageGz: Buffer) => {
    const manifest = storeVerifiedRelease(packageGz)
    clearTimeout(hubUpdateTimer)
    const notifiedPeers = await notifyOnlinePeersOfRelease(manifest)
    const result = { manifest, notifiedPeers }
    if (readCheckpoint()?.signature !== manifest.signature) return { ...result, selfOutcome: { superseded: true } }
    if (manifest.buildId === currentBuild.buildId) return { ...result, selfOutcome: { upToDate: true } }
    if (!options.onUpdateRestart) return { ...result, selfOutcome: await stageVerifiedReleaseBuffer(packageGz) }
    // Let the response and peer downloads get under way before the normal idle check.
    hubUpdateTimer = setTimeout(() => {
      hubUpdateTimer = undefined
      void stageVerifiedReleaseBuffer(packageGz).catch(error => {
        lastUpdateError = error instanceof Error ? error.message : 'Update failed'
      })
    }, 1800)
    hubUpdateTimer.unref()
    return { ...result, selfOutcome: { waiting: true } }
  }

  const pullAndStageReleaseFromNode = async (node: { endpoints?: string[]; url: string }): Promise<boolean> => {
    if (updateDownloadInFlight) return false
    updateDownloadInFlight = true
    try {
      const endpoints = [...new Set([...(node.endpoints ?? []), node.url])].filter(Boolean)
      for (const ep of endpoints) {
        const base = ep.replace(/\/+$/, '')
        try {
          const metaRes = await fetch(`${base}/orchestrator/standalone/cluster-update/latest`, {
            headers: { 'x-orchestrator-request': '1' },
            signal: AbortSignal.timeout(4000),
          })
          if (!metaRes.ok) continue
          const meta = (await metaRes.json()) as { manifest?: ClusterReleaseManifest }
          if (!meta.manifest || meta.manifest.buildId === currentBuild.buildId) return false
          if (stagedUpdate?.envelope.manifest.buildId === meta.manifest.buildId) {
            await tryApplyStagedUpdate(false)
            return true
          }
          const pkgRes = await fetch(`${base}/orchestrator/standalone/cluster-update/package`, {
            headers: { 'x-orchestrator-request': '1' },
            signal: AbortSignal.timeout(30_000),
          })
          if (!pkgRes.ok) continue
          const pkgBuf = Buffer.from(await pkgRes.arrayBuffer())
          await stageVerifiedReleaseBuffer(pkgBuf, false)
          return true
        } catch {}
      }
      return false
    } finally {
      updateDownloadInFlight = false
    }
  }

  const reconcileClusterUpdateFromDataCenter = async (): Promise<boolean> => {
    try {
      if (!runtime || isLocalDataCenter()) return false
      const dc = findDataCenterPeer()
      if (!dc) return false
      return await pullAndStageReleaseFromNode(dc)
    } catch {
      return false
    }
  }

  const buildLiveBackupArchive = (reason: DataCenterBackupPayload['reason'], includesSecrets?: boolean) => {
    const dcCfg = getDcBackupCfg()
    const effectiveSecrets = includesSecrets ?? dcCfg.includeSecrets
    const identity = getDeviceIdentity()
    const storedAmap = runtime?.store.get(KV.ambient.amap)?.apiKey?.trim()
    return createDataCenterBackupArchive({
      reason,
      sourceDeviceName: identity.deviceName || identity.hostname,
      includesSecrets: effectiveSecrets,
      personaConfig: getPersonaConfig(),
      personaLearnings: getPersonaLearnings(),
      ambientConfig: getAmbientConfig(),
      ...(storedAmap ? { amapApiKey: storedAmap } : {}),
      memories: getMemoryEntries(),
      ...(workspace || existsSync(join(stateDir, 'workspace-records.sqlite')) ? { workspace: workspaceRecords().archive() } : {}),
      assistantMessages: runtime?.store.get(KV.assistant.messages) ?? [],
      assistantContextConfig: getAssistantContextConfig(),
      ...(runtime?.store.get(KV.modelProfiles.config) ? { modelProfiles: runtime.store.get(KV.modelProfiles.config)! } : {}),
      ...(runtime?.store.get(KV.plugins.state) ? { pluginState: runtime.store.get(KV.plugins.state)! } : {}),
      ...(runtime?.store.get(KV.clawfeed.items) ? { clawfeedItems: runtime.store.get(KV.clawfeed.items)! } : {}),
      ...(runtime?.store.get(KV.lossless.dag) ? { losslessDag: runtime.store.get(KV.lossless.dag) } : {}),
      ...(runtime?.store.get(KV.learnings.items) ? { selfImprovingLearnings: runtime.store.get(KV.learnings.items)! } : {}),
      stickers: getStickerRecords(),
      include: dcCfg.include,
      compressionLevel: dcCfg.compressionLevel,
    })
  }

  const restoreBackupPayloadLocally = (payload: DataCenterBackupPayload, mode: 'merge' | 'replace') => {
    const dcCfg = getDcBackupCfg()
    // Safety net: snapshot current live state BEFORE applying any import/restore (configurable via `backup.datacenter.preImportSnapshot`).
    let safetySnapshot: ReturnType<typeof writeDataCenterRollingSnapshot> | undefined
    if (dcCfg.preImportSnapshot) {
      const preSnap = buildLiveBackupArchive('pre-import', dcCfg.includeSecrets)
      safetySnapshot = writeDataCenterRollingSnapshot(stateDir, preSnap.archiveGz, preSnap.payload, dcCfg.retention, {
        backupDir: dcCfg.dir,
        filePrefix: dcCfg.filePrefix,
        payloadSha256: preSnap.payloadSha256,
      })
    }
    const currentAmap = runtime?.store.get(KV.ambient.amap)?.apiKey?.trim()
    const restored = computeRestoredDataCenterState(
      {
        personaConfig: getPersonaConfig(),
        personaLearnings: getPersonaLearnings(),
        ambientConfig: getAmbientConfig(),
        ...(currentAmap ? { amapApiKey: currentAmap } : {}),
        memories: getMemoryEntries(),
        assistantMessages: runtime.store.get(KV.assistant.messages) ?? [],
        assistantContextConfig: getAssistantContextConfig(),
        stickers: getStickerRecords(),
      },
      payload,
      mode,
    )
    setPersonaConfig(restored.personaConfig, { sync: false })
    runtime.store.set(KV.persona.learnings, restored.personaLearnings)
    setAmbientConfig(restored.ambientConfig, { sync: false })
    if (restored.amapApiKey !== undefined) {
      runtime.store.set(KV.ambient.amap, { apiKey: restored.amapApiKey })
    }
    if (payload.data.workspace) workspaceRecords().restore(payload.data.workspace, mode)
    runtime.store.set(KV.persona.stickers, restored.stickers)
    runtime.store.set(KV.assistant.contextConfig, restored.assistantContextConfig)
    runtime.store.set(KV.assistant.messages, restored.assistantMessages)
    setMemoryEntries(restored.memories, 'replace')
    if (restored.modelProfiles) runtime.store.set(KV.modelProfiles.config, restored.modelProfiles)
    if (restored.pluginState && mode === 'replace') runtime.store.set(KV.plugins.state, restored.pluginState)
    if (restored.clawfeedItems && mode === 'replace') runtime.store.set(KV.clawfeed.items, restored.clawfeedItems as never)
    if (restored.losslessDag !== undefined && mode === 'replace') runtime.store.set(KV.lossless.dag, restored.losslessDag as never)
    if (restored.selfImprovingLearnings && mode === 'replace') runtime.store.set(KV.learnings.items, restored.selfImprovingLearnings as never)
    syncPersonaAfterMutation()
    void broadcastAssistantStateToPeers('replace')
    void refreshAmbientCachesInBackground()
    return { safetySnapshot, summary: payload.summary, restoredStickerFiles: restored.restoredStickerFiles }
  }

  const runScheduledReviews = () => {
    const stored = runtime.store.get(KV.schedules.reviews) ?? []
    const next = consumeDueReviews(stored, Date.now(), trigger => { runtime.receive(trigger) })
    if (next !== stored) { runtime.store.set(KV.schedules.reviews, next); void runtime.pump().catch(() => {}) }
    return next
  }
  let discoveryTick: Promise<unknown> | undefined
  let nextPlacementSync = 0
  const runDiscoveryTick = () => {
    if (discoveryTick) return
    discoveryTick = (async () => {
      if (liveAgents && runtime.store.get(KV.deviceGroup.packet) && Date.now() >= nextPlacementSync) {
        nextPlacementSync = Date.now()+60_000
        await discovery.placement()
      }
      if (runtime.lifetime.aborted || (!existsSync(join(stateDir, 'discovery-sources.json')) && process.env.RHARNESS_PROACTIVE_DISCOVERY !== '1')) return
      await native.request('', 'gateway.status')
    })().catch(error => console.warn('Discovery scheduler:', error.message))
      .finally(() => { discoveryTick = undefined })
  }
  const scheduleTimer = setInterval(() => {
    if (runtime.lifetime.aborted) return
    runScheduledReviews()
    runDiscoveryTick()
  }, 15_000)
  scheduleTimer.unref()
  const maybeRunAutoDailyDataCenterBackup = () => {
    try {
      if (!runtime || !liveAgents || !isLocalDataCenter()) return
      const dcCfg = getDcBackupCfg()
      if (!dcCfg.enabled || !dcCfg.auto.enabled) return
      const existing = listDataCenterRollingSnapshots(stateDir, dcCfg.dir)
      const due = shouldRunAutoDailyBackup(existing, dcCfg.auto, new Date())
      if (!due.due) return
      const built = buildLiveBackupArchive('auto-daily', dcCfg.includeSecrets)
      if (dcCfg.auto.skipIfUnchanged && existing[0]?.payloadSha256 && existing[0].payloadSha256 === built.payloadSha256) {
        return
      }
      writeDataCenterRollingSnapshot(stateDir, built.archiveGz, built.payload, dcCfg.retention, {
        backupDir: dcCfg.dir,
        filePrefix: dcCfg.filePrefix,
        payloadSha256: built.payloadSha256,
      })
    } catch { /* store may already be closed during shutdown */ }
  }

  let backupCheckTimer: ReturnType<typeof setInterval> | undefined
  let backupStartupTimer: ReturnType<typeof setTimeout> | undefined
  let activeBackupCheckIntervalMs = 0
  const rescheduleAutoBackupTimer = () => {
    const dcCfg = getDcBackupCfg()
    const targetMs = Math.max(10_000, dcCfg.auto.checkIntervalMs)
    if (backupCheckTimer && activeBackupCheckIntervalMs === targetMs) return
    if (backupCheckTimer) clearInterval(backupCheckTimer)
    activeBackupCheckIntervalMs = targetMs
    backupCheckTimer = setInterval(() => { maybeRunAutoDailyDataCenterBackup() }, targetMs)
    backupCheckTimer.unref?.()
  }
  layeredConfig.onChange((next, prev) => {
    rescheduleAutoBackupTimer()
    if (!prev || next.backup.datacenter.auto.enabled !== prev.backup.datacenter.auto.enabled || next.backup.datacenter.auto.intervalMs !== prev.backup.datacenter.auto.intervalMs || next.backup.datacenter.auto.dailyAt !== prev.backup.datacenter.auto.dailyAt) {
      maybeRunAutoDailyDataCenterBackup()
    }
  })

  host.ctx.on('agent/status' as never, (({ status }: { status: string }) => {
    if (status === 'idle' && stagedUpdate?.status === 'waiting-idle') {
      setTimeout(() => { void tryApplyStagedUpdate(false).catch(() => {}) }, 400)
    }
  }) as never)

  // Warm ambient caches shortly after boot, then keep weather/news fresh in the background
  setTimeout(() => { void refreshAmbientCachesInBackground() }, 3000)
  // Non-data-center nodes reconcile persona/ambient state & cluster releases on boot + every 15 min.
  setTimeout(() => {
    void pullPersonaStateFromDataCenter()
    if (liveAgents) void reconcileClusterUpdateFromDataCenter()
  }, 6000)
  backupStartupTimer = setTimeout(() => { maybeRunAutoDailyDataCenterBackup() }, Math.max(0, getDcBackupCfg().auto.startupDelayMs))
  backupStartupTimer.unref?.()
  rescheduleAutoBackupTimer()
  const ambientRefreshTimer = setInterval(() => {
    void refreshAmbientCachesInBackground()
    void pullPersonaStateFromDataCenter()
    if (liveAgents) void reconcileClusterUpdateFromDataCenter()
  }, 15 * 60 * 1000)
  ambientRefreshTimer.unref?.()
  if (liveAgents) queueStickerSync()
  const stickerInterval = liveAgents ? setInterval(queueStickerSync, 3 * 60_000) : undefined
  stickerInterval?.unref()

  const runEphemeralBtwSideQuestion = async (question: string): Promise<string> => {
    const activeModels = resolveActiveRoleModels()
    const sel = activeModels.assistant ?? activeModels.eval
    const allMsgs = runtime?.store.get(KV.assistant.messages) ?? []
    const contextSnapshot = allMsgs
      .slice(-8)
      .map(m => `${m.bot ? 'Assistant' : 'User'}: ${m.text.slice(0, 500)}`)
      .join('\n\n')

    const sys = [
      buildAssistantSystemPrompt(),
      '## Ephemeral Side Question Mode (`/btw`)',
      'The user is asking a quick ephemeral side question (`/btw`). Answer ONLY this side question concisely based on the conversation snapshot below. This question and your answer are NOT added to the main conversation history.',
      contextSnapshot ? `### Recent Conversation Snapshot\n${contextSnapshot}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')

    const reqObj = {
      sessionId: `btw-${Date.now()}`,
      provider: sel.provider,
      model: sel.model,
      ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
      cwd: process.cwd(),
      systemPrompt: sys,
      messages: [
        {
          id: `btw-u-${Date.now()}`,
          role: 'user' as const,
          content: [{ type: 'text' as const, text: question }],
        },
      ],
      tools: new Map(),
      signal: AbortSignal.timeout(45_000),
      onEvent: () => {},
      onToolResult: () => {},
    }
    if (options.driver) return (await options.driver(reqObj)) ?? ''
    if (!liveAgents) return `[BTW Side Answer] ${question}`
    const { runNativeModelTurn } = await import('../app/local-drivers.ts')
    return await runNativeModelTurn(reqObj)
  }

  const registerSources = (rt: Runtime) => {
    repairStoredMemoryScopes()
    rt.sources.register(panelKind)
    rt.sources.register(feishuKind)
    rt.sources.register(githubKind)
    const panelCtx = rt.context(panelKind)
    panelCtx.report('panel', health('ready', 'panelReady'))
    if (loadStandaloneFeishuCredentials()) {
      const fCtx = rt.context(feishuKind)
      fCtx.report('feishu', { state: 'ready', detail: 'Native Feishu DM & REST Bridge ready (feishu.json)', at: new Date().toISOString() })
      startNativeFeishuDmBridge({
        signal: rt.lifetime,
        isEnabled: () => isPluginEnabled('dsh-personal-skills') && isPluginEnabled('dsh-claw-assistant'),
        onOwnerMessage: async ({ messageId, text, createTimeMs, reactionId, images }) => {
          const parsedBtw = parseBtwSideQuestion(text)
          if (parsedBtw.isBtw && isPluginEnabled('dsh-self-improving')) {
            const btwCard = await createFeishuStreamingCardSession({
              initialText: '💡 **[/btw 旁路快问] 正在思考…**',
            })
            try {
              const sideAnswer = await runEphemeralBtwSideQuestion(parsedBtw.question)
              await btwCard.finish(`💡 **[/btw 旁路快问 · 不计入对话历史]**\n\n${sideAnswer}`)
            } finally {
              if (reactionId) await removeFeishuMessageReaction(messageId, reactionId)
            }
            return undefined
          }

          const msgId = `asst-feishu-${messageId}`
          const at = new Date(createTimeMs).toISOString()
          const list = rt.store.get(KV.assistant.messages) ?? []
          if (list.some(m => m.id === msgId)) {
            if (reactionId) void removeFeishuMessageReaction(messageId, reactionId)
            return undefined
          }

          // Deterministic 50ms Feishu commands (`同意` / `拒绝` / `撤回 [#id]`) act directly without LLM calls
          if (!images?.length) {
            const quickReply = await tryHandlePersistenceQuickCommand(text)
            if (quickReply) {
              const latestList = rt.store.get(KV.assistant.messages) ?? []
              latestList.push(
                { id: msgId, sender: 'operator', text: `📱 [飞书私聊] ${text}`, at },
                { id: `asst-reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, sender: 'claw-assistant', bot: true, text: quickReply, at: new Date().toISOString() },
              )
              rt.store.set(KV.assistant.messages, latestList)
              void broadcastAssistantStateToPeers('merge')
              return quickReply
            }
          }

          const feishuImageParts = (images ?? []).map(img => ({
            type: 'image' as const,
            mediaType: img.mediaType,
            data: img.data.toString('base64'),
            ...(img.name ? { name: img.name } : {}),
          }))
          const storedFeishuContent = feishuImageParts.length
            ? await storePanelContent(stateDir, [{ type: 'text', text }, ...feishuImageParts])
            : undefined
          list.push({
            id: msgId,
            sender: 'operator',
            text: `📱 [飞书私聊] ${text}`,
            at,
            ...(storedFeishuContent ? { content: storedFeishuContent } : {}),
          })
          rt.store.set(KV.assistant.messages, list)
          void broadcastAssistantStateToPeers('merge')
          autoLearnPersonaFromUserText(text)

          if (isPluginEnabled('dsh-self-improving') && text.trim()) {
            const corr = detectUserCorrectionFromMessage(text, ASSISTANT_SESSION_ID)
            if (corr) {
              const rec = recordLearningEvent(getLearnings(), corr)
              setLearnings(rec.list)
            }
          }

          saveChatMemory({ id: msgId, at, text })

          const sc = host.ctx.get('sessionController')
          if (sc) {
            await sc.create({ sessionId: ASSISTANT_SESSION_ID as never, workspaceId: process.cwd() as never })
            await sc.rename({ sessionId: ASSISTANT_SESSION_ID as never, title: 'Claw 个人助理' })
            const resolved = await sc.resolveAgent(ASSISTANT_SESSION_ID as never)
            if ('agent' in resolved && resolved.agent) {
              const streamCard = await createFeishuStreamingCardSession({
                initialText: '⏳ **正在思考…**',
              })
              pendingFeishuDmQueue.push({
                messageId,
                assistantMsgId: msgId,
                ...(reactionId ? { reactionId } : {}),
                streamCard,
              })
              const feishuAgentContent: unknown[] = [{ type: 'text', text: `[message_id: ${msgId}] (来自主人飞书私聊)\n${text}` }]
              for (const part of storedFeishuContent ?? []) {
                if (part.type === 'image') {
                  feishuAgentContent.push({ type: 'image', path: part.image.path, mediaType: part.image.mediaType, ...(part.image.name ? { name: part.image.name } : {}) })
                }
              }
              resolved.agent.followup({
                id: msgId,
                role: 'user',
                content: feishuAgentContent,
                source: { kind: 'user' },
              } as never)
            }
          }
          return undefined
        },
      })
    } else {
      rt.context(feishuKind).report('feishu', {
        state: 'ready',
        detail: 'Proxied via claw Native Feishu pbbp2 WebSocket Bridge',
        at: new Date().toISOString(),
      })
    }
    const ghCtx = rt.context(githubKind)
    if (!ghCtx.config('github')) ghCtx.report('github', health('paused', 'sourceOff'))
  }

  registerSources(runtime)
  await runtime.ready

  async function restartRuntime(): Promise<void> {
    await runtime.stop()
    host.routes.length = 0
    runtime = new Runtime(host.ctx, machine, () => { void restartRuntime() })
    registerSources(runtime)
    await runtime.ready
  }

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0]!.trim() : undefined
    const rawHost = forwardedHost || req.headers.host
    const localOperator = !forwardedHost && !req.headers['x-forwarded-for'] &&
      ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && sameOrigin(req, actualPort)
    const matchesAllowedPort =
      typeof rawHost === 'string' &&
      (rawHost.endsWith(`:${actualPort}`) ||
        (actualHttpsPort !== undefined && rawHost.endsWith(`:${actualHttpsPort}`)) ||
        (!rawHost.includes(':') &&
          (actualPort === 80 ||
            actualHttpsPort === 443 ||
            rawHost.endsWith('.ts.net') ||
            rawHost === 'localhost' ||
            rawHost === '127.0.0.1')))
    const matchesSameHostOrigin =
      typeof rawHost === 'string' &&
      (req.headers.origin === undefined ||
        req.headers.origin === `http://${rawHost}` ||
        req.headers.origin === `https://${rawHost}`)

    if (
      listenHost === '0.0.0.0' &&
      req.headers['x-orchestrator-request'] === '1' &&
      matchesAllowedPort &&
      matchesSameHostOrigin
    ) {
      req.headers.host = `127.0.0.1:${actualPort}`
      if (req.headers.origin !== undefined) {
        req.headers.origin = `http://127.0.0.1:${actualPort}`
      }
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${port}`}`)

    // 1. Standard dsh-superagent management API (`/orchestrator/api/...`)
    if (url.pathname.startsWith('/orchestrator/api/')) {
      const handler = host.routes[0]?.handler
      if (!handler) { sendJson(res, 503, { error: 'Runtime is restarting' }); return }
      await handler(req, res)
      return
    }

    // 2. Standalone extensions (`/orchestrator/standalone/...`)
    if (url.pathname.startsWith('/orchestrator/standalone/')) {
      const sub = url.pathname.slice('/orchestrator/standalone/'.length)
      if (sub === 'mcp' && req.method === 'POST') {
        const fed = getFederation()
        if (!fed || !isPluginEnabled('dsh-federation')) { sendJson(res, 503, { error: 'RHarness MCP 服务未启用' }); return }
        try {
          const body = await readJsonBody(req, 1024 * 1024)
          await fed.mcp.serveHttp(req, res, body)
        } catch (e) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: e instanceof Error ? e.message : 'Invalid JSON' } })
        }
        return
      }
      if (sub === 'federation/peer' && req.method === 'POST') {
        const fed = getFederation()
        if (!fed) { sendJson(res, 503, { error: '协调中介服务未运行' }); return }
        try {
          const envelope = await readJsonBody(req, 48 * 1024 * 1024)
          const reply = await fed.receivePeer(envelope)
          sendJson(res, reply ? 200 : 403, reply ?? { error: '需要已配对设备组的签名凭证' })
        } catch (e) {
          sendJson(res, 400, { error: e instanceof Error ? e.message : '跨节点请求失败' })
        }
        return
      }
      if (sub.startsWith('federation/')) {
        if (!sameOrigin(req, actualPort)) { sendJson(res, 403, { error: '仅允许从同源 RHarness 面板访问协调中介' }); return }
        if (!isPluginEnabled('dsh-federation')) { sendJson(res, 404, { error: '协调中介插件已停用，请在插件中心启用' }); return }
        const fed = getFederation()
        if (!fed) { sendJson(res, 503, { error: '协调中介服务未运行' }); return }
        try {
          const op = sub.slice('federation/'.length)
          if (req.method === 'POST' && op === 'fs/upload') {
            const maxBytes = 32 * 1024 * 1024
            const chunks: Buffer[] = []
            let total = 0
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              total += buf.length
              if (total > maxBytes) {
                sendJson(res, 413, { error: '上传文件超过 32 MB 限制' })
                return
              }
              chunks.push(buf)
            }
            const fileName = String(url.searchParams.get('name') ?? '').trim() || 'upload.bin'
            const deviceId = String(url.searchParams.get('deviceId') ?? '').trim()
            const targetDir = String(url.searchParams.get('targetDir') ?? '').trim()
            const uploaded = await fed.uploadDeviceFile(
              deviceId || undefined,
              fileName,
              Buffer.concat(chunks, total),
              targetDir || undefined,
            )
            sendJson(res, 200, uploaded)
            return
          }
          const data = req.method === 'POST' ? await readJsonBody(req, 512 * 1024) : Object.fromEntries(url.searchParams)
          if (req.method === 'GET' && op === 'stream') {
            const sessionId = String(url.searchParams.get('id') ?? '').trim()
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-transform',
              connection: 'keep-alive',
              'x-accel-buffering': 'no',
            })
            res.flushHeaders?.()
            const ac = new AbortController()
            req.on('close', () => ac.abort())
            res.on('close', () => ac.abort())
            const writeEvent = (event: string, payload: unknown) => {
              if (ac.signal.aborted || res.writableEnded) return
              try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`) } catch { ac.abort() }
            }
            const ping = setInterval(() => {
              if (ac.signal.aborted || res.writableEnded) return
              try { res.write(': ping\n\n') } catch { ac.abort() }
            }, 15_000)
            ping.unref()
            ac.signal.addEventListener('abort', () => {
              clearInterval(ping)
              if (!res.writableEnded) { try { res.end() } catch {} }
            })
            void fed.streamSession(sessionId, writeEvent, ac.signal).catch(() => ac.abort())
            return
          }
          if (req.method === 'POST' && op === 'pair') {
            const { code } = z.object({ code: z.string().trim().toLowerCase().regex(/^[0-9a-f]{16}$/) }).strict().parse(data)
            const ok = fed.registry ? (await fed.registry.dsh.redeem(code)).ok : false
            if (!ok) throw new Error('配对码无效或已过期，请重新获取')
            sendJson(res, 200, { ok: true })
            return
          }
          if (req.method === 'POST' && op === 'unpair') {
            sendJson(res, 200, { ok: true })
            return
          }
          sendJson(res, 200, await fed.call(req.method ?? '', op, data))
        } catch (e) {
          sendJson(res, 400, { error: e instanceof z.ZodError ? '会话请求格式不正确' : e instanceof Error ? e.message : '会话操作失败' })
        }
        return
      }
      const isLanWorkerCall =
        sub === 'network/peer' || sub === 'storage/peer' || sub === 'discovery/peer' || sub === 'mcp' ||
        sub === 'worker-node/execute' || sub === 'worker-node/pull' || sub === 'assistant/sticker-replica' || sub === 'federation/peer' ||
        sub === 'personal-skills/execute' ||
        sub === 'browser/status' ||
        sub === 'clawfeed/ingest' ||
        sub === 'clawfeed/sync' ||
        sub === 'assistant/sync' ||
        sub === 'assistant/persona-sync' ||
        sub === 'memories/sync' ||
        sub === 'memories/milestones' ||
        sub.startsWith('rhtoolkit/') ||
        sub === 'nodes' ||
        sub.startsWith('device-group') ||
        sub.startsWith('cluster-update/') ||
        sub.startsWith('datacenter-backup/') ||
        sub === 'config' ||
        sub.startsWith('config/') ||
        sub.startsWith('markdown/') ||
        sub === 'model-profiles' ||
        (sub.startsWith('sessions/') && sub.endsWith('/tool'))
      if (!isLanWorkerCall && !sameOrigin(req, actualPort)) {
        sendJson(res, 403, { error: 'Same-origin request required' })
        return
      }
      try {
        await runtime.ready

        if (sub === 'network/health' && req.method === 'GET') {
          sendJson(res, 200, await connectivity.health()); return
        }
        if (sub === 'storage/peer' && req.method === 'POST') {
          const reply = await storage.receive(await readJsonBody(req, 128 * 1024))
          sendJson(res,reply ? 200 : 403,reply ?? {error:'Paired signature required'}); return
        }
        if ((sub === 'storage/health' && req.method === 'GET') || (sub === 'storage/refresh' && req.method === 'POST')) {
          if (!isPluginEnabled('dsh-storage-health')) {sendJson(res,404,{error:'Storage plugin disabled'}); return}
          const node = url.searchParams.get('node')
          if (!node && sub === 'storage/refresh') {sendJson(res,400,{error:'Select a node'}); return}
          sendJson(res,200,node ? await storage.read(node,sub === 'storage/refresh') : {nodes:storage.cached()}); return
        }
        if (sub === 'assistant/events' && req.method === 'POST') {
          if (!localOperator) {sendJson(res,403,{error:'Local operator required'}); return}
          const event = events().publish(storageIdentity().deviceId,eventInput.parse(await readJsonBody(req,32 * 1024)))
          sendJson(res,200,event); return
        }
        if (sub === 'network/test' && req.method === 'POST') {
          sendJson(res, 200, await connectivity.test()); return
        }
        if (sub === 'network/peer' && req.method === 'POST') {
          const result = await connectivity.receive(await readJsonBody(req, 8192))
          if (!result) { sendJson(res, 403, { error: 'Paired device signature required' }); return }
          sendJson(res, 200, result); return
        }
        if (sub === 'conversations' || sub.startsWith('conversations/')) {
          await conversationHistory.serve(req, res, url, localOperator)
          return
        }

        if (req.method === 'POST' && ['device-group/create','device-group/invite','device-group/join','device-group/retag'].includes(sub) && !localOperator) {
          sendJson(res, 403, { error: '请在此节点本机的 localhost 面板管理设备组。Open this node’s local panel to manage pairing.' }); return
        }
        if (sub === 'assistant/sticker-replica' && req.method === 'POST') {
          const identity = getDeviceIdentity()
          if (!isLocalDataCenter() || !isPluginEnabled('dsh-assistant-persona')) { sendJson(res, 404, { error: 'Sticker center unavailable' }); return }
          const { proof, batch, content } = await readJsonBody(req, 12 * 1024 * 1024)
          const op = proof as PeerOperation | undefined
          if (!op || !validOperation(op,'sticker-publish',[identity.deviceId,batch],trustedPeers())) { sendJson(res, 403, { error: 'A paired device signature is required' }); return }
          const merged = receiveStickerBatch({ records: getStickerRecords(), removals: runtime.store.get(KV.persona.stickerRemovals) ?? {} },batch,content)
          if (merged.changed) runtime.store.atomic(() => {
            runtime.store.set(KV.persona.stickers, merged.records)
            runtime.store.set(KV.persona.stickerRemovals, merged.removals)
          })
          for (const item of merged.discarded) deleteStickerFile(item)
          sendJson(res, 200, { need: merged.need, proof: signOperation(identity,op.key,'sticker-receipt',merged.need) })
          return
        }
        if (sub === 'native/status' && req.method === 'GET') {
          if (!localOperator) { sendJson(res,403,{error:'Local operator required'}); return }
          sendJson(res,200,await native.request('', 'gateway.status'))
          return
        }
        if (sub === 'discovery/peer' && req.method === 'POST') {
          const reply = await discovery.receive(await readJsonBody(req, 80 * 1024))
          sendJson(res,reply ? 200 : 403,reply ?? {error:'Paired discovery signature required'})
          return
        }
        if (sub === 'discovery' || sub.startsWith('discovery/')) {
          if (sub !== 'discovery' && !localOperator) { sendJson(res, 403, { error: 'Local operator required' }); return }
          if (sub === 'discovery/placement' && (req.method === 'GET' || req.method === 'POST')) {
            try {
              const change = req.method === 'POST' ? await readJsonBody(req,4096) : undefined
              sendJson(res,200,await discovery.placement(change))
            } catch (e) { sendJson(res,e instanceof DiscoveryRouteError ? e.status : 503,{error:(e as Error).message}) }
            return
          }
          const methods: Record<string, string> = {
            'GET discovery': 'discovery.status', 'GET discovery/config': 'discovery.settings',
            'POST discovery/config': 'discovery.configure', 'POST discovery/inspect': 'discovery.inspect',
            'POST discovery/run': 'discovery.run',
            'POST discovery/preview': 'discovery.preview',
            'POST discovery/trial': 'discovery.trial',
            'POST discovery/feedback': 'discovery.feedback',
          }
          const method = methods[req.method + ' ' + sub]
          if (!method) { sendJson(res, 404, { error: 'Unknown discovery endpoint' }); return }
          const body = req.method === 'POST' ? await readJsonBody(req, sub === 'discovery/config' ? 65536 : sub==='discovery/trial'? 12288 : 4096) : {}
          try { sendJson(res, method === 'discovery.run' ? 202 : 200, await discovery.invoke(method, body)) }
          catch (error) { sendJson(res, error instanceof PluginError || error instanceof DiscoveryRouteError ? error.status : 503,
            { error: error instanceof Error ? error.message : 'Native discovery unavailable' }) }
          return
        }
        if (sub === 'schedules' && req.method === 'GET') {
          sendJson(res, 200, { items: runScheduledReviews() }); return
        }
        if (sub === 'schedules' && req.method === 'POST') {
          const input = reviewInput.parse(await readJsonBody(req))
          runtime.store.set(KV.schedules.reviews, saveReview(runtime.store.get(KV.schedules.reviews) ?? [], input))
          sendJson(res, 200, { items: runScheduledReviews() }); return
        }
        if (sub === 'diagnostics/probe' && req.method === 'POST') {
          const body = await readJsonBody(req)
          const role = (['assistant','eval','executor'] as const).find(value => value === body.role)
          const kind = (['text','tools','vision'] as ProbeKind[]).find(value => value === body.kind)
          if (!role || !kind) throw new Error('Select a role and capability')
          const selected = resolveActiveRoleModels()[role]
          if (!selected || (!options.driver && !liveAgents)) throw new Error('No live driver for this role')
          if (activeProbes.has(role)) { sendJson(res, 409, { error: 'Probe already running' }); return }
          activeProbes.add(role)
          try {
            const result = await probeModel(selected, kind, options.driver ? async request => (await options.driver!({ ...request,
              sessionId: request.sessionId!, onEvent: () => {}, onToolResult: () => {} })) ?? '' : undefined)
            recentProbes.set(role + '/' + kind, result)
            sendJson(res, 200, result)
          } finally { activeProbes.delete(role) }
          return
        }
        if (sub === 'diagnostics' && req.method === 'GET') {
          const catalog = await host.getCatalog()
          const browser = await inspectLocalBrowserBridge()
          const models = resolveActiveRoleModels()
          const capabilities = (['assistant','eval','executor'] as const).map(role => {
            const selection = models[role]
            const available = Boolean(selection && catalog.groups.find(group => group.id === selection.provider)?.models.some(model => model.id === selection.model))
            return { role, provider: selection?.provider, model: selection?.model, available }
          })
          sendJson(res, 200, {
            build: currentBuild.shortCommit, platform: process.platform, nodeVersion: process.versions.node,
            protocol: 1, outbound: outbound ? outboundStatus : undefined, lastReceipt: existsSync(join(stateDir, 'turn-receipts.sqlite')) ? receipts().diagnostics() : null, modelQueue: nativeModelQueue.snapshot(),
            models: capabilities, probes: Object.fromEntries(recentProbes), browserConnected: browser.connected, browserPaused: browserLease().paused,
          })
          return
        }
        if (sub === 'browser/control' && req.method === 'POST') {
          const body = await readJsonBody(req)
          if (typeof body.paused !== 'boolean') throw new Error('Expected a browser ownership decision')
          browserLease().setPaused(body.paused)
          runtime.store.set(KV.browser.paused, body.paused)
          sendJson(res, 200, { paused: browserLease().paused })
          return
        }
        if (sub === 'workspace/file' && req.method === 'GET') {
          const file = workspaceRecords().download(url.searchParams.get('id') ?? '', Number(url.searchParams.get('revision')))
          if (!file) { sendJson(res, 404, { error: 'Report file unavailable' }); return }
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.file.name),
            'x-content-type-options': 'nosniff', 'cache-control': 'no-store' })
          res.end(file.bytes)
          return
        }
        if (sub === 'workspace' && req.method === 'GET') {
          sendJson(res,200,await native.request('workspace.records','workspace.read',{query:url.search.slice(1)}))
          return
        }
        if (sub === 'workspace/save' && req.method === 'POST') {
          const body = await readJsonBody(req,1024*1024)
          sendJson(res,200,await native.request('workspace.records','workspace.save',{body}))
          return
        }
        if (sub === 'workspace/decide' && req.method === 'POST') {
          const body = await readJsonBody(req)
          if (typeof body.approve !== 'boolean') throw new Error('A decision is required')
          if (!body.approve) {
            sendJson(res,200,await native.request('workspace.records','workspace.decide',{body}))
            return
          }
          workspaceRecords()
          const claim = await native.request('workspace.records','workspace.begin',{body}) as WorkspaceRecord
          const perform = async (record: WorkspaceRecord) => {
            const args = JSON.parse(record.text) as Record<string, unknown>
            if (record.tool === 'storage_run_selftest' && record.target && isPluginEnabled('dsh-storage-health')) {
              const q = storageTestInput.parse(args)
              return storage.test(record.target,q.device,q.type,record.id)
            }
            if (record.tool === 'meeting_followup' && record.target === 'panel/engineering') {
              const note = workspaceRecords().get(String(args.id), Number(args.revision))
              if (note?.kind !== 'meeting' || note.owner !== record.owner || !note.text.includes(String(args.excerpt))) throw new Error('Transcript reference changed')
              const trigger = panelTrigger({ id: 'meeting-' + record.id, conversation: 'meeting-' + note.id, sender: 'operator',
                at: new Date().toISOString(), text: String(args.request) + '\n\n' + note.title + ' · v' + note.revision + '\n' + String(args.excerpt) })
              runtime.receive(trigger); await runtime.pump()
              return { triggerId: trigger.id }
            }
            if (!isPluginEnabled('dsh-personal-skills') || !record.tool || !record.target || !needsWriteReview(record.tool, args)) throw new Error('Connector unavailable')
            const proof = signOperation(getDeviceIdentity(), record.id + ':' + record.revision, 'connector-write', [record.tool,record.target,args])
            const result = await executePersonalSkillWithRemoteFallback(record.tool, args, getRegisteredNodes, record.target, proof)
            if (result && typeof result === 'object' && 'ok' in result && result.ok === false) throw new Error('Connector reported a failure. Check the destination.')
            return result
          }
          let state: 'done' | 'uncertain' = 'done'
          let result: string | undefined
          try { result = JSON.stringify(await perform({...claim, revision:claim.revision-1}))?.slice(0,6000) }
          catch (error) { state = 'uncertain'; result = String(error).slice(0,6000) }
          sendJson(res,200,await native.request('workspace.records','workspace.finish',{
            body:{id:claim.id,revision:claim.revision,state,result},
          }))
          return
        }
        // Post a message from the Local Panel Source
        if (req.method === 'POST' && sub === 'panel/messages') {
          const body = await readJsonBody(req, PANEL_MESSAGE_BODY_BYTES)
          const parsed = panelContent(body)
          const text = parsed.text
          const content = await storePanelContent(stateDir, parsed.content)

          const conversation = String(body.conversation ?? 'main').trim() || 'main'
          const panelSettings = runtime.sources.instance(PANEL_SOURCE)?.config as { operatorId?: string; operatorName?: string } | undefined
          const sender = String(body.sender ?? panelSettings?.operatorId ?? 'operator').trim() || 'operator'
          const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const at = new Date().toISOString()
          const trigger = panelTrigger({
            id,
            conversation,
            sender,
            text,
            at,
            addressed: body.addressed === 'mention' ? 'mention' : 'direct',
            ...(typeof body.replyTo === 'string' && body.replyTo ? { replyTo: body.replyTo } : {}),
            content,
          })
          const tKey = threadKey(trigger.threads[0]!)
          // Detach already-ended tickets from the panel thread before intake unless the user explicitly clicked "Reply" on an
          // earlier message. Without an explicit replyTo, the message goes to the Eval / Orchestrator model (`eval.model`),
          // which sees all historical tickets on the thread and decides whether to `accept` (new Ticket), `attach` (resume an
          // existing Ticket), `stop`, or `ignore`.
          if (!body.replyTo) {
            const existingThread = runtime.store.threads.get(tKey)
            if (existingThread && existingThread.subscriptions.length > 0) {
              const liveSubs = existingThread.subscriptions.filter(subId => !runtime.store.tickets.get(subId)?.ended)
              if (liveSubs.length !== existingThread.subscriptions.length) {
                runtime.store.threads.save({ ...existingThread, subscriptions: liveSubs })
              }
            }
          }
          const result = runtime.receive(trigger)
          runtime.store.threads.describe(tKey, {
            label: `Panel: ${conversation}`,
            facts: { conversation: { label: { zh: '对话', en: 'Conversation' }, value: conversation } },
          })
          const listKey = KV.panel.messages(conversation)
          const existing = runtime.store.get(listKey) ?? []
          existing.push({ id, conversation, sender, text, content, at, ...(typeof body.replyTo === 'string' && body.replyTo ? { replyTo: body.replyTo } : {}) })
          runtime.store.set(listKey, existing)
          await runtime.pump()

          let ticketId: string | undefined
          if (body.autoAccept === true && runtime.engine.candidate(trigger.id)?.strength === 'explicit') {
            const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'panel-task'
            const worktreeName = /^[a-z]/.test(slug) ? slug : `task-${slug}`.slice(0, 28)
            const routed = await host.executeSessionTool(runtime.masterId, 'orchestrator_route', {
              decisions: [{
                kind: 'accept',
                trigger_id: trigger.id,
                title: text.slice(0, 120) || 'Panel image request',
                worktree_name: worktreeName,
                acknowledgement: `已接单：${text.slice(0, 40)}`,
              }],
            }) as { results?: { ticket?: { ticket_id?: string } }[] }
            ticketId = routed.results?.[0]?.ticket?.ticket_id
            await runtime.pump()
          }

          sendJson(res, 200, { id: trigger.id, messageId: id, threadKey: tKey, result, ...(ticketId ? { ticketId } : {}) })
          return
        }

        // Read the local panel conversation, including stored agent replies, message receipts, live runs, and topic summaries.
        if (req.method === 'GET' && sub === 'panel/messages') {
          const conversation = String(url.searchParams.get('conversation') ?? 'main').trim() || 'main'
          const after = Number(url.searchParams.get('after') ?? '0')
          if (!Number.isSafeInteger(after) || after < 0) throw new Error('after must be a non-negative message count')
          const all = runtime.store.get(KV.panel.messages(conversation)) ?? []
          const messages = await Promise.all(all.slice(after).map(async message => ({ ...message,
            ...(message.content ? { content: await panelWireContent(message.content) } : {}) })))
          const { receipts, topics } = buildPanelReceiptsAndTopics(runtime, conversation)
          const liveRuns = buildPanelConversationLiveRuns(conversation)
          sendJson(res, 200, { conversation, messages, next: all.length, receipts, topics, liveRuns })
          return
        }

        // List sessions, configured role models, model profiles, device group, worker load, worker nodes, and the 4-stage pipeline
        if (req.method === 'GET' && sub === 'sessions') {
          const currentSettings = runtime.store.settings()
          const activeModels = resolveActiveRoleModels()
          const identity = getDeviceIdentity()
          const packet = runtime.store.get(KV.deviceGroup.packet)
          let groupMembers: ReturnType<typeof verifyAndExtractGroupMembers> = []
          if (packet) {
            try { groupMembers = verifyAndExtractGroupMembers(packet) } catch {}
          }
          const nodesList = getRegisteredNodes()
          const memoriesList = getMemoryEntries()
          const rawAssistantMsgs = runtime.store.get(KV.assistant.messages) ?? []
          const assistantMessages = await Promise.all(
            rawAssistantMsgs.map(async m => {
              const enriched = enrichAssistantMessage(m)
              return {
                ...enriched,
                ...(enriched.content ? { content: await panelWireContent(enriched.content) } : {}),
              }
            }),
          )
          const pipelineList = buildPipelineRows(runtime)
          const runningTickets = runtime.executor.activeCount()
          const guardStats = getRuntimeGuardStats()
          const usageState = getModelUsageState()
          const totalCostCny = Object.values(usageState.byModelRole).reduce((s, m) => s + m.estimatedCostCny, 0)
          const lcmDag = getLcmDag()
          const learningsList = getLearnings()
          const progressCardsMap = getProgressCards()
          const pluginsList = buildPluginCatalog({
            disabledPlugins: getDisabledPlugins(),
            memoryCount: memoriesList.length,
            pinnedMemoryCount: memoriesList.filter(m => m.pinned).length,
            nodeCount: nodesList.filter(n => n.status === 'online').length,
            profileCount: activeModels.profilesState.config.profiles.length,
            assistantMessageCount: assistantMessages.length,
            pipelineCount: pipelineList.length,
            ticketCount: runningTickets,
            tokensSaved: guardStats.estimatedTokensSaved,
            totalCostCny,
            lcmNodeCount: lcmDag.nodes.length,
            learningCount: learningsList.length,
            personaStickerCount: activeStickers(getStickerRecords()).length,
            personaLearningCount: getPersonaLearnings().length,
            progressCardCount: Object.keys(progressCardsMap).length,
            ...(privateToolkitMod
              ? { extraPrivatePlugins: [privateToolkitMod.buildRHToolkitPluginDescriptor(isPluginEnabled('dsh-rhtoolkit'))] }
              : {}),
            sourcesEnabled: {
              panel: currentSettings.sources[PANEL_SOURCE]?.enabled !== false,
              feishu: currentSettings.sources.feishu?.enabled === true,
              github: currentSettings.sources.github?.enabled === true,
            },
          })
          sendJson(res, 200, {
            sessions: host.listSessions(),
            roleModels: {
              assistant: activeModels.assistant,
              eval: activeModels.eval,
              executor: activeModels.executor,
            },
            modelProfiles: activeModels.profilesState,
            deviceGroup: {
              identity: {
                deviceId: identity.deviceId,
                publicKeyB64: identity.publicKeyB64,
                deviceName: identity.deviceName,
                hostname: identity.hostname,
                ...(identity.tailscaleDnsName ? { tailscaleDnsName: identity.tailscaleDnsName } : {}),
                tailscaleIps: identity.tailscaleIps,
                lanIps: identity.lanIps,
                endpoints: identity.endpoints,
                tags: nodesList[0]!.tags,
              },
              ...(packet ? { groupId: packet.groupId, groupName: packet.groupName, members: groupMembers } : {}),
            },
            load: {
              running: runningTickets,
              maxWorkers: currentSettings.executor.maxWorkers,
            },
            nodes: nodesList,
            memories: memoriesList,
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
            plugins: pluginsList,
            assistantMessages,
            assistantLiveRun: summarizeSessionLiveRun(ASSISTANT_SESSION_ID) ?? null,
            assistantAmbient: getAmbientSnapshot(),
            assistantChatBackups: listAndPurgeAssistantChatBackups(stateDir, new Date(), getChatTrashOpts()),
            assistantContextConfig: getAssistantContextConfig(),
            clawfeedItems: runtime.store.get(KV.clawfeed.items) ?? [],
            progressCards: progressCardsMap,
            pendingQuestions: collectPendingQuestions(runtime),
            pipeline: pipelineList,
            serverBuild: {
              buildId: currentBuild.buildId,
              shortCommit: currentBuild.shortCommit,
              subject: currentBuild.subject,
              ...(stagedUpdate
                ? {
                    pendingUpdate: {
                      buildId: stagedUpdate.envelope.manifest.buildId,
                      shortCommit: stagedUpdate.envelope.manifest.shortCommit,
                      subject: stagedUpdate.envelope.manifest.subject,
                      status: stagedUpdate.status,
                    },
                  }
                : {}),
            },
          })
          return
        }

        // Answer a pending question from `Claw` (Personal Assistant), `Eval` (Orchestrator), or `Worker` (Ticket)
        if (req.method === 'POST' && sub === 'questions/answer') {
          const body = await readJsonBody(req, 512 * 1024)
          const answer = String(body.answer ?? body.text ?? '').trim()
          if (!answer) throw new Error('Answer text is required')
          const questionId = typeof body.id === 'string' ? body.id.trim() : undefined
          const role = typeof body.role === 'string' ? body.role.trim() : undefined
          const ticketId = typeof body.ticketId === 'string' && body.ticketId.trim() ? body.ticketId.trim() : undefined
          const at = new Date().toISOString()

          // 1. If answering a Claw Personal Assistant question
          const storedClawQs = runtime.store.get(KV.assistant.questions) ?? []
          const matchedClawQ = questionId ? storedClawQs.find(q => q.id === questionId) : undefined
          if (role === 'claw' || matchedClawQ) {
            if (questionId) {
              runtime.store.set(
                KV.assistant.questions,
                storedClawQs.filter(q => q.id !== questionId),
              )
            } else {
              runtime.store.set(KV.assistant.questions, [])
            }
            const msgId = `asst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
            const list = runtime.store.get(KV.assistant.messages) ?? []
            const userMsg: AssistantStoredMessage = {
              id: msgId,
              sender: 'operator',
              text: answer,
              content: [{ type: 'text', text: answer }],
              at,
            }
            list.push(userMsg)
            runtime.store.set(KV.assistant.messages, list)
            const sc = host.ctx.get('sessionController')
            if (sc) {
              await sc.create({ sessionId: ASSISTANT_SESSION_ID as never, workspaceId: process.cwd() as never })
              const resolved = await sc.resolveAgent(ASSISTANT_SESSION_ID as never)
              if ('agent' in resolved && resolved.agent) {
                resolved.agent.followup({
                  id: msgId,
                  role: 'user',
                  content: [{ type: 'text', text: `[message_id: ${msgId}]\n${answer}` }],
                  source: { kind: 'user' },
                } as never)
              }
            }
            sendJson(res, 200, {
              answered: true,
              pendingQuestions: collectPendingQuestions(runtime),
            })
            return
          }

          // 2. If answering an Engineering Ticket (`Worker`) or `Eval` on a panel thread
          const tk = ticketId ? runtime.store.tickets.get(ticketId) : undefined
          const panelFollow = tk?.follows?.find(f => f.thread.startsWith(`${PANEL_SOURCE}:`))
          const conversation =
            (typeof body.conversation === 'string' && body.conversation.trim()) ||
            (panelFollow ? panelFollow.thread.slice(`${PANEL_SOURCE}:`.length) : undefined) ||
            'main'
          const originTrigger = tk ? runtime.store.triggers.get(tk.origin.triggerId) : undefined
          const replyToMsgId =
            typeof originTrigger?.meta?.messageId === 'string' ? originTrigger.meta.messageId : undefined

          if (tk?.attention) {
            const copy = { ...tk }
            delete copy.attention
            runtime.store.tickets.save(copy)
          }

          const msgId = `ans-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const content = await storePanelContent(stateDir, [{ type: 'text', text: answer }])
          const trigger = panelTrigger({
            id: msgId,
            conversation,
            sender: 'operator',
            text: answer,
            at,
            addressed: 'direct',
            ...(replyToMsgId ? { replyTo: replyToMsgId } : {}),
            content,
          })
          runtime.receive(trigger)
          const listKey = KV.panel.messages(conversation)
          const existing = runtime.store.get(listKey) ?? []
          existing.push({
            id: msgId,
            conversation,
            sender: 'operator',
            text: answer,
            content,
            at,
            ...(replyToMsgId ? { replyTo: replyToMsgId } : {}),
          })
          runtime.store.set(listKey, existing)
          await runtime.pump()

          sendJson(res, 200, {
            answered: true,
            triggerId: trigger.id,
            pendingQuestions: collectPendingQuestions(runtime),
          })
          return
        }

        // Cross-node synchronization so the Web UI Personal Assistant (`个人助理`) acts as the canonical Single Source of Truth (`真实消息源`)
        if (req.method === 'POST' && sub === 'assistant/sync') {
          const body = await readJsonBody(req, 10 * 1024 * 1024)
          const mode = body.mode === 'replace' ? 'replace' : 'merge'
          const incomingMsgs = Array.isArray(body.messages) ? (body.messages as AssistantStoredMessage[]) : []
          if (body.contextConfig && typeof body.contextConfig === 'object') {
            runtime.store.set(KV.assistant.contextConfig, body.contextConfig as AssistantContextConfig)
          }
          if (mode === 'replace') {
            runtime.store.set(KV.assistant.messages, incomingMsgs)
            if (incomingMsgs.length === 0) {
              await host.clearSession(ASSISTANT_SESSION_ID)
            }
          } else if (incomingMsgs.length > 0) {
            const existing = runtime.store.get(KV.assistant.messages) ?? []
            const byId = new Map<string, AssistantStoredMessage>()
            for (const m of existing) byId.set(m.id, m)
            for (const m of incomingMsgs) {
              const prev = byId.get(m.id)
              if (!prev) {
                byId.set(m.id, m)
                continue
              }
              let mergedMeta = m.replyMeta ?? prev.replyMeta
              if (prev.replyMeta?.persistenceChanges?.length && m.replyMeta?.persistenceChanges?.length) {
                const rank = (s: PersistenceChangeRecord['status']): number =>
                  s === 'undone' ? 4 : s === 'approved' || s === 'rejected' ? 3 : 2
                const prevById = new Map(prev.replyMeta.persistenceChanges.map(c => [c.id, c]))
                mergedMeta = {
                  ...m.replyMeta,
                  persistenceChanges: m.replyMeta.persistenceChanges.map(c => {
                    const p = prevById.get(c.id)
                    return p && rank(p.status) > rank(c.status) ? p : c
                  }),
                }
              }
              byId.set(m.id, { ...prev, ...m, ...(mergedMeta ? { replyMeta: mergedMeta } : {}) })
            }
            const merged = [...byId.values()].sort((a, b) => a.at.localeCompare(b.at))
            runtime.store.set(KV.assistant.messages, merged)
          }
          repairStoredMemoryScopes()
          sendJson(res, 200, { ok: true })
          return
        }

        // Cross-node sync for Persona/Ambient (`dsh-assistant-persona`): resident addresses, persona
        // config & learnings live on every node, so the phone (hub node) and the desktop (workstation)
        // always show the same 常驻地址 no matter which node served the edit.
        if (req.method === 'POST' && sub === 'assistant/persona-sync') {
          const body = await readJsonBody(req, 2 * 1024 * 1024)
          const removedAddressIds = Array.isArray(body.removedAddressIds) ? body.removedAddressIds.filter((x: unknown) => typeof x === 'string') as string[] : []
          const removedLearningIds = Array.isArray(body.removedLearningIds) ? body.removedLearningIds.filter((x: unknown) => typeof x === 'string') as string[] : []
          if (body.personaConfig && typeof body.personaConfig === 'object') {
            setPersonaConfig(body.personaConfig as AssistantPersonaConfig, { sync: false })
          }
          if (Array.isArray(body.learnings)) {
            runtime.store.set(KV.persona.learnings, mergePersonaLearningsForSync(getPersonaLearnings(), body.learnings as PersonaLearningEntry[], removedLearningIds))
          }
          if (body.ambientConfig && typeof body.ambientConfig === 'object') {
            setAmbientConfig(
              mergeAmbientConfigForSync(getAmbientConfig(), normalizeAssistantAmbientConfig(body.ambientConfig), removedAddressIds),
              { sync: false },
            )
            void refreshAmbientCachesInBackground()
          }
          if (typeof body.amapApiKey === 'string') {
            runtime.store.set(KV.ambient.amap, { apiKey: body.amapApiKey.trim() })
          }
          // The data center is the single source of truth: whatever it just accepted is fanned
          // out to every other node's cache so all devices converge on the same state (deletion
          // tombstones are forwarded, or merged caches would resurrect the deleted entries).
          if (isLocalDataCenter()) {
            void broadcastPersonaAmbientStateToPeers({
              ...(removedAddressIds.length ? { removedAddressIds } : {}),
              ...(removedLearningIds.length ? { removedLearningIds } : {}),
              ...(typeof body.amapApiKey === 'string' ? { amapApiKey: body.amapApiKey.trim() } : {}),
            })
          }
          sendJson(res, 200, { ok: true })
          return
        }

        // Data-center read side of persona-sync: other nodes pull the authoritative state to reconcile.
        if (req.method === 'GET' && sub === 'assistant/persona-sync') {
          sendJson(res, 200, personaStatePayload())
          return
        }

        // Personal Assistant (`@rharness/plugin-claw-assistant`) endpoints & one-way verbatim handoff to Engineering
        if (req.method === 'GET' && sub === 'assistant/messages') {
          const raw = runtime.store.get(KV.assistant.messages) ?? []
          const refreshed = await Promise.all(
            raw.map(async m => {
              const enriched = enrichAssistantMessage(m)
              return {
                ...enriched,
                ...(enriched.content ? { content: await panelWireContent(enriched.content) } : {}),
              }
            }),
          )
          sendJson(res, 200, {
            messages: refreshed,
            liveRun: summarizeSessionLiveRun(ASSISTANT_SESSION_ID) ?? null,
            chatBackups: listAndPurgeAssistantChatBackups(stateDir, new Date(), getChatTrashOpts()),
            contextConfig: getAssistantContextConfig(),
          })
          return
        }

        if (req.method === 'POST' && sub === 'assistant/context') {
          const body = await readJsonBody(req, 128 * 1024)
          const current = getAssistantContextConfig()
          let next: AssistantContextConfig = { ...current }
          if (body.action === 'reset-window') {
            const nowIso = new Date().toISOString()
            const resets = [...(current.windowResets ?? []), nowIso]
            next = {
              ...current,
              contextResetAt: nowIso,
              windowResets: resets,
            }
          } else if (body.action === 'clear-reset') {
            const { contextResetAt: _removed, ...rest } = current
            next = rest
          } else {
            if (typeof body.recentMessagesLimit === 'number' && Number.isInteger(body.recentMessagesLimit) && body.recentMessagesLimit >= 0) {
              next.recentMessagesLimit = body.recentMessagesLimit
            }
            if (body.contextResetAt === null) {
              delete next.contextResetAt
            } else if (typeof body.contextResetAt === 'string' && body.contextResetAt.trim()) {
              next.contextResetAt = body.contextResetAt.trim()
            }
          }
          runtime.store.set(KV.assistant.contextConfig, next)
          void broadcastAssistantStateToPeers('replace')
          sendJson(res, 200, { contextConfig: next })
          return
        }

        if (req.method === 'POST' && sub === 'assistant/clear') {
          const currentCtx = getAssistantContextConfig()
          const nextCtx: AssistantContextConfig = {
            recentMessagesLimit: currentCtx.recentMessagesLimit,
          }
          const existing = runtime.store.get(KV.assistant.messages) ?? []
          const backup = archiveAssistantMessagesToBackupDir(stateDir, existing, 'clear-all', new Date(), getChatTrashOpts())
          runtime.store.set(KV.assistant.messages, [])
          runtime.store.set(KV.assistant.contextConfig, nextCtx)
          await host.clearSession(ASSISTANT_SESSION_ID)
          void broadcastAssistantStateToPeers('replace')
          sendJson(res, 200, {
            cleared: true,
            backup,
            messages: [],
            chatBackups: listAndPurgeAssistantChatBackups(stateDir, new Date(), getChatTrashOpts()),
            contextConfig: nextCtx,
          })
          return
        }

        if (req.method === 'POST' && sub.startsWith('assistant/backups/') && sub.endsWith('/restore')) {
          const backupId = decodeURIComponent(sub.slice('assistant/backups/'.length, -'/restore'.length)).trim()
          const currentList = runtime.store.get(KV.assistant.messages) ?? []
          const restored = restoreAssistantChatBackupFromDir(stateDir, backupId, currentList)
          runtime.store.set(KV.assistant.messages, restored.list)
          void broadcastAssistantStateToPeers('replace')
          const refreshed = await Promise.all(
            restored.list.map(async m => {
              const enriched = enrichAssistantMessage(m)
              return {
                ...enriched,
                ...(enriched.content ? { content: await panelWireContent(enriched.content) } : {}),
              }
            }),
          )
          sendJson(res, 200, {
            restoredCount: restored.restoredCount,
            messages: refreshed,
            chatBackups: restored.backups,
          })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('assistant/backups/')) {
          sendJson(res, 403, {
            error: '30天反悔保护期内禁止手动彻底删除对话备份文件（系统将在满30天后自动清理，期间可随时恢复）',
          })
          return
        }

        // Approve / reject / undo a persistent data change recorded on an Assistant reply bubble (optional `{ note }`)
        const persistenceActionMatch = /^assistant\/persistence-changes\/([^/]+)\/(approve|reject|undo)$/.exec(sub)
        if (req.method === 'POST' && persistenceActionMatch) {
          const changeId = decodeURIComponent(persistenceActionMatch[1]!).trim()
          const action = persistenceActionMatch[2] as 'approve' | 'reject' | 'undo'
          const body = await readJsonBody(req, 16 * 1024).catch(() => ({} as Record<string, unknown>))
          const note = typeof body.note === 'string' ? body.note : undefined
          const out = await applyPersistenceChangeAction(changeId, action, note)
          if (!out.ok) {
            sendJson(res, 400, { error: out.error ?? '操作失败' })
            return
          }
          sendJson(res, 200, { ok: true, acted: out.acted ?? [], replyText: out.replyText ?? '' })
          return
        }

        // Edit & resend ONLY the latest user message: deletes the original question + its reply(ies)
        // (archiving to the 30-day vault, pruning session memory, and rolling back any auto-applied
        // Tier-A changes from the discarded reply) and dispatches the edited question as a fresh turn.
        const editResendMatch = /^assistant\/messages\/([^/]+)\/edit-resend$/.exec(sub)
        if (req.method === 'POST' && editResendMatch) {
          const targetId = decodeURIComponent(editResendMatch[1]!).trim()
          const body = await readJsonBody(req, PANEL_MESSAGE_BODY_BYTES)
          const newText = String(body.text ?? '').trim()
          if (!newText) {
            sendJson(res, 400, { error: '编辑后的问题不能为空' })
            return
          }
          const existing = runtime.store.get(KV.assistant.messages) ?? []
          let latestUserIdx = -1
          for (let i = existing.length - 1; i >= 0; i--) {
            if (!existing[i]!.bot) { latestUserIdx = i; break }
          }
          if (latestUserIdx < 0 || existing[latestUserIdx]!.id !== targetId) {
            sendJson(res, 400, { error: '只能编辑最近一条你发出的消息' })
            return
          }
          const oldUserMsg = existing[latestUserIdx]!
          const discarded = existing.slice(latestUserIdx)
          // Roll back any Tier-A (`applied`) persistence changes created by the discarded reply turn
          for (const dm of discarded) {
            for (const ch of dm.replyMeta?.persistenceChanges ?? []) {
              if (ch.status === 'applied') {
                await applyPersistenceChangeAction(ch.id, 'undo', '编辑重发原问题自动回滚')
              }
            }
          }
          archiveAssistantMessagesToBackupDir(stateDir, discarded, 'single-delete', new Date(), getChatTrashOpts())
          const kept = (runtime.store.get(KV.assistant.messages) ?? []).slice(0, latestUserIdx)
          if (kept.length === 0) {
            await host.clearSession(ASSISTANT_SESSION_ID)
          } else {
            const discardedIds = new Set(discarded.map(m => m.id))
            const discardedTurns = new Set(discarded.map(m => m.replyMeta?.turn).filter((t): t is number => t !== undefined))
            const discardedBotTexts = new Set(discarded.filter(m => m.bot && m.text.trim()).map(m => m.text.trim()))
            host.pruneSessionEvents(ASSISTANT_SESSION_ID, ev => {
              const d = (ev.data ?? {}) as { id?: string; turn?: number; message?: { content?: { text?: string }[] } }
              if (ev.type === 'user/message' && d.id && discardedIds.has(d.id)) return true
              if (d.turn !== undefined && discardedTurns.has(d.turn)) return true
              if (ev.type === 'assistant/message') {
                const txt = (d.message?.content ?? []).map(p => p.text ?? '').join('').trim()
                if (txt && discardedBotTexts.has(txt)) return true
              }
              return false
            })
          }

          const preservedImages = (oldUserMsg.content ?? []).filter(c => c.type === 'image')
          const newContent = [{ type: 'text' as const, text: newText }, ...preservedImages]
          const msgId = `asst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
          const at = new Date().toISOString()
          const userMsg: AssistantStoredMessage = {
            id: msgId,
            sender: oldUserMsg.sender,
            text: newText,
            content: newContent,
            at,
          }
          const nextList = [...kept, userMsg]
          runtime.store.set(KV.assistant.messages, nextList)
          void broadcastAssistantStateToPeers('replace')

          autoLearnPersonaFromUserText(newText)
          if (isPluginEnabled('dsh-self-improving') && newText) {
            const corr = detectUserCorrectionFromMessage(newText, ASSISTANT_SESSION_ID)
            if (corr) {
              const rec = recordLearningEvent(getLearnings(), corr)
              setLearnings(rec.list)
            }
          }
          saveChatMemory({ id: msgId, at, text: newText })

          const sc = host.ctx.get('sessionController')
          if (sc) {
            await sc.create({ sessionId: ASSISTANT_SESSION_ID as never, workspaceId: process.cwd() as never })
            await sc.rename({ sessionId: ASSISTANT_SESSION_ID as never, title: 'Claw 个人助理' })
            const resolved = await sc.resolveAgent(ASSISTANT_SESSION_ID as never)
            if ('agent' in resolved && resolved.agent) {
              const agentContent: unknown[] = [{ type: 'text', text: `[message_id: ${msgId}]\n${newText}` }]
              for (const part of newContent) {
                if (part.type === 'image') {
                  agentContent.push({
                    type: 'image',
                    path: part.image.path,
                    mediaType: part.image.mediaType,
                    ...(part.image.name ? { name: part.image.name } : {}),
                  })
                }
              }
              resolved.agent.followup({
                id: msgId,
                role: 'user',
                content: agentContent,
                source: { kind: 'user' },
              } as never)
            }
          }

          const refreshed = await Promise.all(
            nextList.map(async m => {
              const enriched = enrichAssistantMessage(m)
              return {
                ...enriched,
                ...(enriched.content ? { content: await panelWireContent(enriched.content) } : {}),
              }
            }),
          )
          const wireContent = await panelWireContent(newContent)
          sendJson(res, 200, {
            edited: true,
            removedIds: discarded.map(m => m.id),
            message: { ...userMsg, content: wireContent },
            messages: refreshed,
            chatBackups: listAndPurgeAssistantChatBackups(stateDir, new Date(), getChatTrashOpts()),
          })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('assistant/messages/')) {
          const msgId = decodeURIComponent(sub.slice('assistant/messages/'.length)).trim()
          const existing = runtime.store.get(KV.assistant.messages) ?? []
          const target = existing.find(m => m.id === msgId)
          if (target) {
            archiveAssistantMessagesToBackupDir(stateDir, [target], 'single-delete', new Date(), getChatTrashOpts())
          }
          const nextList = existing.filter(m => m.id !== msgId)
          runtime.store.set(KV.assistant.messages, nextList)
          void broadcastAssistantStateToPeers('replace')
          if (nextList.length === 0) {
            await host.clearSession(ASSISTANT_SESSION_ID)
          } else if (target) {
            const targetTurn = target.replyMeta?.turn
            host.pruneSessionEvents(ASSISTANT_SESSION_ID, ev => {
              const d = (ev.data ?? {}) as { id?: string; turn?: number; message?: { content?: { text?: string }[] } }
              if (ev.type === 'user/message' && d.id === msgId) return true
              if (targetTurn !== undefined && d.turn === targetTurn) return true
              if (target.bot && ev.type === 'assistant/message') {
                const txt = (d.message?.content ?? []).map(p => p.text ?? '').join('').trim()
                if (txt && (txt === target.text || target.text.endsWith(txt))) return true
              }
              return false
            })
          }
          const refreshed = await Promise.all(
            nextList.map(async m => {
              const enriched = enrichAssistantMessage(m)
              return {
                ...enriched,
                ...(enriched.content ? { content: await panelWireContent(enriched.content) } : {}),
              }
            }),
          )
          sendJson(res, 200, {
            deleted: Boolean(target),
            messages: refreshed,
            chatBackups: listAndPurgeAssistantChatBackups(stateDir, new Date(), getChatTrashOpts()),
          })
          return
        }

        if (req.method === 'POST' && sub === 'assistant/btw') {
          const body = await readJsonBody(req, 256 * 1024)
          const question = String(body.question ?? body.text ?? '').trim()
          if (!question) throw new Error('Side question is required')
          const answer = await runEphemeralBtwSideQuestion(question)
          sendJson(res, 200, { ok: true, question, answer, at: new Date().toISOString() })
          return
        }

        if (req.method === 'GET' && sub === 'browser/status') {
          const status = await inspectLocalBrowserBridge()
          sendJson(res, 200, status)
          return
        }

        if (req.method === 'POST' && sub === 'assistant/messages') {
          const body = await readJsonBody(req, PANEL_MESSAGE_BODY_BYTES)
          const parsed = panelContent(body)
          const text = parsed.text
          const parsedBtw = parseBtwSideQuestion(text)
          if (parsedBtw.isBtw && isPluginEnabled('dsh-self-improving')) {
            const answer = await runEphemeralBtwSideQuestion(parsedBtw.question)
            sendJson(res, 200, {
              ephemeralBtw: true,
              question: parsedBtw.question,
              answer,
              at: new Date().toISOString(),
            })
            return
          }
          const content = await storePanelContent(stateDir, parsed.content)
          const msgId = `asst-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
          const at = new Date().toISOString()

          // Deterministic quick commands (`同意` / `拒绝` / `撤回 [#id]`) also work in Web chat without LLM latency
          if (!content.some(c => c.type === 'image')) {
            const quickReply = await tryHandlePersistenceQuickCommand(text)
            if (quickReply) {
              const latestList = runtime.store.get(KV.assistant.messages) ?? []
              const userQuickMsg: AssistantStoredMessage = { id: msgId, sender: 'operator', text, content, at }
              const botQuickMsg: AssistantStoredMessage = {
                id: `asst-reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                sender: 'claw-assistant',
                bot: true,
                text: quickReply,
                at: new Date().toISOString(),
              }
              latestList.push(userQuickMsg, botQuickMsg)
              runtime.store.set(KV.assistant.messages, latestList)
              void broadcastAssistantStateToPeers('merge')
              sendJson(res, 200, { sent: true, id: msgId, quickCommand: true })
              return
            }
          }

          const list = runtime.store.get(KV.assistant.messages) ?? []
          const userMsg: AssistantStoredMessage = {
            id: msgId,
            sender: 'operator',
            text,
            content,
            at,
          }
          list.push(userMsg)
          runtime.store.set(KV.assistant.messages, list)
          void broadcastAssistantStateToPeers('merge')
          autoLearnPersonaFromUserText(text)

          if (isPluginEnabled('dsh-self-improving') && text.trim()) {
            const corr = detectUserCorrectionFromMessage(text, ASSISTANT_SESSION_ID)
            if (corr) {
              const rec = recordLearningEvent(getLearnings(), corr)
              setLearnings(rec.list)
            }
          }

          // High-SNR automatic extraction of explicit preferences, dated reminders, or asset facts from user speech
          saveChatMemory({ id: msgId, at, text })

          // Ensure the Personal Assistant session exists and deliver the user turn (including any attached images)
          const sc = host.ctx.get('sessionController')
          if (sc) {
            await sc.create({ sessionId: ASSISTANT_SESSION_ID as never, workspaceId: process.cwd() as never })
            await sc.rename({ sessionId: ASSISTANT_SESSION_ID as never, title: 'Claw 个人助理' })
          }

          if (body.forwardToEngineering === true) {
            const handoff = await forwardAssistantMessageToEngineering(runtime, {
              originalMessageId: msgId,
              originalText: text,
              ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
              ...(typeof body.contextNote === 'string' ? { contextNote: body.contextNote } : {}),
            })
            const wireContent = content ? await panelWireContent(content) : undefined
            sendJson(res, 200, {
              message: { ...userMsg, ...(wireContent ? { content: wireContent } : {}), handoff },
              handoff,
            })
            return
          }

          if (sc) {
            const resolved = await sc.resolveAgent(ASSISTANT_SESSION_ID as never)
            if ('agent' in resolved && resolved.agent) {
              const agentContent: unknown[] = [{ type: 'text', text: `[message_id: ${msgId}]\n${text}` }]
              for (const part of content) {
                if (part.type === 'image') {
                  agentContent.push({
                    type: 'image',
                    path: part.image.path,
                    mediaType: part.image.mediaType,
                    ...(part.image.name ? { name: part.image.name } : {}),
                  })
                }
              }
              resolved.agent.followup({
                id: msgId,
                role: 'user',
                content: agentContent,
                source: { kind: 'user' },
              } as never)
            }
          }
          const wireContent = content ? await panelWireContent(content) : undefined
          sendJson(res, 200, { message: { ...userMsg, ...(wireContent ? { content: wireContent } : {}) } })
          return
        }

        if (req.method === 'POST' && sub === 'assistant/forward') {
          const body = await readJsonBody(req, 1024 * 1024)
          const originalMessageId = typeof body.originalMessageId === 'string' ? body.originalMessageId.trim() : undefined
          const storedList = runtime.store.get(KV.assistant.messages) ?? []
          const foundMsg = originalMessageId ? storedList.find(m => m.id === originalMessageId) : undefined
          const originalText = String(body.originalText ?? foundMsg?.text ?? '').trim()
          const handoff = await forwardAssistantMessageToEngineering(runtime, {
            ...(originalMessageId ? { originalMessageId } : {}),
            ...(originalText ? { originalText } : {}),
            ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
            ...(typeof body.contextNote === 'string' ? { contextNote: body.contextNote } : {}),
          })
          const refreshed = await Promise.all(
            (runtime.store.get(KV.assistant.messages) ?? []).map(async m => ({
              ...m,
              ...(m.handoff ? { handoff: resolveHandoffStatus(runtime, m.handoff) } : {}),
              ...(m.content ? { content: await panelWireContent(m.content) } : {}),
            })),
          )
          sendJson(res, 200, { handoff, messages: refreshed })
          return
        }

        if (req.method === 'POST' && sub === 'assistant/eval-decision') {
          const body = await readJsonBody(req, 512 * 1024)
          const triggerId = String(body.triggerId ?? '').trim()
          const decision = String(body.decision ?? 'accept').trim()
          if (!triggerId) throw new Error('triggerId is required')
          if (decision === 'ignore') {
            const reason = String(body.reason ?? '不属于明确的工程实现需求，建议留在个人助理窗口处理').trim()
            await host.executeSessionTool(runtime.masterId, 'orchestrator_route', {
              decisions: [{
                kind: 'ignore',
                trigger_id: triggerId,
                reason,
              }],
            })
          } else {
            const title = String(body.title ?? '个人助理转交需求').trim().slice(0, 120)
            const words = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 3)
            const worktreeName = ['handoff', ...words].join('-').slice(0, 28).replace(/-+$/, '') || 'handoff-task'
            await host.executeSessionTool(runtime.masterId, 'orchestrator_route', {
              decisions: [{
                kind: 'accept',
                trigger_id: triggerId,
                title,
                worktree_name: worktreeName,
                acknowledgement: `工程已接单：${title.slice(0, 40)}`,
              }],
            })
          }
          await runtime.pump()
          const refreshed = await Promise.all(
            (runtime.store.get(KV.assistant.messages) ?? []).map(async m => ({
              ...m,
              ...(m.handoff ? { handoff: resolveHandoffStatus(runtime, m.handoff) } : {}),
              ...(m.content ? { content: await panelWireContent(m.content) } : {}),
            })),
          )
          sendJson(res, 200, { messages: refreshed })
          return
        }

        // ---- Personal Assistant Persona / Stickers / Learning / Ambient endpoints (`dsh-assistant-persona`) ----
        if (sub === 'assistant/persona-state' || sub.startsWith('assistant/stickers') || sub.startsWith('assistant/persona') || sub.startsWith('assistant/ambient') || sub.startsWith('assistant/navigation')) {
          if (!isPluginEnabled('dsh-assistant-persona')) { sendJson(res, 404, { error: 'Assistant Persona & Ambient plugin is disabled' }); return }
          const personaStatePayload = () => ({
            config: getPersonaConfig(),
            presets: PERSONA_PRESETS,
            learnings: getPersonaLearnings(),
            stickers: activeStickers(getStickerRecords()).map(s => ({ ...s, feishuImageKey: undefined })),
            stickerTrash: trashedStickers(getStickerRecords()).map(s => ({ ...s, feishuImageKey: undefined, purgeAt: stickerTrashPurgeAt(s, getBackupCfg().stickerTrash.retentionHours) })),
            ...(stickerSyncError ? { stickerSyncError } : {}),
            amapConfigured: Boolean(getAmapApiKey()),
            ambientConfig: getAmbientConfig(),
            ambient: getAmbientSnapshot(),
            news: getNewsBriefPayload(),
            sync: {
              dataCenter: isLocalDataCenter(),
              ...(isLocalDataCenter() ? {} : { dataCenterName: findDataCenterPeer()?.name ?? null }),
              dirty: Boolean(getPersonaSyncMeta().dirty),
              ...(getPersonaSyncMeta().lastDataCenterSyncAt ? { lastDataCenterSyncAt: getPersonaSyncMeta().lastDataCenterSyncAt } : {}),
            },
          })
          const getNewsBriefPayload = () => {
            const cache = getNewsCache()
            return cache ? { fetchedAt: cache.fetchedAt, stale: !isNewsCacheFresh(cache), items: cache.items.slice(0, 30) } : { items: [] as NewsCache['items'], stale: true }
          }
          if (req.method === 'GET' && sub === 'assistant/persona-state') {
            void refreshAmbientCachesInBackground()
            sendJson(res, 200, personaStatePayload())
            return
          }
          if (req.method === 'PUT' && sub === 'assistant/persona/config') {
            const body = await readJsonBody(req, 256 * 1024)
            const next = normalizeAssistantPersonaConfig({ ...getPersonaConfig(), ...(body.config ?? body) })
            setPersonaConfig(next)
            sendJson(res, 200, { config: next })
            return
          }
          if (req.method === 'POST' && sub === 'assistant/persona/learnings') {
            const body = await readJsonBody(req, 64 * 1024)
            const saved = savePersonaLearning(getPersonaLearnings(), {
              content: String(body.content ?? ''),
              ...(body.kind === 'style' || body.kind === 'address' || body.kind === 'preference' || body.kind === 'rapport' || body.kind === 'boundary' ? { kind: body.kind } : {}),
              source: 'user',
            })
            setPersonaLearnings(saved.list)
            sendJson(res, 200, { entry: saved.entry, learnings: saved.list })
            return
          }
          const learningIdMatch = /^assistant\/persona\/learnings\/([^/]+)$/.exec(sub)
          if (learningIdMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
            const id = decodeURIComponent(learningIdMatch[1]!)
            const all = getPersonaLearnings()
            if (req.method === 'DELETE') {
              const next = all.filter(e => e.id !== id)
              setPersonaLearnings(next)
              sendJson(res, 200, { deleted: next.length !== all.length, learnings: next })
              return
            }
            const body = await readJsonBody(req, 64 * 1024)
            const next = all.map(e => e.id === id ? {
              ...e,
              ...(typeof body.content === 'string' && body.content.trim() ? { content: body.content.trim().slice(0, 240) } : {}),
              ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
              ...(body.kind === 'style' || body.kind === 'address' || body.kind === 'preference' || body.kind === 'rapport' || body.kind === 'boundary' ? { kind: body.kind as PersonaLearningEntry['kind'] } : {}),
              updatedAt: new Date().toISOString(),
            } : e)
            setPersonaLearnings(next)
            sendJson(res, 200, { learnings: next })
            return
          }
          if (req.method === 'GET' && sub === 'assistant/stickers') {
            const all = getStickerRecords()
            sendJson(res, 200, { stickers: activeStickers(all), stickerTrash: trashedStickers(all) })
            return
          }
          const stickerRestoreMatch = /^assistant\/stickers\/([^/]+)\/restore$/.exec(sub)
          if (req.method === 'POST' && stickerRestoreMatch) {
            const restored = restoreStickerRecord(getStickerRecords(), decodeURIComponent(stickerRestoreMatch[1]!))
            if (!restored.entry) { sendJson(res, 404, { error: 'Trashed sticker not found (trash keeps stickers for 1 day only)' }); return }
            setStickerRecords(restored.list)
            sendJson(res, 200, { sticker: restored.entry, stickers: activeStickers(restored.list), stickerTrash: trashedStickers(restored.list) })
            return
          }
          const stickerPermanentMatch = /^assistant\/stickers\/([^/]+)\/permanent$/.exec(sub)
          if (req.method === 'DELETE' && stickerPermanentMatch) {
            const all = getStickerRecords()
            const target = all.find(s => s.id === decodeURIComponent(stickerPermanentMatch[1]!))
            if (!target) { sendJson(res, 404, { error: 'Sticker not found' }); return }
            deleteStickerFile(target)
            const next = all.filter(s => s.id !== target.id)
            setStickerRecords(next)
            sendJson(res, 200, { deleted: true, permanent: true, stickers: activeStickers(next), stickerTrash: trashedStickers(next) })
            return
          }
          if (req.method === 'POST' && sub === 'assistant/stickers') {
            const body = await readJsonBody(req, 12 * 1024 * 1024)
            const saved = saveStickerFromBase64(getStickerRecords(), {
              dataBase64: String(body.dataBase64 ?? body.data ?? ''),
              name: String(body.name ?? '未命名表情'),
              ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
              ...(typeof body.emotion === 'string' ? { emotion: body.emotion } : {}),
              source: 'upload',
            })
            setStickerRecords(saved.list)
            sendJson(res, 200, { sticker: saved.entry, stickers: activeStickers(saved.list), stickerTrash: trashedStickers(saved.list) })
            return
          }
          if (req.method === 'POST' && sub === 'assistant/stickers/from-message') {
            const body = await readJsonBody(req, 64 * 1024)
            const name = String(body.name ?? '').trim()
            if (!name) throw new Error('Sticker name is required')
            const msgs = runtime.store.get(KV.assistant.messages) ?? []
            const messageId = typeof body.messageId === 'string' ? body.messageId : undefined
            const imageIndex = typeof body.imageIndex === 'number' ? body.imageIndex : 0
            const candidates = messageId ? msgs.filter(m => m.id === messageId) : [...msgs].reverse().filter(m => !m.bot)
            let saved: ReturnType<typeof saveStickerFromBuffer> | undefined
            for (const msg of candidates) {
              const images = (msg.content ?? []).filter(p => p.type === 'image')
              const part = images[imageIndex]
              if (!part || part.type !== 'image') continue
              const bytes = await readPanelImage(part.image).catch(() => undefined)
              if (!bytes) continue
              saved = saveStickerFromBuffer(getStickerRecords(), { data: bytes, name, ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}), ...(typeof body.emotion === 'string' ? { emotion: body.emotion } : {}), source: 'chat' })
              break
            }
            if (!saved) { sendJson(res, 404, { error: 'No usable image found in the referenced message' }); return }
            setStickerRecords(saved.list)
            sendJson(res, 200, { sticker: saved.entry, stickers: activeStickers(saved.list), stickerTrash: trashedStickers(saved.list) })
            return
          }
          const stickerContentMatch = /^assistant\/stickers\/([^/]+)\/content$/.exec(sub)
          if (req.method === 'GET' && stickerContentMatch) {
            const rec = getStickerRecords().find(s => s.id === decodeURIComponent(stickerContentMatch[1]!))
            const bytes = rec ? readStickerFile(rec) : undefined
            if (!rec || !bytes) { sendJson(res, 404, { error: 'Sticker not found' }); return }
            res.writeHead(200, { 'content-type': rec.mediaType, 'content-length': String(bytes.length), 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' })
            res.end(bytes)
            return
          }
          const stickerIdMatch = /^assistant\/stickers\/([^/]+)$/.exec(sub)
          if (stickerIdMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
            const id = decodeURIComponent(stickerIdMatch[1]!)
            const all = getStickerRecords()
            const target = all.find(s => s.id === id)
            if (!target) { sendJson(res, 404, { error: 'Sticker not found' }); return }
            if (req.method === 'DELETE') {
              // Soft-delete into the 1-day trash (restorable); permanent removal only via /permanent or after 24h.
              const trashed = trashStickerRecord(all, id)
              setStickerRecords(trashed.list)
              sendJson(res, 200, { deleted: true, trashed: true, purgeAt: trashed.entry ? stickerTrashPurgeAt(trashed.entry, getBackupCfg().stickerTrash.retentionHours) : undefined, stickers: activeStickers(trashed.list), stickerTrash: trashedStickers(trashed.list) })
              return
            }
            const body = await readJsonBody(req, 64 * 1024)
            const updated: StickerRecord = {
              ...target,
              ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim().slice(0, 40) } : {}),
              ...(Array.isArray(body.tags) ? { tags: [...new Set(body.tags.map((t: unknown) => String(t).trim()).filter(Boolean))].slice(0, 8) } : {}),
              ...(typeof body.emotion === 'string' ? { emotion: body.emotion.trim().slice(0, 20) || undefined } : {}),
              updatedAt: new Date().toISOString(),
            }
            const next = all.map(s => (s.id === id ? updated : s))
            setStickerRecords(next)
            sendJson(res, 200, { sticker: updated, stickers: next })
            return
          }
          if (req.method === 'GET' && sub === 'assistant/ambient') {
            void refreshAmbientCachesInBackground()
            sendJson(res, 200, { config: getAmbientConfig(), ambient: getAmbientSnapshot(), news: getNewsBriefPayload() })
            return
          }
          if (req.method === 'GET' && sub === 'assistant/ambient/geocode') {
            const q = String(url.searchParams.get('q') ?? '').trim()
            if (!q) { sendJson(res, 400, { error: 'Missing q (city name or detailed address)' }); return }
            // With an Amap key, place (POI) candidates come first — they carry door-level
            // coordinates for companies/campuses that plain city geocoding cannot resolve.
            const amapKey = getAmapApiKey()
            let candidates: unknown[] = []
            if (amapKey) {
              const places = await searchPlacesWithAmap(q, { apiKey: amapKey }).catch(() => [])
              candidates = places.map(p => ({
                name: p.name,
                ...(p.address ? { address: p.address } : {}),
                ...(p.district ? { admin1: p.district } : {}),
                ...(p.cityName ? { cityName: p.cityName } : {}),
                country: '中国',
                latitude: p.latitude,
                longitude: p.longitude,
                timezone: 'Asia/Shanghai',
                matchedQuery: 'poi',
              }))
            }
            if (!candidates.length) candidates = await searchCityCandidates(q)
            sendJson(res, 200, { query: q, candidates })
            return
          }
          if (req.method === 'PUT' && sub === 'assistant/ambient/config') {
            const body = await readJsonBody(req, 64 * 1024) as { config?: Record<string, unknown>; city?: unknown; homeCity?: Record<string, unknown> }
            const cfgBody = (body.config ?? body) as Record<string, unknown>
            const current = getAmbientConfig()
            let next = normalizeAssistantAmbientConfig({ ...current, ...cfgBody, homeCity: { ...current.homeCity, ...((cfgBody.homeCity as Record<string, unknown> | undefined) ?? {}) } })
            const requestedCity = typeof cfgBody.city === 'string' ? cfgBody.city : typeof body.city === 'string' ? body.city : undefined
            if (requestedCity && requestedCity.trim() && requestedCity.trim() !== next.homeCity.name) {
              const geo = await geocodeCity(requestedCity.trim())
              if (!geo) { sendJson(res, 404, { error: `没有找到与「${requestedCity}」匹配的城市，请换个更短的地名（如只填城市或区县名）再搜索，从候选列表里点选。` }); return }
              next = normalizeAssistantAmbientConfig({ ...next, homeCity: geo })
            }
            setAmbientConfig(next)
            let weatherError: string | undefined
            if (next.weatherEnabled) {
              try { setWeatherCache(await fetchWeatherForCity(next.homeCity)) } catch (err) { weatherError = err instanceof Error ? err.message : String(err) }
            }
            sendJson(res, 200, { config: next, ambient: getAmbientSnapshot(), ...(weatherError ? { weatherError } : {}) })
            return
          }
          if ((req.method === 'PUT' || req.method === 'DELETE') && sub === 'assistant/ambient/amap-key') {
            if (req.method === 'DELETE') {
              if (runtime) runtime.store.set(KV.ambient.amap, { apiKey: '' })
              syncPersonaAfterMutation({ amapApiKey: '' })
              sendJson(res, 200, { amapConfigured: Boolean(process.env.RHARNESS_AMAP_KEY?.trim()) })
              return
            }
            const body = await readJsonBody(req, 16 * 1024) as { apiKey?: unknown }
            const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
            if (!apiKey) { sendJson(res, 400, { error: 'apiKey is required' }); return }
            if (runtime) runtime.store.set(KV.ambient.amap, { apiKey })
            syncPersonaAfterMutation()
            sendJson(res, 200, { amapConfigured: true })
            return
          }
          if (req.method === 'GET' && sub === 'assistant/navigation/route') {
            const from = String(url.searchParams.get('from') ?? '').trim() || undefined
            const to = String(url.searchParams.get('to') ?? '').trim()
            const modeParam = String(url.searchParams.get('mode') ?? 'driving')
            const mode = modeParam === 'transit' || modeParam === 'bicycling' || modeParam === 'walking' ? modeParam : 'driving'
            if (!to) { sendJson(res, 400, { error: 'Missing to (destination)' }); return }
            const toLabel = String(url.searchParams.get('toLabel') ?? '').trim() || undefined
            const result = await planNavigation({
              ...(from ? { fromText: from } : {}),
              toText: to,
              ...(toLabel ? { toLabel } : {}),
              mode,
              addresses: getAmbientConfig().residentAddresses,
              ...(getAmapApiKey() ? { amapKey: getAmapApiKey()! } : {}),
            })
            sendJson(res, 200, result)
            return
          }
          if (req.method === 'POST' && sub === 'assistant/ambient/refresh') {
            const cfg = getAmbientConfig()
            const errors: string[] = []
            if (cfg.weatherEnabled) { try { setWeatherCache(await fetchWeatherForCity(cfg.homeCity)) } catch (err) { errors.push(err instanceof Error ? err.message : String(err)) } }
            if (cfg.newsEnabled) { try { setNewsCache(await fetchAllNews()) } catch (err) { errors.push(err instanceof Error ? err.message : String(err)) } }
            sendJson(res, 200, { config: cfg, ambient: getAmbientSnapshot(), news: getNewsBriefPayload(), ...(errors.length ? { errors } : {}) })
            return
          }
          if (req.method === 'GET' && sub === 'assistant/ambient/news') {
            const topic = url.searchParams.get('topic') ?? undefined
            if (!isNewsCacheFresh(getNewsCache())) void refreshAmbientCachesInBackground()
            const cache = getNewsCache()
            const items = cache ? (topic && topic !== '综合' ? cache.items.filter(i => i.topic === topic || i.topic === '综合') : cache.items).slice(0, 12) : []
            sendJson(res, 200, { fetchedAt: cache?.fetchedAt, topic: topic ?? '综合', items })
            return
          }
          sendJson(res, 404, { error: 'Unknown persona/ambient endpoint' })
          return
        }

        // First-Class Memory Plugin & Plugin Manager endpoints
        if (req.method === 'GET' && sub === 'memories') {
          const q = url.searchParams.get('q') ?? undefined
          const category = url.searchParams.get('category') ?? undefined
          const pinned = url.searchParams.get('pinned') === 'true'
          sendJson(res, 200, {
            memories: searchMemories(getMemoryEntries(), q, category, pinned),
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
            upcomingMilestones: getUpcomingMilestones(getMemoryEntries(), { withinDays: 60 }),
          })
          return
        }

        if (req.method === 'POST' && sub === 'memories/sync') {
          const body = await readJsonBody(req, 5 * 1024 * 1024)
          const mode = body.mode === 'replace' ? 'replace' : 'merge'
          const deleted = { ...(runtime.store.get(KV.memory.deletions) ?? {}) }
          const replicated = Boolean(body.deletions && typeof body.deletions === 'object' && !Array.isArray(body.deletions))
          if (replicated) {
            for (const [id, at] of Object.entries(body.deletions as Record<string, unknown>)) {
              if (/^[\w-]{1,160}$/.test(id) && typeof at === 'string' && Number.isFinite(Date.parse(at)) && (!Object.hasOwn(deleted, id) || deleted[id]! < at)) deleted[id] = at
            }
            runtime.store.set(KV.memory.deletions, deleted)
          }
          const survives = (m: MemoryEntry) => m.scope === 'device' || !Object.hasOwn(deleted, m.id) || m.updatedAt > deleted[m.id]!
          const incoming = normalizeMemoryScopes((Array.isArray(body.memories) ? (body.memories as MemoryEntry[]) : []).filter(m => m.scope !== 'device' && survives(m)))
          if (mode === 'replace' && !replicated) {
            setMemoryEntries([...getMemoryEntries().filter(m => m.scope === 'device'), ...incoming], 'none')
          } else if (incoming.length > 0 || replicated) {
            const current = getMemoryEntries().filter(survives)
            const byKey = new Map<string, MemoryEntry>()
            for (const m of current) byKey.set(m.id, m)
            for (const m of incoming) {
              // Match either by id or by normalized title
              const dupTitleEntry = [...byKey.values()].find(
                e => e.id !== m.id && (e.scope ?? 'shared') === (m.scope ?? 'shared') && (e.scopeKey ?? '') === (m.scopeKey ?? '') && e.title.trim().toLowerCase() === m.title.trim().toLowerCase(),
              )
              if (dupTitleEntry) {
                const winner = m.updatedAt >= dupTitleEntry.updatedAt ? m : dupTitleEntry
                byKey.delete(dupTitleEntry.id)
                byKey.set(winner.id, winner)
              } else {
                const prev = byKey.get(m.id)
                byKey.set(m.id, prev && (prev.updatedAt > m.updatedAt || (prev.updatedAt === m.updatedAt && prev.scope && !m.scope)) ? prev : m)
              }
            }
            const merged = [...byKey.values()].sort((a, b) => {
              if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
              return b.updatedAt.localeCompare(a.updatedAt)
            })
            setMemoryEntries(merged, 'none')
          }
          sendJson(res, 200, { ok: true })
          return
        }

        if (req.method === 'GET' && sub === 'memories/milestones') {
          const withinDays = Number(url.searchParams.get('withinDays') ?? '35')
          const onlyCheckpoints = url.searchParams.get('checkpointsOnly') === '1'
          const items = getUpcomingMilestones(getMemoryEntries(), {
            withinDays: Number.isFinite(withinDays) ? withinDays : 35,
            onlyCheckpointMatches: onlyCheckpoints,
          })
          sendJson(res, 200, {
            ok: true,
            items,
          })
          return
        }

        if (req.method === 'POST' && sub === 'memories/consolidate') {
          const allMsgs = (runtime.store.get(KV.assistant.messages) ?? []).map(m => ({
            id: m.id,
            sender: m.sender,
            ...(m.bot ? { bot: true } : {}),
            text: m.text,
            at: m.at,
          }))
          const result = consolidateMemories(
            getMemoryEntries(),
            allMsgs,
            removed => { archiveMemoriesToBackupDir(stateDir, removed, 'single-delete', new Date(), getMemoryTrashOpts()) },
          )
          setMemoryEntries(result.list)
          sendJson(res, 200, {
            consolidated: true,
            extractedCount: result.extractedCount,
            mergedCount: result.mergedCount,
            purgedNoiseCount: result.purgedNoiseCount,
            extractedEntries: result.extractedEntries,
            memories: result.list,
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
          })
          return
        }

        // Dual-Instance SiYuan Knowledge Base endpoints (`siyuan` = family shared, `siyuan-rh` = owner private)
        if (req.method === 'GET' && sub === 'siyuan/notebooks') {
          const instance = url.searchParams.get('instance') ?? 'all'
          const out = await executePersonalSkillWithRemoteFallback(
            'siyuan_notebooks',
            { instance },
            getRegisteredNodes,
          )
          sendJson(res, 200, out)
          return
        }

        if (req.method === 'GET' && sub === 'siyuan/search') {
          const q = String(url.searchParams.get('q') ?? '').trim()
          const instance = url.searchParams.get('instance') ?? 'all'
          if (!q) {
            sendJson(res, 200, { ok: true, query: '', count: 0, items: [] })
            return
          }
          const out = await executePersonalSkillWithRemoteFallback(
            'siyuan_search',
            { query: q, instance, limit: 30 },
            getRegisteredNodes,
          )
          sendJson(res, 200, out)
          return
        }

        if (req.method === 'GET' && sub === 'personal-notices') {
          const pack = loadPrivatePack()?.manifest
          const legacy = async () => {
            if (!pack?.enablePersonalSkillsPlugin || !isPluginEnabled('dsh-personal-skills')) return {items:[]}
            const cred = loadStandaloneFeishuCredentials()
            if (cred?.dmChatId) return readPersonalNotices(cred)
            if (url.searchParams.get('localOnly') === '1') throw new Error('Feishu owner DM unavailable')
            return readPeerPersonalNotices(pack.personalPaths?.peerFallbackEndpoints ?? [])
          }
          if (url.searchParams.get('localOnly') === '1') { sendJson(res,200,await legacy()); return }
          const [feed] = await Promise.all([legacy().catch(() => undefined), storage.syncEvents()])
          const names = new Map(storage.nodes().map(n => [n.id,n.name]))
          const central = centralizedDiscovery()
          const native = events().list().filter(e=>!central || e.type!=='discovery.news').map(e => ({...e,originName:names.get(e.origin)}))
          const discoveries = central ? await discovery.invoke('discovery.notices',{}).catch(()=>[]) as AssistantEvent[] : discoveryNotices()
          const items = [...native, ...discoveries, ...(feed?.items ?? [])].sort((a,b) => b.at.localeCompare(a.at)).slice(0,50)
          sendJson(res,200,{items,partial:!feed})
          return
        }

        // Native ClawFeed notification ingress (`POST /orchestrator/standalone/clawfeed/ingest`), replacing `openclaw --profile <user> agent` CLI
        if (req.method === 'POST' && sub === 'clawfeed/ingest') {
          if (!isPluginEnabled('dsh-clawfeed')) {
            sendJson(res, 200, { ok: true, pausedByPlugin: true })
            return
          }
          const body = await readJsonBody(req, 512 * 1024)
          const tag = String(body.tag ?? '普通').trim()
          const text = String(body.message ?? body.text ?? '').trim()
          const sender = String(body.user ?? body.profile ?? 'clawfeed').trim()
          if (!text) throw new Error('Notification message is required')
          const at = new Date().toISOString()
          const feedId = `feed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
          const cfConfig = runtime.store.get(KV.plugins.config('dsh-clawfeed')) ?? {}
          const maxRetained = Math.max(20, Math.min(1000, Number(cfConfig.maxRetained ?? 200)))
          const storedFeed = runtime.store.get(KV.clawfeed.items) ?? []
          storedFeed.unshift({
            id: feedId,
            user: sender,
            tag,
            message: text,
            at,
          })
          runtime.store.set(KV.clawfeed.items, storedFeed.slice(0, maxRetained))
          void broadcastClawFeedStateToPeers('merge')

          // Keep mobile notifications in their own dedicated ClawFeed view; never mix them into Personal Assistant chat history
          if (cfConfig.forwardOtpToFeishuDm === true && tag === '验证码') {
            void sendFeishuDirectMessage(`📱 手机验证码通知：${text}`).catch(() => {})
          }
          sendJson(res, 200, { ok: true, id: feedId, tag, recorded: true })
          return
        }

        if (req.method === 'GET' && sub === 'clawfeed') {
          sendJson(res, 200, {
            items: runtime.store.get(KV.clawfeed.items) ?? [],
          })
          return
        }

        if (req.method === 'POST' && sub === 'clawfeed/sync') {
          const body = await readJsonBody(req, 5 * 1024 * 1024)
          const mode = body.mode === 'replace' ? 'replace' : 'merge'
          const incoming = Array.isArray(body.items) ? (body.items as { id: string; user: string; tag: string; message: string; at: string }[]) : []
          if (mode === 'replace') {
            runtime.store.set(KV.clawfeed.items, incoming)
          } else if (incoming.length > 0) {
            const existing = runtime.store.get(KV.clawfeed.items) ?? []
            const byId = new Map<string, typeof incoming[0]>()
            for (const item of existing) byId.set(item.id, item)
            for (const item of incoming) byId.set(item.id, item)
            const merged = [...byId.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 500)
            runtime.store.set(KV.clawfeed.items, merged)
          }
          sendJson(res, 200, { ok: true })
          return
        }

        if (req.method === 'POST' && sub === 'clawfeed/clear') {
          runtime.store.set(KV.clawfeed.items, [])
          void broadcastClawFeedStateToPeers('replace')
          sendJson(res, 200, { ok: true, items: [] })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('clawfeed/')) {
          const itemId = decodeURIComponent(sub.slice('clawfeed/'.length)).trim()
          const existing = runtime.store.get(KV.clawfeed.items) ?? []
          const next = existing.filter(i => i.id !== itemId)
          runtime.store.set(KV.clawfeed.items, next)
          void broadcastClawFeedStateToPeers('replace')
          sendJson(res, 200, { ok: true, items: next })
          return
        }

        if (req.method === 'POST' && sub === 'memories') {
          const body = await readJsonBody(req, 1024 * 1024)
          const title = String(body.title ?? '').trim()
          const content = String(body.content ?? '').trim()
          if (!title || !content) throw new Error('Memory title and content are required')
          const category = (['preference', 'device', 'project', 'fact', 'episodic', 'milestone'].includes(String(body.category))
            ? String(body.category)
            : 'fact') as MemoryCategory
          const tags = Array.isArray(body.tags)
            ? body.tags.map(t => String(t).trim()).filter(Boolean)
            : typeof body.tags === 'string'
              ? body.tags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean)
              : []
          const pinned = body.pinned === true
          let milestone: MilestoneReminderRule | null | undefined = undefined
          if (body.milestone === null) {
            milestone = null
          } else if (typeof body.milestone === 'object' && body.milestone !== null) {
            const mObj = body.milestone as { targetDate?: string; recurrence?: string; leadDays?: unknown }
            if (typeof mObj.targetDate === 'string' && mObj.targetDate.trim()) {
              const td = mObj.targetDate.trim()
              const rec = mObj.recurrence === 'once' ? 'once' : mObj.recurrence === 'yearly' ? 'yearly' : (/^\d{4}-/.test(td) ? 'once' : 'yearly')
              const ld = Array.isArray(mObj.leadDays)
                ? mObj.leadDays.map(n => Number(n)).filter(n => Number.isFinite(n) && n >= 0 && n <= 365)
                : [...DEFAULT_MILESTONE_LEAD_DAYS]
              milestone = { targetDate: td, recurrence: rec, leadDays: ld.length ? ld : [...DEFAULT_MILESTONE_LEAD_DAYS] }
            }
          }
          const current = getMemoryEntries()
          const previous = current.find(entry => entry.id === body.id)
          const { scope, scopeKey } = panelMemoryScope(body, previous)
          if (previous && (scope !== (previous.scope ?? 'shared') || scopeKey !== (previous.scopeKey ?? ''))) {
            sendJson(res, 409, { error: 'Edit the memory to change its scope' }); return
          }
          const { entry, list } = saveMemoryEntry(current, {
            scope, scopeKey,
            ...(previous ? {} : { provenance: { reference: 'panel', verifiedAt: new Date().toISOString() } }),
            ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
            title,
            content,
            category: milestone ? 'milestone' : category,
            tags,
            pinned,
            ...(milestone !== undefined ? { milestone } : {}),
            source: previous?.source ?? 'user',
          })
          setMemoryEntries(list)
          sendJson(res, 200, {
            memory: entry,
            ...(entry.milestone ? { countdown: evaluateMilestoneCountdown(entry) } : {}),
            memories: list,
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
          })
          return
        }

        if (req.method === 'POST' && sub === 'memories/clear') {
          const body = await readJsonBody(req, 64 * 1024)
          if (body.confirmStep !== 2 || body.confirmed !== true) {
            sendJson(res, 400, { error: '清空长期记忆需要完成二次确认 (confirmStep: 2, confirmed: true)' })
            return
          }
          const current = getMemoryEntries()
          const backup = archiveMemoriesToBackupDir(stateDir, current, 'clear-all', new Date(), getMemoryTrashOpts())
          setMemoryEntries([], 'replace')
          sendJson(res, 200, {
            cleared: true,
            backup,
            memories: [],
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
          })
          return
        }

        if (req.method === 'POST' && sub.startsWith('memories/backups/') && sub.endsWith('/restore')) {
          const backupId = decodeURIComponent(sub.slice('memories/backups/'.length, -'/restore'.length)).trim()
          const restored = restoreMemoryBackupFromDir(stateDir, backupId, getMemoryEntries())
          setMemoryEntries(restored.list)
          sendJson(res, 200, {
            restoredCount: restored.restoredCount,
            memories: restored.list,
            memoryBackups: restored.backups,
          })
          return
        }

        // Edit a memory as delete-old + add-new: the previous version is archived into the 30-day
        // regret vault (reason: edit-replace) so an edit can never lose the original text.
        if (req.method === 'PUT' && sub.startsWith('memories/')) {
          const memId = decodeURIComponent(sub.slice('memories/'.length))
          const body = await readJsonBody(req, 1024 * 1024)
          const current = getMemoryEntries()
          const old = current.find(m => m.id === memId)
          if (!old) { sendJson(res, 404, { error: `Memory entry not found: ${memId}` }); return }
          const category = body.category !== undefined && ['preference', 'device', 'project', 'fact', 'episodic', 'milestone'].includes(String(body.category))
            ? (String(body.category) as MemoryCategory)
            : undefined
          const tags = Array.isArray(body.tags)
            ? body.tags.map(t => String(t).trim()).filter(Boolean)
            : typeof body.tags === 'string'
              ? body.tags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean)
              : undefined
          let milestone: MilestoneReminderRule | null | undefined = undefined
          if (body.milestone === null) {
            milestone = null
          } else if (typeof body.milestone === 'object' && body.milestone !== null) {
            const mObj = body.milestone as { targetDate?: string; recurrence?: string; leadDays?: unknown }
            if (typeof mObj.targetDate === 'string' && mObj.targetDate.trim()) {
              const td = mObj.targetDate.trim()
              milestone = {
                targetDate: td,
                recurrence: mObj.recurrence === 'once' ? 'once' : mObj.recurrence === 'yearly' ? 'yearly' : (/^\d{4}-/.test(td) ? 'once' : 'yearly'),
                leadDays: Array.isArray(mObj.leadDays)
                  ? mObj.leadDays.map(n => Number(n)).filter(n => Number.isFinite(n) && n >= 0 && n <= 365)
                  : [...DEFAULT_MILESTONE_LEAD_DAYS],
              }
              if (!milestone.leadDays.length) milestone.leadDays = [...DEFAULT_MILESTONE_LEAD_DAYS]
            }
          }
          const target = panelMemoryScope(body, old)
          const updateScope = (body.scope !== undefined || body.role !== undefined) && (target.scope !== old.scope || target.scopeKey !== old.scopeKey)
          const { entry, list, replaced } = replaceMemoryEntry(current, memId, {
            ...(updateScope ? target : {}),
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(category ? { category } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
            ...(milestone !== undefined ? { milestone } : {}),
          })
          const backup = archiveMemoriesToBackupDir(stateDir, [replaced], 'edit-replace', new Date(), getMemoryTrashOpts())
          setMemoryEntries(list, 'replace')
          sendJson(res, 200, {
            memory: entry,
            replacedId: replaced.id,
            ...(backup ? { backup } : {}),
            memories: list,
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
          })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('memories/backups/')) {
          sendJson(res, 403, {
            error: '反悔保护期内禁止手动彻底删除记忆备份文件（系统将在保留期满后自动清理，期间可随时恢复）',
          })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('memories/')) {
          const memId = decodeURIComponent(sub.slice('memories/'.length))
          const current = getMemoryEntries()
          const removed = current.filter(m => m.id === memId)
          if (removed.length > 0) {
            archiveMemoriesToBackupDir(stateDir, removed, 'single-delete', new Date(), getMemoryTrashOpts())
          }
          const next = current.filter(m => m.id !== memId)
          setMemoryEntries(next, 'replace')
          sendJson(res, 200, {
            memories: next,
            memoryBackups: listAndPurgeMemoryBackups(stateDir, new Date(), getMemoryTrashOpts()),
          })
          return
        }

        if (req.method === 'POST' && sub.startsWith('plugins/') && sub.endsWith('/toggle')) {
          const pluginId = decodeURIComponent(sub.slice('plugins/'.length, -'/toggle'.length))
          const body = await readJsonBody(req, 64 * 1024)
          const disabled = new Set(getDisabledPlugins())
          const enabled = typeof body.enabled === 'boolean' ? body.enabled : disabled.has(pluginId)
          if (enabled) disabled.delete(pluginId)
          else disabled.add(pluginId)
          runtime.store.set(KV.plugins.state, { disabledPlugins: [...disabled] })
          const currentSettings = runtime.store.settings()
          const memoriesList = getMemoryEntries()
          const nodesList = getRegisteredNodes()
          const rawAssistantMsgs = runtime.store.get(KV.assistant.messages) ?? []
          const pipelineList = buildPipelineRows(runtime)
          const pluginsList = buildPluginCatalog({
            disabledPlugins: [...disabled],
            memoryCount: memoriesList.length,
            pinnedMemoryCount: memoriesList.filter(m => m.pinned).length,
            nodeCount: nodesList.filter(n => n.status === 'online').length,
            profileCount: resolveActiveRoleModels().profilesState.config.profiles.length,
            assistantMessageCount: rawAssistantMsgs.length,
            pipelineCount: pipelineList.length,
            ticketCount: runtime.executor.activeCount(),
            ...(privateToolkitMod
              ? { extraPrivatePlugins: [privateToolkitMod.buildRHToolkitPluginDescriptor(!disabled.has('dsh-rhtoolkit'))] }
              : {}),
            sourcesEnabled: {
              panel: currentSettings.sources[PANEL_SOURCE]?.enabled !== false,
              feishu: currentSettings.sources.feishu?.enabled === true,
              github: currentSettings.sources.github?.enabled === true,
            },
          })
          sendJson(res, 200, { plugins: pluginsList })
          return
        }

        // Plugin Self-Owned Unified "Status + Settings" Workbench (`GET/POST /orchestrator/standalone/plugins/:id/panel|config|action`)
        if (req.method === 'GET' && sub.startsWith('plugins/') && sub.endsWith('/panel')) {
          const pluginId = decodeURIComponent(sub.slice('plugins/'.length, -'/panel'.length))
          const savedCfg = runtime.store.get(KV.plugins.config(pluginId)) ?? {}
          const enabled = isPluginEnabled(pluginId)

          if (pluginId === 'dsh-rhtoolkit' && privateToolkitMod) {
            const packDefaults: Partial<PrivatePackRHToolkitSpec> = loadPrivatePack()?.manifest.rhtoolkit ?? {}
            const rawCfg: Record<string, unknown> = { ...packDefaults, ...savedCfg }
            const remoteEp = String(rawCfg.remoteEndpoint ?? privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.remoteEndpoint)
            let overview: {
              nodeHost: string
              diskFreeGb: number | null
              totalDownloadFiles: number
              totalDownloadSizeMb: number
              backups: unknown[]
              toolsAvailable: { bbdown: boolean; ytdlp: boolean; sevenZip: boolean }
              downloadTask: { running: boolean }
              recentHistory: { timestamp: string; command: string; success: boolean; fileCount: number }[]
            } | undefined
            let remoteErr: string | undefined
            try {
              overview = (privateToolkitMod.isToolkitHostedLocally(rawCfg)
                ? privateToolkitMod.getLocalToolkitOverview(rawCfg)
                : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/state', 'GET')) as typeof overview
            } catch (err) {
              remoteErr = err instanceof Error ? err.message : String(err)
            }
            const settingsSchema = [
              {
                key: 'remoteEndpoint',
                label: { zh: '云端工具箱节点地址 (Tailscale 直连)', en: 'RHToolkit Node Endpoint' },
                hint: { zh: '下载任务与视频 Range 流自动走此节点专线转发', en: 'Remote endpoint of the node hosting RHToolkit' },
                type: 'text',
                defaultValue: String(packDefaults.remoteEndpoint ?? privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.remoteEndpoint),
              },
              {
                key: 'rootDir',
                label: { zh: 'RHToolkit 根目录', en: 'RHToolkit Root Directory' },
                type: 'text',
                defaultValue: String(packDefaults.rootDir ?? privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.rootDir),
              },
              {
                key: 'proxyUrl',
                label: { zh: 'yt-dlp 出站代理地址', en: 'yt-dlp Outbound Proxy URL' },
                type: 'text',
                defaultValue: String(packDefaults.proxyUrl ?? privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.proxyUrl),
              },
              {
                key: 'compressionLevel',
                label: { zh: '7z 归档压缩等级 (1-9)', en: '7z Compression Level (1-9)' },
                type: 'number',
                defaultValue: Number(packDefaults.compressionLevel ?? privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.compressionLevel),
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: '宿主节点与引擎状态', en: 'Host Node & Tools' },
                  value: overview
                    ? `🟢 ${overview.nodeHost} (bbdown:${overview.toolsAvailable.bbdown ? '✓' : '×'} · yt-dlp:${overview.toolsAvailable.ytdlp ? '✓' : '×'} · 7z:${overview.toolsAvailable.sevenZip ? '✓' : '×'})`
                    : `⚪ 未连接 (${remoteErr ?? 'offline'})`,
                  tone: overview ? 'success' : 'warning',
                },
                {
                  label: { zh: '云端媒体库规模 (downloads/)', en: 'Media Library Size' },
                  value: overview
                    ? `${overview.totalDownloadFiles} 个文件 · ${(overview.totalDownloadSizeMb / 1024).toFixed(2)} GB`
                    : '—',
                  tone: 'info',
                },
                {
                  label: { zh: '磁盘剩余 / 备份归档', en: 'Disk Free & Backups' },
                  value: overview
                    ? `剩余 ${overview.diskFreeGb ?? '?'} GB · 备份 ${overview.backups.length} 份`
                    : '—',
                  tone: 'info',
                },
              ],
              statusItems: (overview?.recentHistory ?? []).slice(0, 10).map((h, i) => ({
                id: `hist-${i}`,
                badge: h.success ? '成功' : '失败',
                badgeTone: h.success ? 'success' : 'danger',
                title: h.command,
                subtitle: `${h.fileCount} 个文件`,
                time: h.timestamp,
              })),
              actions: overview?.downloadTask.running
                ? [
                    {
                      id: 'rhtoolkit-cancel-download',
                      label: { zh: '⏹ 取消当前正在运行的下载任务', en: '⏹ Cancel Active Download' },
                      variant: 'outline',
                    },
                  ]
                : [],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-clawfeed') {
            const repo = inspectClawFeedPluginRepo()
            const items = runtime.store.get(KV.clawfeed.items) ?? []
            const sinkEndpoints = getClawFeedSinkEndpoints()
            let sinkHealth: { status?: string; backend?: string; queued?: number; paused?: boolean } | undefined
            for (const base of sinkEndpoints) {
              try {
                const hRes = await fetch(`${base.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(2000) })
                if (hRes.ok) {
                  sinkHealth = await hRes.json()
                  break
                }
              } catch {}
            }
            const settingsSchema = [
              {
                key: 'forwardOtpToFeishuDm',
                label: { zh: '收到手机验证码时同步转发至飞书私聊', en: 'Forward OTP to Feishu DM' },
                hint: { zh: '开启后，收到 [验证码] 短信时同时通过飞书机器人私聊推给操作员（网页通知统一在独立「📱 手机通知」页展示）', en: 'Also forward [验证码] SMS to operator Feishu DM' },
                type: 'boolean',
                defaultValue: false,
              },
              {
                key: 'maxRetained',
                label: { zh: '环形缓冲区最大保留条数', en: 'Max Retained Notifications' },
                type: 'number',
                defaultValue: 200,
              },
              {
                key: 'sinkEndpoint',
                label: { zh: 'ClawFeed Sink 服务地址', en: 'ClawFeed Sink Endpoint' },
                type: 'text',
                defaultValue: sinkEndpoints[0] ?? 'http://127.0.0.1:8090',
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: 'Sink 网关状态 (:8090)', en: 'Sink Status (:8090)' },
                  value: sinkHealth ? (sinkHealth.paused ? '⏸ 已暂停 (sink-paused)' : `🟢 运行中 (${sinkHealth.backend ?? 'rharness'})`) : '⚪ 离线或未响应',
                  tone: sinkHealth ? (sinkHealth.paused ? 'warning' : 'success') : 'neutral',
                },
                {
                  label: { zh: '独立 Git 仓库版本', en: 'Plugin Git Repo' },
                  value: repo.found ? `${repo.repoPath} (${repo.branch ?? 'main'} @ ${repo.commit ?? 'HEAD'})` : 'external-sink',
                  tone: 'info',
                },
                {
                  label: { zh: '已缓冲手机通知', en: 'Buffered Notifications' },
                  value: `共 ${items.length} 条（验证码 ${items.filter(i => i.tag === '验证码').length} · 重要 ${items.filter(i => i.tag === '重要').length} · 普通 ${items.filter(i => i.tag === '普通').length}）`,
                  tone: 'info',
                },
              ],
              statusItems: items.slice(0, 12).map(item => ({
                id: item.id,
                badge: item.tag,
                badgeTone: item.tag === '验证码' ? 'warning' : item.tag === '重要' ? 'success' : 'neutral',
                title: item.message,
                subtitle: `user: ${item.user}`,
                time: item.at,
              })),
              actions: [
                {
                  id: sinkHealth?.paused ? 'resume-sink' : 'pause-sink',
                  label: sinkHealth?.paused
                    ? { zh: '▶ 恢复接收手机通知 (解除 sink-paused)', en: '▶ Resume Sink' }
                    : { zh: '⏸ 暂停接收手机通知 (开启 sink-paused)', en: '⏸ Pause Sink' },
                  variant: 'outline',
                },
                {
                  id: 'test-otp',
                  label: { zh: '🧪 发送一条模拟验证码通知测试链路', en: '🧪 Send Test OTP Notification' },
                  variant: 'primary',
                },
              ],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-personal-skills') {
            let feishuStatus = getFeishuBridgeRuntimeStatus()
            const fallbackPeers = loadPrivatePack()?.manifest.personalPaths?.peerFallbackEndpoints ?? []
            if (!feishuStatus.configured && url.searchParams.get('localOnly') !== '1') {
              for (const base of fallbackPeers) {
                try {
                  const remoteRes = await fetch(`${base.replace(/\/+$/, '')}/orchestrator/standalone/plugins/dsh-personal-skills/panel?localOnly=1`, {
                    headers: { 'x-orchestrator-request': '1' },
                    signal: AbortSignal.timeout(2500),
                  })
                  if (remoteRes.ok) {
                    const remoteData = await remoteRes.json() as { feishuBridgeStatus?: typeof feishuStatus }
                    if (remoteData.feishuBridgeStatus) {
                      feishuStatus = remoteData.feishuBridgeStatus
                      break
                    }
                  }
                } catch {}
              }
            }
            const settingsSchema = [
              {
                key: 'autoReplyFeishuDm',
                label: { zh: '飞书私聊消息自动接入个人助理并回推回复', en: 'Auto-Reply to Feishu DM via Personal Assistant' },
                type: 'boolean',
                defaultValue: true,
              },
              {
                key: 'ownerOpenId',
                label: { zh: '操作员飞书 Open ID (安全白名单)', en: 'Operator Feishu Open ID' },
                type: 'text',
                defaultValue: feishuStatus.ownerOpenId ?? '',
              },
              {
                key: 'preferNode',
                label: { zh: '个人业务脚本执行节点', en: 'Personal Skills Execution Node' },
                type: 'select',
                options: [
                  { value: 'hub', label: '常驻主控节点 (Always-On Hub)' },
                  { value: 'local', label: '仅限本机' },
                ],
                defaultValue: 'hub',
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              feishuBridgeStatus: feishuStatus,
              statusMetrics: [
                {
                  label: { zh: '飞书 WebSocket 长连接 (pbbp2)', en: 'Feishu WebSocket (pbbp2)' },
                  value: feishuStatus.wsConnected
                    ? `🟢 已连接 msg-frontier.feishu.cn (${feishuStatus.appId ?? ''})`
                    : feishuStatus.configured
                      ? '🟡 正在重连飞书 WebSocket…'
                      : '🟢 已通过 claw 节点桥接',
                  tone: feishuStatus.wsConnected ? 'success' : 'info',
                },
                {
                  label: { zh: '最近心跳 Pong / 收到消息数', en: 'Last Pong / Received DMs' },
                  value: `已收 ${feishuStatus.receivedCount} 条私聊${feishuStatus.lastPongAt ? ` · 心跳 ${feishuStatus.lastPongAt.slice(11, 19)}` : ''}`,
                  tone: 'info',
                },
                {
                  label: { zh: '已挂载确定性业务脚本', en: 'Mounted Deterministic Tools' },
                  value: '11 项 (待办 / 双邮箱 / 日历 / 行情 / 订单月报 / PDF OCR / StepFun 转写 / 兴趣查重 / 飞书私聊)',
                  tone: 'success',
                },
              ],
              statusItems: [],
              actions: [
                {
                  id: 'send-feishu-test',
                  label: { zh: '📨 向主人飞书发一条测试私聊消息', en: '📨 Send Test Feishu DM' },
                  variant: 'primary',
                },
              ],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-runtime-guard') {
            const st = getRuntimeGuardStats()
            const settingsSchema = [
              {
                key: 'enableTokenjuice',
                label: { zh: '开启 Tokenjuice 工具输出智能脱水压缩', en: 'Enable Tokenjuice Output Compaction' },
                hint: { zh: '自动清除 ANSI 控制码、折叠连续重复日志，并对超长工具输出保留头尾与诊断信息', en: 'Strips ANSI codes and middle-truncates noisy outputs' },
                type: 'boolean',
                defaultValue: true,
              },
              {
                key: 'tokenjuiceMaxChars',
                label: { zh: '单次工具输出最大保留字符数阈值', en: 'Tokenjuice Max Characters per Output' },
                type: 'number',
                defaultValue: 10000,
              },
              {
                key: 'maxIdenticalToolRepeats',
                label: { zh: 'Loop Detection 连续相同参数调用熔断阈值', en: 'Max Identical Tool Repeats Before Break' },
                type: 'number',
                defaultValue: 3,
              },
              {
                key: 'enableAntiInjection',
                label: { zh: '开启外部内容 (邮件/网页/笔记) 提示注入防御清洗', en: 'Enable External Prompt-Injection Sanitizer' },
                type: 'boolean',
                defaultValue: true,
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: 'Tokenjuice 累计节省估算', en: 'Estimated Tokens Saved' },
                  value: `${st.estimatedTokensSaved} Tokens（压缩 ${st.compactedCalls} 次输出）`,
                  tone: 'success',
                },
                {
                  label: { zh: 'Loop Detection 死循环熔断', en: 'Infinite Loops Broken' },
                  value: `${st.loopsBroken} 次拦截`,
                  tone: st.loopsBroken > 0 ? 'warning' : 'info',
                },
                {
                  label: { zh: 'Anti-Injection 提示注入净化', en: 'Prompt Injections Neutralized' },
                  value: `${st.injectionsNeutralized} 处已净化`,
                  tone: 'success',
                },
              ],
              statusItems: st.recentEvents.slice(0, 12).map(ev => ({
                id: ev.id,
                badge: ev.kind,
                badgeTone: ev.kind === 'loop-breaker' ? 'warning' : ev.kind === 'anti-injection' ? 'info' : 'success',
                title: `[${ev.toolName}] ${ev.detail}`,
                subtitle: ev.sessionId,
                time: ev.at,
              })),
              actions: [],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-model-usage') {
            const usage = getModelUsageState()
            const entries = Object.values(usage.byModelRole).sort((a, b) => b.estimatedCostCny - a.estimatedCostCny)
            const totalTurns = entries.reduce((s, e) => s + e.turns, 0)
            const totalCost = entries.reduce((s, e) => s + e.estimatedCostCny, 0)
            const totalTokens = entries.reduce((s, e) => s + e.estimatedInputTokens + e.estimatedOutputTokens, 0)
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: '累计估算总费用 (CNY)', en: 'Total Estimated Cost' },
                  value: `¥${totalCost.toFixed(4)}`,
                  tone: 'success',
                },
                {
                  label: { zh: '累计推理回合数', en: 'Total Model Turns' },
                  value: `${totalTurns} 回合`,
                  tone: 'info',
                },
                {
                  label: { zh: '累计估算总 Token 量', en: 'Total Estimated Tokens' },
                  value: `${totalTokens.toLocaleString()} Tokens`,
                  tone: 'info',
                },
              ],
              statusItems: entries.map(e => ({
                id: e.key,
                badge: e.role.toUpperCase(),
                badgeTone: e.role === 'assistant' ? 'info' : e.role === 'worker' ? 'success' : 'neutral',
                title: `${e.provider} / ${e.model} · ¥${e.estimatedCostCny.toFixed(4)}`,
                subtitle: `${e.turns} turns · in:${e.estimatedInputTokens} / out:${e.estimatedOutputTokens} tok`,
                time: e.lastUsedAt,
              })),
              actions: [
                {
                  id: 'reset-model-usage',
                  label: { zh: '🧹 清零本地成本统计账单', en: '🧹 Reset Usage Counters' },
                  variant: 'outline',
                },
              ],
              settingsSchema: [],
              settingsValues: {},
            })
            return
          }

          if (pluginId === 'dsh-lossless-context') {
            const dag = getLcmDag()
            const settingsSchema = [
              {
                key: 'freshTailCount',
                label: { zh: '保留未压缩最新原始消息条数 (freshTailCount)', en: 'Fresh Uncompressed Tail Messages' },
                type: 'number',
                defaultValue: 6,
              },
              {
                key: 'chunkSize',
                label: { zh: 'L1 叶子节点归并步长 (chunkSize)', en: 'L1 Summary Chunk Size' },
                type: 'number',
                defaultValue: 6,
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: 'DAG 摘要树节点总数', en: 'Total DAG Summary Nodes' },
                  value: `${dag.nodes.length} 个节点 (L1: ${dag.nodes.filter(n => n.level === 1).length} · L2+: ${dag.nodes.filter(n => n.level >= 2).length})`,
                  tone: 'success',
                },
                {
                  label: { zh: '已无损覆盖历史消息数', en: 'Losslessly Indexed Messages' },
                  value: `${dag.coveredMessageIds.length} 条原始消息可随时展开`,
                  tone: 'info',
                },
              ],
              statusItems: [...dag.nodes].reverse().slice(0, 10).map(n => ({
                id: n.id,
                badge: `L${n.level}`,
                badgeTone: n.level >= 2 ? 'success' : 'info',
                title: `${n.title} — ${n.summary.slice(0, 120)}`,
                subtitle: `${n.sourceMessageIds.length} msgs`,
                time: n.createdAt,
              })),
              actions: [
                {
                  id: 'rebuild-lcm-dag',
                  label: { zh: '🌳 立即对历史对话执行无损 DAG 归并', en: '🌳 Build Lossless DAG Now' },
                  variant: 'primary',
                },
              ],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-self-improving') {
            const learnings = getLearnings()
            const pendingCount = learnings.filter(l => l.status === 'pending').length
            const promotedCount = learnings.filter(l => l.status === 'promoted').length
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: '待审阅纠偏与踩坑记录', en: 'Pending Learnings' },
                  value: `${pendingCount} 条待晋升`,
                  tone: pendingCount > 0 ? 'warning' : 'info',
                },
                {
                  label: { zh: '已晋升为常驻记忆规则', en: 'Promoted to Memory' },
                  value: `${promotedCount} 条复利规则`,
                  tone: 'success',
                },
                {
                  label: { zh: '/btw 零污染旁路快问', en: 'Ephemeral /btw Side Questions' },
                  value: '🟢 已启用（飞书或网页发 /btw 提问即刻生效）',
                  tone: 'success',
                },
              ],
              statusItems: learnings.slice(0, 15).map(l => ({
                id: l.id,
                badge: l.status === 'promoted' ? '✓ 已晋升' : l.kind,
                badgeTone: l.status === 'promoted' ? 'success' : l.kind === 'correction' ? 'warning' : 'info',
                title: `${l.title} — ${l.suggestedRule}`,
                subtitle: `出现 ${l.occurrences} 次`,
                time: l.updatedAt,
              })),
              actions:
                pendingCount > 0
                  ? [
                      {
                        id: 'promote-all-learnings',
                        label: { zh: `🚀 将 ${pendingCount} 条待审阅经验一键晋升为常驻记忆`, en: `🚀 Promote ${pendingCount} Learnings to Memory` },
                        variant: 'primary',
                      },
                    ]
                  : [],
              settingsSchema: [],
              settingsValues: {},
            })
            return
          }

          if (pluginId === 'dsh-web-research') {
            const settingsSchema = [
              {
                key: 'tavilyApiKey',
                label: { zh: 'Tavily Search API Key (可选 · 填后优先走 Tavily AI 搜索)', en: 'Tavily API Key (Optional)' },
                type: 'text',
                defaultValue: '',
              },
              {
                key: 'searxngUrl',
                label: { zh: '自建 SearXNG 实例地址 (可选 · 如 http://192.168.0.x:8080)', en: 'Self-Hosted SearXNG URL (Optional)' },
                type: 'text',
                defaultValue: '',
              },
            ]
            const settingsValues = Object.fromEntries(
              settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
            )
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: '当前活跃搜索引擎链', en: 'Active Search Fallback Chain' },
                  value: settingsValues.tavilyApiKey
                    ? '🟢 Tavily AI -> DuckDuckGo'
                    : settingsValues.searxngUrl
                      ? '🟢 SearXNG -> DuckDuckGo'
                      : '🟢 零配置 DuckDuckGo 实时联网',
                  tone: 'success',
                },
                {
                  label: { zh: '正文净化引擎 (Readability)', en: 'Web Readability Extractor' },
                  value: '🟢 自动剥离导航栏/脚本/广告 + 防注入清洗',
                  tone: 'success',
                },
              ],
              statusItems: [],
              actions: [],
              settingsSchema,
              settingsValues,
            })
            return
          }

          if (pluginId === 'dsh-browser-bridge') {
            const localBrowser = await inspectLocalBrowserBridge()
            sendJson(res, 200, {
              pluginId,
              enabled,
              statusMetrics: [
                {
                  label: { zh: '本机 Chrome CDP / 扩展中继状态', en: 'Local Chrome Bridge' },
                  value: localBrowser.connected
                    ? `🟢 已连接 (${localBrowser.endpoint} · ${localBrowser.tabCount} 个标签页)`
                    : '⚪ 未检测到 :9222 / :18799（调用时自动回退检测 claw 节点）',
                  tone: localBrowser.connected ? 'success' : 'neutral',
                },
              ],
              statusItems: localBrowser.tabs.slice(0, 10).map(t => ({
                id: t.id,
                badge: 'TAB',
                badgeTone: 'info',
                title: t.title || t.url,
                subtitle: t.url.slice(0, 80),
              })),
              actions: [],
              settingsSchema: [],
              settingsValues: {},
            })
            return
          }

          // Default generic self-owned panel for other plugins (Memory, Model Profiles, Device Group, etc.)
          const memoriesList = getMemoryEntries()
          const settingsSchema = [
            {
              key: 'autoRecallTopK',
              label: { zh: '每轮对话混合自动召回条数 (Auto-Recall Top-K)', en: 'Per-Turn Auto-Recall Top-K' },
              type: 'number',
              defaultValue: 4,
            },
            {
              key: 'autoExtractFromChat',
              label: { zh: '从用户对话自动高信噪比提炼偏好与周期提醒', en: 'High-SNR Auto-Extract from User Chat' },
              type: 'boolean',
              defaultValue: true,
            },
            {
              key: 'ollamaEmbeddingUrl',
              label: { zh: '局域网 Ollama 向量服务地址 (可选)', en: 'LAN Ollama Embedding URL' },
              type: 'text',
              defaultValue: 'http://127.0.0.1:11434',
            },
          ]
          const settingsValues = Object.fromEntries(
            settingsSchema.map(f => [f.key, savedCfg[f.key] !== undefined ? savedCfg[f.key] : f.defaultValue]),
          )
          sendJson(res, 200, {
            pluginId,
            enabled,
            statusMetrics: [
              {
                label: { zh: '插件运行状态', en: 'Plugin Status' },
                value: enabled ? '🟢 已启用并挂载' : '⚪ 已停用',
                tone: enabled ? 'success' : 'neutral',
              },
              {
                label: { zh: '长期记忆与常驻注入', en: 'Long-Term Memories' },
                value: `${memoriesList.length} 条记忆 (${memoriesList.filter(m => m.pinned).length} 条常驻 Prompt)`,
                tone: 'info',
              },
              {
                label: { zh: '外脑知识源 (SiYuan 双实例)', en: 'SiYuan Dual Instances' },
                value: '🏠 家庭共用 (siyuan) + 🔒 个人私有 (siyuan_rh)',
                tone: 'success',
              },
            ],
            statusItems: [],
            actions:
              pluginId === 'dsh-memory'
                ? [
                    {
                      id: 'consolidate-memory',
                      label: { zh: '✨ 立即运行记忆提炼与去重整理', en: '✨ Consolidate & Dedupe Memories' },
                      variant: 'primary',
                    },
                  ]
                : [],
            settingsSchema,
            settingsValues,
          })
          return
        }

        if (req.method === 'POST' && sub.startsWith('plugins/') && sub.endsWith('/config')) {
          const pluginId = decodeURIComponent(sub.slice('plugins/'.length, -'/config'.length))
          const body = await readJsonBody(req, 256 * 1024)
          const values = (typeof body.values === 'object' && body.values !== null ? body.values : body) as Record<string, unknown>
          const prev = runtime.store.get(KV.plugins.config(pluginId)) ?? {}
          const merged = { ...prev, ...values }
          runtime.store.set(KV.plugins.config(pluginId), merged)
          sendJson(res, 200, { ok: true, pluginId, settingsValues: merged })
          return
        }

        if (req.method === 'POST' && sub.startsWith('plugins/') && sub.endsWith('/action')) {
          const pluginId = decodeURIComponent(sub.slice('plugins/'.length, -'/action'.length))
          const body = await readJsonBody(req, 256 * 1024)
          const actionId = String(body.actionId ?? '').trim()

          if (actionId === 'pause-sink' || actionId === 'resume-sink') {
            const out = await executePersonalSkillWithRemoteFallback(
              'clawfeed_pause',
              { paused: actionId === 'pause-sink' },
              getRegisteredNodes,
            )
            sendJson(res, 200, { ok: true, message: actionId === 'pause-sink' ? '已暂停 ClawFeed 接收' : '已恢复 ClawFeed 接收', result: out })
            return
          }

          if (actionId === 'test-otp') {
            const at = new Date().toISOString()
            const feedId = `feed-${Date.now()}`
            const sampleMsg = `[验证码][SMS ${at.slice(0, 10)}] 【RHarness】您的链路测试验证码为 839201，5分钟内有效。`
            const stored = runtime.store.get(KV.clawfeed.items) ?? []
            stored.unshift({ id: feedId, user: 'me', tag: '验证码', message: sampleMsg, at })
            runtime.store.set(KV.clawfeed.items, stored.slice(0, 200))
            void broadcastClawFeedStateToPeers('merge')
            sendJson(res, 200, { ok: true, message: '已注入模拟验证码通知并同步至「📱 手机通知」独立窗口' })
            return
          }

          if (actionId === 'send-feishu-test') {
            const target = await resolvePersonalTarget(getRegisteredNodes)
            const args = { text: `✅ [RHarness 飞书直连测试] 来自 ${getDeviceIdentity().deviceName}：飞书 WebSocket 与私聊回复链路已就绪！您现在可以直接在飞书私聊向我发送任何问题或待办指令。` }
            const proof = signOperation(getDeviceIdentity(), 'manual-' + crypto.randomUUID(), 'connector-write', ['feishu_send_dm',target,args])
            const out = await executePersonalSkillWithRemoteFallback('feishu_send_dm', args, getRegisteredNodes, target, proof)
            sendJson(res, 200, { ok: true, message: '已向您的飞书私聊发送测试消息', result: out })
            return
          }

          if (actionId === 'consolidate-memory') {
            const allMsgs = (runtime.store.get(KV.assistant.messages) ?? []).map(m => ({
              id: m.id,
              sender: m.sender,
              ...(m.bot ? { bot: true } : {}),
              text: m.text,
              at: m.at,
            }))
            const resCons = consolidateMemories(
              getMemoryEntries(),
              allMsgs,
              removed => { archiveMemoriesToBackupDir(stateDir, removed, 'single-delete', new Date(), getMemoryTrashOpts()) },
            )
            setMemoryEntries(resCons.list)
            sendJson(res, 200, {
              ok: true,
              message: `提炼完成：新增 ${resCons.extractedCount} 条，合并 ${resCons.mergedCount} 条，清理噪音 ${resCons.purgedNoiseCount} 条`,
            })
            return
          }

          if (actionId === 'reset-model-usage') {
            runtime.store.set(KV.modelUsage.state, defaultModelUsageState())
            sendJson(res, 200, { ok: true, message: '已重置本地模型 Token 与成本统计账单' })
            return
          }

          if (actionId === 'rebuild-lcm-dag') {
            const allMsgs = runtime.store.get(KV.assistant.messages) ?? []
            const lcmCfg = runtime.store.get(KV.plugins.config('dsh-lossless-context')) ?? {}
            const rebuilt = ingestMessagesIntoLcmDag(
              defaultLcmDagState(),
              allMsgs,
              Number(lcmCfg.freshTailCount ?? 4),
              Number(lcmCfg.chunkSize ?? 4),
            )
            runtime.store.set(KV.lossless.dag, rebuilt)
            sendJson(res, 200, {
              ok: true,
              message: `无损 DAG 构建完成：生成 ${rebuilt.nodes.length} 个摘要节点，覆盖 ${rebuilt.coveredMessageIds.length} 条历史消息`,
            })
            return
          }

          if (actionId === 'promote-all-learnings') {
            const learnings = getLearnings()
            let mems = getMemoryEntries()
            let count = 0
            const updatedLearnings = learnings.map(l => {
              if (l.status !== 'pending') return l
              const saved = saveMemoryEntry(mems, {
                title: l.title,
                content: l.suggestedRule,
                category: l.kind === 'correction' ? 'preference' : 'episodic',
                scope: l.kind === 'correction' ? 'personal' : 'project', scopeKey: l.kind === 'correction' ? '' : repoDir,
                provenance: { reference: l.sourceSessionId || l.id, verifiedAt: l.updatedAt },
                tags: ['self-improving', l.kind],
                pinned: l.kind === 'correction',
                source: 'user',
              })
              const prev = mems.find(entry => entry.id === saved.entry.id)
              recordPersistenceChange({ domain: 'memory', mode: 'approval', status: 'approved', summary: saved.entry.title, toolName: 'promote-all-learnings',
                patch: { domain: 'memory', op: prev ? 'update' : 'add', entryId: saved.entry.id, ...(prev ? { before: prev } : {}), after: saved.entry } })
              mems = saved.list
              count++
              return { ...l, status: 'promoted' as const, promotedMemoryId: saved.entry.id, updatedAt: new Date().toISOString() }
            })
            setMemoryEntries(mems)
            setLearnings(updatedLearnings)
            sendJson(res, 200, {
              ok: true,
              message: `已保存 ${count} 条有来源的经验记录`,
            })
            return
          }

          if (actionId === 'rhtoolkit-cancel-download' && privateToolkitMod) {
            const packDefaults: Partial<PrivatePackRHToolkitSpec> = loadPrivatePack()?.manifest.rhtoolkit ?? {}
            const rawCfg: Record<string, unknown> = { ...packDefaults, ...(runtime.store.get(KV.plugins.config('dsh-rhtoolkit')) ?? {}) }
            const out = privateToolkitMod.isToolkitHostedLocally(rawCfg)
              ? privateToolkitMod.cancelLocalToolkitDownload()
              : await privateToolkitMod.proxyToolkitJsonToRemote<{ ok: boolean; message: string }>(
                  String(rawCfg.remoteEndpoint || privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.remoteEndpoint),
                  'rhtoolkit/cancel',
                  'POST',
                  {},
                )
            sendJson(res, 200, out)
            return
          }

          sendJson(res, 400, { error: `Unknown plugin action: ${actionId}` })
          return
        }

        // Optional Private Pack RHToolkit routes (active only when `~/.rharness/private-pack` mounts `rhtoolkit`)
        if (sub.startsWith('rhtoolkit/')) {
          if (!privateToolkitMod) {
            sendJson(res, 404, { error: 'Private pack extension (rhtoolkit) is not installed on this deployment' })
            return
          }
          if (!isPluginEnabled('dsh-rhtoolkit')) {
            sendJson(res, 403, { error: 'RHToolkit plugin (dsh-rhtoolkit) is disabled' })
            return
          }
          const packDefaults: Partial<PrivatePackRHToolkitSpec> = loadPrivatePack()?.manifest.rhtoolkit ?? {}
          const rawCfg: Record<string, unknown> = { ...packDefaults, ...(runtime.store.get(KV.plugins.config('dsh-rhtoolkit')) ?? {}) }
          const localHost = privateToolkitMod.isToolkitHostedLocally(rawCfg)
          const remoteEp = String(rawCfg.remoteEndpoint || privateToolkitMod.DEFAULT_RHTOOLKIT_CONFIG.remoteEndpoint)

          if ((req.method === 'GET' || req.method === 'HEAD') && sub === 'rhtoolkit/stream') {
            const kindParam = url.searchParams.get('kind')
            const kind: 'download' | 'backup' | 'zip' =
              kindParam === 'backup' ? 'backup' : kindParam === 'zip' ? 'zip' : 'download'
            const relPath = url.searchParams.get('path') ?? ''
            const asAttachment = url.searchParams.get('dl') === '1'
            if (localHost) {
              privateToolkitMod.serveLocalToolkitStream(req, res, { kind, relativePath: relPath, asAttachment }, rawCfg)
            } else {
              privateToolkitMod.proxyToolkitStreamToRemote(
                remoteEp,
                `/orchestrator/standalone/rhtoolkit/stream?${url.searchParams.toString()}`,
                req,
                res,
              )
            }
            return
          }

          if ((req.method === 'GET' || req.method === 'HEAD') && sub === 'rhtoolkit/thumb') {
            const relPath = url.searchParams.get('path') ?? ''
            if (localHost) {
              if (typeof privateToolkitMod.serveLocalToolkitThumb === 'function') {
                await privateToolkitMod.serveLocalToolkitThumb(req, res, { relativePath: relPath }, rawCfg)
              } else {
                sendJson(res, 404, { error: 'Thumbnail generation is not supported by this toolkit module' })
              }
            } else {
              privateToolkitMod.proxyToolkitStreamToRemote(
                remoteEp,
                `/orchestrator/standalone/rhtoolkit/thumb?${url.searchParams.toString()}`,
                req,
                res,
              )
            }
            return
          }

          if (req.method === 'GET' && sub === 'rhtoolkit/state') {
            const state = localHost
              ? privateToolkitMod.getLocalToolkitOverview(rawCfg)
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/state', 'GET')
            sendJson(res, 200, state)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/download') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? privateToolkitMod.startLocalToolkitDownload(
                  {
                    target: String(body.target ?? ''),
                    ...(typeof body.subfolder === 'string' ? { subfolder: body.subfolder } : {}),
                    ...(typeof body.quality === 'string' ? { quality: body.quality } : {}),
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/download', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/cancel') {
            const out = localHost
              ? privateToolkitMod.cancelLocalToolkitDownload()
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/cancel', 'POST', {})
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/space-fetch') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? await privateToolkitMod.fetchLocalBilibiliSpaceVideos(String(body.spaceUrl ?? ''), rawCfg)
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/space-fetch', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/space-download') {
            const body = await readJsonBody(req, 256 * 1024)
            const out = localHost
              ? privateToolkitMod.startLocalBilibiliSpaceBatchDownload(
                  {
                    uid: String(body.uid ?? ''),
                    ...(typeof body.username === 'string' ? { username: body.username } : {}),
                    bvIds: Array.isArray(body.bvIds) ? body.bvIds.map(String) : [],
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/space-download', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/zip') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? privateToolkitMod.prepareLocalZipJob(
                  {
                    ...(typeof body.folder === 'string' ? { folder: body.folder } : {}),
                    videosOnly: Boolean(body.videosOnly),
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/zip', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/backup') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? privateToolkitMod.startLocalFolderBackup(
                  {
                    sourceFolder: String(body.sourceFolder ?? ''),
                    ...(typeof body.backupName === 'string' ? { backupName: body.backupName } : {}),
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/backup', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/backup-history-delete') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? typeof privateToolkitMod.deleteLocalBackupHistory === 'function'
                ? privateToolkitMod.deleteLocalBackupHistory(
                    {
                      ...(typeof body.path === 'string' ? { path: body.path } : {}),
                      ...(typeof body.index === 'number' ? { index: body.index } : {}),
                    },
                    rawCfg,
                  )
                : { ok: false, message: 'Backup history deletion is not supported by this toolkit module' }
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/backup-history-delete', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/delete') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? privateToolkitMod.deleteLocalToolkitItem(
                  {
                    kind: body.kind === 'backup' ? 'backup' : 'download',
                    relativePath: String(body.relativePath ?? ''),
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/delete', 'POST', body)
            sendJson(res, 200, out)
            return
          }

          if (req.method === 'POST' && sub === 'rhtoolkit/rename-folder') {
            const body = await readJsonBody(req, 64 * 1024)
            const out = localHost
              ? privateToolkitMod.renameLocalToolkitFolder(
                  {
                    oldFolder: String(body.oldFolder ?? ''),
                    newFolder: String(body.newFolder ?? ''),
                  },
                  rawCfg,
                )
              : await privateToolkitMod.proxyToolkitJsonToRemote(remoteEp, 'rhtoolkit/rename-folder', 'POST', body)
            sendJson(res, 200, out)
            return
          }
        }

        // ---- Cluster Auto-Update (`cluster-update/*`) & Data-Center Backup (`datacenter-backup/*`) ----
        if (sub.startsWith('cluster-update/')) {
          if (req.method === 'GET' && sub === 'cluster-update/node-status') {
            sendJson(res, 200, {
              ...(url.searchParams.get('includeRuntime') === '1' ? {native: await native.health()} : {}),
              buildId: currentBuild.buildId,
              shortCommit: currentBuild.shortCommit,
              subject: currentBuild.subject,
              isDataCenter: isLocalDataCenter(),
              busy: isNodeBusyForUpdate(), lastUpdateError,
              capabilities: { node: process.versions.node, platform: process.platform, receiptProtocol: 1,
                probes: Object.fromEntries([...recentProbes].map(([key,p]) => [key, { passed: p.passed, provider: p.provider, model: p.model, at: p.at }])) },
              stagedBuildId: stagedUpdate?.envelope.manifest.buildId ?? null,
            })
            return
          }

          if (req.method === 'GET' && sub === 'cluster-update/latest') {
            const latest = readLatestReleaseOnDataCenter(stateDir)
            if (!latest) {
              sendJson(res, 404, { error: 'No cluster release stored yet' })
              return
            }
            sendJson(res, 200, { manifest: latest.manifest })
            return
          }

          if (req.method === 'GET' && sub === 'cluster-update/package') {
            const latest = readLatestReleaseOnDataCenter(stateDir)
            if (!latest || !existsSync(latest.packagePath)) {
              sendJson(res, 404, { error: 'No cluster release package available' })
              return
            }
            const bytes = readFileSync(latest.packagePath)
            res.writeHead(200, {
              'content-type': 'application/gzip',
              'content-length': String(bytes.length),
              'x-rharness-build-id': latest.manifest.buildId,
            })
            res.end(bytes)
            return
          }

          if (req.method === 'GET' && sub === 'cluster-update/status') {
            const includeRuntime = url.searchParams.get('includeRuntime') === '1'
            const dc = findDataCenterPeer()
            let dcLatest: ClusterReleaseManifest | null = readLatestReleaseOnDataCenter(stateDir)?.manifest ?? null
            if (!isLocalDataCenter() && dc) {
              const eps = [...new Set([...(dc.endpoints ?? []), dc.url])].filter(Boolean)
              for (const ep of eps) {
                try {
                  const r = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/cluster-update/latest`, {
                    headers: { 'x-orchestrator-request': '1' },
                    signal: AbortSignal.timeout(2500),
                  })
                  if (r.ok) {
                    dcLatest = ((await r.json()) as { manifest?: ClusterReleaseManifest }).manifest ?? null
                    break
                  }
                } catch {}
              }
            }
            const peers = getRegisteredNodes().filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local')
            const peerStatuses = await Promise.all(
              peers.map(async p => {
                const eps = [...new Set([...(p.endpoints ?? []), p.url])].filter(Boolean)
                for (const ep of eps) {
                  try {
                    const r = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/cluster-update/node-status${includeRuntime ? '?includeRuntime=1' : ''}`, {
                      headers: { 'x-orchestrator-request': '1' },
                      signal: AbortSignal.timeout(2500),
                    })
                    if (r.ok) {
                      const d = (await r.json()) as {
                        buildId: string
                        shortCommit: string
                        subject: string
                        isDataCenter?: boolean
                        busy?: { busy: boolean; reasons: string[] }
                        stagedBuildId?: string | null
                      }
                      return { id: p.id, name: p.name, reachable: true, ...d }
                    }
                  } catch {}
                }
                return { id: p.id, name: p.name, reachable: false, buildId: 'unreachable', shortCommit: '?' }
              }),
            )
            sendJson(res, 200, {
              localBuild: currentBuild,
              ...(includeRuntime ? {native: await native.health()} : {}),
              isDataCenter: isLocalDataCenter(),
              dataCenterName: isLocalDataCenter() ? getDeviceIdentity().deviceName : (dc?.name ?? null),
              latestRelease: dcLatest,
              busy: isNodeBusyForUpdate(), lastUpdateError,
              stagedUpdate: stagedUpdate
                ? {
                    buildId: stagedUpdate.envelope.manifest.buildId,
                    shortCommit: stagedUpdate.envelope.manifest.shortCommit,
                    subject: stagedUpdate.envelope.manifest.subject,
                    status: stagedUpdate.status,
                    receivedAt: stagedUpdate.receivedAt,
                  }
                : null,
              peerStatuses,
            })
            return
          }

          if (req.method === 'POST' && sub === 'cluster-update/upload') {
            const body = await readJsonBody(req, 80 * 1024 * 1024)
            const pkgB64 = String(body.packageB64 ?? '').trim()
            if (!pkgB64) {
              sendJson(res, 400, { error: 'packageB64 is required' })
              return
            }
            const pkgBuf = Buffer.from(pkgB64, 'base64')
            sendJson(res, 200, { ok: true, ...await distributeHubRelease(pkgBuf) })
            return
          }

          if (req.method === 'POST' && sub === 'cluster-update/notify') {
            const body = await readJsonBody(req, 256 * 1024)
            const manifest = body.manifest as ClusterReleaseManifest | undefined
            if (!manifest?.buildId || manifest.buildId === currentBuild.buildId) {
              sendJson(res, 200, { ok: true, upToDate: true, localBuildId: currentBuild.buildId })
              return
            }
            const dc = findDataCenterPeer()
            if (dc) {
              void pullAndStageReleaseFromNode(dc)
            }
            sendJson(res, 200, { ok: true, pulling: Boolean(dc), targetBuildId: manifest.buildId })
            return
          }

          if (req.method === 'POST' && sub === 'cluster-update/publish') {
            if (!localOperator) {
              sendJson(res, 403, { error: 'Publish from the signer node locally' }); return
            }
            const body = await readJsonBody(req)
            const identity = getDeviceIdentity()
            const now = new Date()
            const built = createClusterReleasePackage(repoDir, now, { ...identity,
              generation: Math.max(now.getTime(), (readCheckpoint()?.generation ?? 0) + 1),
              ...(typeof body.rollbackOf === 'string' ? { rollbackOf: body.rollbackOf } : {}),
            })
            if (isLocalDataCenter()) {
              sendJson(res, 200, {
                ok: true,
                storedOn: 'local-datacenter',
                packageBytes: built.packageGz.length,
                ...await distributeHubRelease(built.packageGz),
              })
              return
            }
            const dc = findDataCenterPeer()
            if (!dc) {
              // No data center online: save locally as fallback and notify any online peers
              storeVerifiedRelease(built.packageGz)
              const notifiedPeers = await notifyOnlinePeersOfRelease(built.manifest)
              sendJson(res, 200, {
                ok: true,
                storedOn: 'local-fallback',
                warning: '当前未发现「数据中心」在线节点，已保存在本机并通知在线节点',
                manifest: built.manifest,
                packageBytes: built.packageGz.length,
                notifiedPeers,
              })
              return
            }
            const eps = [...new Set([...(dc.endpoints ?? []), dc.url])].filter(Boolean)
            const pkgB64 = built.packageGz.toString('base64')
            let uploadOut: Record<string, unknown> | undefined
            let lastErr = '无法连接数据中心节点上传更新包'
            for (const ep of eps) {
              try {
                const upRes = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/cluster-update/upload`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
                  body: JSON.stringify({ packageB64: pkgB64 }),
                  signal: AbortSignal.timeout(45_000),
                })
                const upJson = (await upRes.json()) as Record<string, unknown>
                if (!upRes.ok) throw new Error(String(upJson.error ?? `HTTP ${upRes.status}`))
                uploadOut = upJson
                break
              } catch (err) {
                lastErr = err instanceof Error ? err.message : String(err)
              }
            }
            if (!uploadOut) {
              sendJson(res, 502, { error: lastErr })
              return
            }
            // If this publisher node's running process was started from an older build than disk `lib/`, restart itself too when idle!
            if (built.manifest.buildId !== currentBuild.buildId) {
              await stageVerifiedReleaseBuffer(built.packageGz, false)
            }
            sendJson(res, 200, {
              ok: true,
              storedOn: dc.name,
              manifest: built.manifest,
              packageBytes: built.packageGz.length,
              notifiedPeers: Number(uploadOut.notifiedPeers ?? 0),
            })
            return
          }

          if (req.method === 'POST' && sub === 'cluster-update/check') {
            const body = await readJsonBody(req, 64 * 1024).catch(() => ({} as Record<string, unknown>))
            if (body.forceApply === true && stagedUpdate) {
              const out = await tryApplyStagedUpdate(true)
              sendJson(res, 200, { ok: true, ...out, localBuild: currentBuild })
              return
            }
            const pulled = await reconcileClusterUpdateFromDataCenter()
            sendJson(res, 200, {
              ok: true,
              pulled,
              localBuild: currentBuild,
              stagedBuildId: stagedUpdate?.envelope.manifest.buildId ?? null,
              busy: isNodeBusyForUpdate(), lastUpdateError,
            })
            return
          }
        }

        if (sub === 'config' || sub.startsWith('config/')) {
          const forwardClusterConfigToDataCenter = async <T>(path: string, method: 'GET' | 'POST', payload?: unknown): Promise<T | undefined> => {
            if (isLocalDataCenter()) return undefined
            const dc = findDataCenterPeer()
            if (!dc) return undefined
            const eps = [...new Set([...(dc.endpoints ?? []), dc.url])].filter(Boolean)
            for (const ep of eps) {
              try {
                const r = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/${path}`, {
                  method,
                  headers: {
                    'x-orchestrator-request': '1',
                    ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
                  },
                  ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
                  signal: AbortSignal.timeout(15_000),
                })
                if (r.ok) return (await r.json()) as T
              } catch {}
            }
            return undefined
          }

          if (req.method === 'GET' && sub === 'config/cluster-doc') {
            sendJson(res, 200, {
              isDataCenter: isLocalDataCenter(),
              doc: runtime.store.get(KV.config.cluster) ?? null,
            })
            return
          }

          if (req.method === 'GET' && sub === 'config') {
            const dotPath = url.searchParams.get('path')?.trim() ?? ''
            try {
              const value = layeredConfig.get(dotPath)
              sendJson(res, 200, {
                mode: 'live',
                path: dotPath || null,
                value,
                config: layeredConfig.getConfig(),
                scopes: layeredConfig.scopes(),
              })
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
            }
            return
          }

          if (req.method === 'GET' && sub === 'config/trace') {
            const dotPath = url.searchParams.get('path')?.trim() ?? ''
            const onlyOverridden = url.searchParams.get('onlyOverridden') === '1'
            try {
              const traces = onlyOverridden ? layeredConfig.diff(dotPath) : layeredConfig.trace(dotPath)
              sendJson(res, 200, {
                mode: 'live',
                path: dotPath || null,
                onlyOverridden,
                traces,
                scopes: layeredConfig.scopes(),
              })
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
            }
            return
          }

          if (req.method === 'GET' && sub === 'config/scopes') {
            sendJson(res, 200, { mode: 'live', scopes: layeredConfig.scopes() })
            return
          }

          if (req.method === 'GET' && sub === 'config/history') {
            const dotPath = url.searchParams.get('path')?.trim() || undefined
            const scopeParam = url.searchParams.get('scope')?.trim() as WritableConfigScope | undefined
            const limitParam = Number(url.searchParams.get('limit') ?? '50')
            const scope = scopeParam && (WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeParam) ? scopeParam : undefined
            sendJson(res, 200, {
              mode: 'live',
              entries: layeredConfig.history({
                ...(dotPath ? { path: dotPath } : {}),
                ...(scope ? { scope } : {}),
                limit: Number.isFinite(limitParam) ? limitParam : 50,
              }),
            })
            return
          }

          if (req.method === 'POST' && sub === 'config/reload') {
            const config = layeredConfig.reload(true)
            sendJson(res, 200, { ok: true, config, scopes: layeredConfig.scopes() })
            return
          }

          if (req.method === 'POST' && sub === 'config/set') {
            const body = await readJsonBody(req, 512 * 1024)
            const dotPath = typeof body.path === 'string' ? body.path.trim() : ''
            const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : 'local'
            if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
              sendJson(res, 400, { error: `Invalid writable scope: ${scopeRaw}. Allowed: ${WRITABLE_CONFIG_SCOPES.join(', ')}` })
              return
            }
            const scope = scopeRaw as WritableConfigScope
            const via = (typeof body.via === 'string' ? body.via.trim() : 'api') as ConfigChangeVia
            const updatedBy = typeof body.updatedBy === 'string' ? body.updatedBy.trim() : undefined
            const note = typeof body.note === 'string' ? body.note.trim() : undefined

            if (scope === 'cluster' && !isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardClusterConfigToDataCenter<Record<string, unknown>>('config/set?localOnly=1', 'POST', body)
              if (proxied) {
                if (proxied.clusterDoc && typeof proxied.clusterDoc === 'object') {
                  runtime.store.set(KV.config.cluster, proxied.clusterDoc as ConfigLayerDocument)
                  layeredConfig.reload(true)
                }
                sendJson(res, 200, { ...proxied, proxiedToDataCenter: true, traces: layeredConfig.trace(dotPath) })
                return
              }
            }
            try {
              const result = layeredConfig.set(dotPath, body.value, scope, {
                ...(updatedBy ? { updatedBy } : {}),
                via,
                ...(note ? { note } : {}),
              })
              sendJson(res, 200, {
                ok: true,
                ...result,
                ...(scope === 'cluster' ? { clusterDoc: runtime.store.get(KV.config.cluster) ?? null } : {}),
                scopes: layeredConfig.scopes(),
              })
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
            }
            return
          }

          if (req.method === 'POST' && sub === 'config/unset') {
            const body = await readJsonBody(req, 128 * 1024)
            const dotPath = typeof body.path === 'string' ? body.path.trim() : ''
            const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : 'local'
            if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
              sendJson(res, 400, { error: `Invalid writable scope: ${scopeRaw}. Allowed: ${WRITABLE_CONFIG_SCOPES.join(', ')}` })
              return
            }
            const scope = scopeRaw as WritableConfigScope
            const via = (typeof body.via === 'string' ? body.via.trim() : 'api') as ConfigChangeVia
            const updatedBy = typeof body.updatedBy === 'string' ? body.updatedBy.trim() : undefined
            const note = typeof body.note === 'string' ? body.note.trim() : undefined

            if (scope === 'cluster' && !isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardClusterConfigToDataCenter<Record<string, unknown>>('config/unset?localOnly=1', 'POST', body)
              if (proxied) {
                if (proxied.clusterDoc && typeof proxied.clusterDoc === 'object') {
                  runtime.store.set(KV.config.cluster, proxied.clusterDoc as ConfigLayerDocument)
                  layeredConfig.reload(true)
                }
                sendJson(res, 200, { ...proxied, proxiedToDataCenter: true, traces: layeredConfig.trace(dotPath) })
                return
              }
            }
            try {
              const result = layeredConfig.unset(dotPath, scope, {
                ...(updatedBy ? { updatedBy } : {}),
                via,
                ...(note ? { note } : {}),
              })
              sendJson(res, 200, {
                ok: true,
                ...result,
                ...(scope === 'cluster' ? { clusterDoc: runtime.store.get(KV.config.cluster) ?? null } : {}),
                scopes: layeredConfig.scopes(),
              })
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
            }
            return
          }

          if (req.method === 'POST' && sub === 'config/reset') {
            const body = await readJsonBody(req, 64 * 1024)
            const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : 'local'
            if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
              sendJson(res, 400, { error: `Invalid writable scope: ${scopeRaw}` })
              return
            }
            const scope = scopeRaw as WritableConfigScope
            const via = (typeof body.via === 'string' ? body.via.trim() : 'api') as ConfigChangeVia
            const updatedBy = typeof body.updatedBy === 'string' ? body.updatedBy.trim() : undefined
            const note = typeof body.note === 'string' ? body.note.trim() : undefined
            if (scope === 'cluster' && !isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardClusterConfigToDataCenter<Record<string, unknown>>('config/reset?localOnly=1', 'POST', body)
              if (proxied) {
                runtime.store.set(KV.config.cluster, { $schema: 'rharness-config-v1', values: {}, meta: {} })
                layeredConfig.reload(true)
                sendJson(res, 200, { ...proxied, proxiedToDataCenter: true })
                return
              }
            }
            const result = layeredConfig.resetScope(scope, {
              ...(updatedBy ? { updatedBy } : {}),
              via,
              ...(note ? { note } : {}),
            })
            sendJson(res, 200, { ok: true, ...result, scopes: layeredConfig.scopes() })
            return
          }
        }

        if (sub.startsWith('datacenter-backup/')) {
          const forwardJsonToDataCenter = async <T>(path: string, method: 'GET' | 'POST', payload?: unknown): Promise<T | undefined> => {
            if (isLocalDataCenter()) return undefined
            const dc = findDataCenterPeer()
            if (!dc) return undefined
            const eps = [...new Set([...(dc.endpoints ?? []), dc.url])].filter(Boolean)
            for (const ep of eps) {
              try {
                const r = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/${path}`, {
                  method,
                  headers: {
                    'x-orchestrator-request': '1',
                    ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
                  },
                  ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
                  signal: AbortSignal.timeout(45_000),
                })
                if (r.ok) return (await r.json()) as T
              } catch {}
            }
            return undefined
          }

          if (req.method === 'GET' && sub === 'datacenter-backup/status') {
            if (!isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardJsonToDataCenter<Record<string, unknown>>('datacenter-backup/status?localOnly=1', 'GET')
              if (proxied) {
                sendJson(res, 200, { ...proxied, proxiedFromDataCenter: true, dataCenterName: findDataCenterPeer()?.name ?? null })
                return
              }
            }
            const backupCfg = getBackupCfg()
            const dcCfg = backupCfg.datacenter
            const backupDir = getDataCenterBackupDir(stateDir, dcCfg.dir)
            const snapshots = listDataCenterRollingSnapshots(stateDir, dcCfg.dir)
            const totalSnapshotBytes = snapshots.reduce((acc, s) => acc + s.sizeBytes, 0)
            const freeDiskMb = getFreeDiskSpaceMb(backupDir)
            const prunePreview = pruneDataCenterRollingSnapshots(stateDir, dcCfg.retention, {
              backupDir: dcCfg.dir,
              dryRun: true,
            })
            const preview = buildLiveBackupArchive('manual-export', dcCfg.includeSecrets)
            sendJson(res, 200, {
              isDataCenter: isLocalDataCenter(),
              dataCenterName: isLocalDataCenter() ? getDeviceIdentity().deviceName : (findDataCenterPeer()?.name ?? null),
              currentSummary: preview.payload.summary,
              snapshots,
              backupDir,
              totalSnapshotBytes,
              freeDiskMb,
              backupConfig: backupCfg,
              prunePreview: {
                removeCount: prunePreview.remove.length,
                reclaimBytes: prunePreview.totalBytesBefore - prunePreview.totalBytesAfter,
                protectedCount: prunePreview.protectedFiles.length,
              },
              configTraces: layeredConfig.trace('backup'),
              configScopes: layeredConfig.scopes(),
            })
            return
          }

          if (req.method === 'POST' && sub === 'datacenter-backup/snapshot') {
            const body = await readJsonBody(req, 64 * 1024).catch(() => ({} as Record<string, unknown>))
            if (!isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardJsonToDataCenter<Record<string, unknown>>('datacenter-backup/snapshot?localOnly=1', 'POST', body)
              if (proxied) {
                sendJson(res, 200, proxied)
                return
              }
            }
            const dcCfg = getDcBackupCfg()
            const includeSecrets = typeof body.includeSecrets === 'boolean' ? body.includeSecrets : dcCfg.includeSecrets
            const built = buildLiveBackupArchive('manual-snapshot', includeSecrets)
            const snapshot = writeDataCenterRollingSnapshot(stateDir, built.archiveGz, built.payload, dcCfg.retention, {
              backupDir: dcCfg.dir,
              filePrefix: dcCfg.filePrefix,
              payloadSha256: built.payloadSha256,
            })
            sendJson(res, 200, { ok: true, snapshot, snapshots: listDataCenterRollingSnapshots(stateDir, dcCfg.dir) })
            return
          }

          if (req.method === 'POST' && sub === 'datacenter-backup/prune') {
            const body = await readJsonBody(req, 64 * 1024).catch(() => ({} as Record<string, unknown>))
            const dryRun = body.dryRun === true
            if (!isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardJsonToDataCenter<Record<string, unknown>>('datacenter-backup/prune?localOnly=1', 'POST', { dryRun })
              if (proxied) {
                sendJson(res, 200, proxied)
                return
              }
            }
            const dcCfg = getDcBackupCfg()
            const plan = pruneDataCenterRollingSnapshots(stateDir, dcCfg.retention, {
              backupDir: dcCfg.dir,
              dryRun,
            })
            sendJson(res, 200, {
              ok: true,
              dryRun,
              plan,
              snapshots: listDataCenterRollingSnapshots(stateDir, dcCfg.dir),
            })
            return
          }

          if (req.method === 'GET' && sub === 'datacenter-backup/export') {
            const dcCfg = getDcBackupCfg()
            const secretsParam = url.searchParams.get('secrets')
            const includeSecrets = secretsParam === null ? dcCfg.includeSecrets : secretsParam !== '0'
            const snapshotFile = url.searchParams.get('snapshot')?.trim()
            if (!isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const dc = findDataCenterPeer()
              if (dc) {
                const eps = [...new Set([...(dc.endpoints ?? []), dc.url])].filter(Boolean)
                const qs = new URLSearchParams({ localOnly: '1', secrets: includeSecrets ? '1' : '0', ...(snapshotFile ? { snapshot: snapshotFile } : {}) })
                for (const ep of eps) {
                  try {
                    const r = await fetch(`${ep.replace(/\/+$/, '')}/orchestrator/standalone/datacenter-backup/export?${qs.toString()}`, {
                      headers: { 'x-orchestrator-request': '1' },
                      signal: AbortSignal.timeout(45_000),
                    })
                    if (r.ok) {
                      const buf = Buffer.from(await r.arrayBuffer())
                      const disp = r.headers.get('content-disposition') ?? `attachment; filename="${dcCfg.filePrefix}-backup-${new Date().toISOString().slice(0, 10)}.rhbak.gz"`
                      res.writeHead(200, {
                        'content-type': 'application/gzip',
                        'content-length': String(buf.length),
                        'content-disposition': disp,
                      })
                      res.end(buf)
                      return
                    }
                  } catch {}
                }
              }
            }
            let bytes: Buffer
            let downloadName: string
            if (snapshotFile) {
              const snap = readDataCenterRollingSnapshotBytes(stateDir, snapshotFile, dcCfg.dir)
              if (!snap) {
                sendJson(res, 404, { error: '找不到指定的备份快照文件' })
                return
              }
              bytes = snap
              downloadName = snapshotFile
            } else {
              const built = buildLiveBackupArchive('manual-export', includeSecrets)
              bytes = built.archiveGz
              downloadName = `${dcCfg.filePrefix}-backup-${built.payload.createdAt.slice(0, 10)}.rhbak.gz`
            }
            res.writeHead(200, {
              'content-type': 'application/gzip',
              'content-length': String(bytes.length),
              'content-disposition': `attachment; filename="${downloadName}"`,
            })
            res.end(bytes)
            return
          }

          if (req.method === 'POST' && sub === 'datacenter-backup/import') {
            const body = await readJsonBody(req, 80 * 1024 * 1024)
            const mode: 'merge' | 'replace' = body.mode === 'replace' ? 'replace' : 'merge'
            if (!isLocalDataCenter() && url.searchParams.get('localOnly') !== '1') {
              const proxied = await forwardJsonToDataCenter<Record<string, unknown>>('datacenter-backup/import?localOnly=1', 'POST', body)
              if (proxied) {
                // Also pull freshly restored state onto this node immediately so the caller sees it right away
                await pullPersonaStateFromDataCenter()
                sendJson(res, 200, proxied)
                return
              }
            }
            const dcCfg = getDcBackupCfg()
            let rawArchive: Buffer
            if (typeof body.snapshotFileName === 'string' && body.snapshotFileName.trim()) {
              const snap = readDataCenterRollingSnapshotBytes(stateDir, body.snapshotFileName.trim(), dcCfg.dir)
              if (!snap) {
                sendJson(res, 404, { error: '找不到指定的历史快照文件' })
                return
              }
              rawArchive = snap
            } else if (typeof body.archiveB64 === 'string' && body.archiveB64.trim()) {
              rawArchive = Buffer.from(body.archiveB64.trim(), 'base64')
            } else {
              sendJson(res, 400, { error: '需要提供备份包文件 (archiveB64) 或历史快照名 (snapshotFileName)' })
              return
            }
            const parsedPayload = parseDataCenterBackupArchive(rawArchive)
            const restored = restoreBackupPayloadLocally(parsedPayload, mode)
            sendJson(res, 200, {
              ok: true,
              mode,
              ...restored,
              snapshots: listDataCenterRollingSnapshots(stateDir, dcCfg.dir),
            })
            return
          }
        }

        // Model Configuration Profiles (Preset 1, 2, 3) & Peak/Off-Peak Time-Slot Scheduler endpoints
        if (req.method === 'GET' && sub === 'model-profiles') {
          sendJson(res, 200, resolveActiveRoleModels().profilesState)
          return
        }

        if (req.method === 'PUT' && sub === 'model-profiles') {
          const body = await readJsonBody(req, 1024 * 1024)
          const currentSettings = runtime.store.settings()
          const fallback = { eval: currentSettings.eval.model, executor: currentSettings.executor.model }
          const defaults = defaultModelProfilesConfig(fallback)
          const existing = runtime.store.get(KV.modelProfiles.config) ?? defaults
          const rawProfiles = Array.isArray(body.profiles) ? body.profiles as ModelProfilesConfig['profiles'] : existing.profiles
          const dayModeOverride = (
            body.dayModeOverride === 'auto' || body.dayModeOverride === 'force-workday' || body.dayModeOverride === 'force-holiday'
              ? body.dayModeOverride
              : (existing.dayModeOverride ?? 'auto')
          ) as DayModeOverride
          const customHolidays = Array.isArray(body.customHolidays)
            ? body.customHolidays.map(s => String(s).trim()).filter(Boolean)
            : (existing.customHolidays ?? [])
          const customWorkdays = Array.isArray(body.customWorkdays)
            ? body.customWorkdays.map(s => String(s).trim()).filter(Boolean)
            : (existing.customWorkdays ?? [])
          const nextConfig: ModelProfilesConfig = {
            activeProfileId: typeof body.activeProfileId === 'string' ? body.activeProfileId : existing.activeProfileId,
            dayModeOverride,
            customHolidays,
            customWorkdays,
            profiles: rawProfiles.map(p =>
              normalizeProfileGroup(p, defaults.profiles[0]!.eval.defaultModel, defaults.profiles[0]!.executor.defaultModel),
            ),
          }
          runtime.store.set(KV.modelProfiles.config, nextConfig)
          const resolved = resolveEffectiveModelProfile(nextConfig, fallback)
          runtime.store.saveSettings(SettingsSchema.parse({
            ...currentSettings,
            eval: { ...currentSettings.eval, model: resolved.evalModel },
            executor: { ...currentSettings.executor, model: resolved.executorModel },
          }))
          sendJson(res, 200, { config: nextConfig, ...resolved })
          return
        }

        // Decentralized Device Group endpoints (modeled after RHFiles `groups.rs` & `invitations.rs`)
        if (req.method === 'GET' && sub === 'device-group') {
          const identity = getDeviceIdentity()
          const packet = runtime.store.get(KV.deviceGroup.packet)
          const members = packet ? verifyAndExtractGroupMembers(packet) : []
          sendJson(res, 200, {
            identity: {
              deviceId: identity.deviceId,
              publicKeyB64: identity.publicKeyB64,
              deviceName: identity.deviceName,
              hostname: identity.hostname,
              ...(identity.tailscaleDnsName ? { tailscaleDnsName: identity.tailscaleDnsName } : {}),
              tailscaleIps: identity.tailscaleIps,
              lanIps: identity.lanIps,
              endpoints: identity.endpoints,
              tags: discoveryTags(identity.tags, members.some(m=>m.deviceId===identity.deviceId && m.tags.includes(DISCOVERY_TAG))),
              gitUrl: identity.gitUrl,
            },
            packet,
            members,
          })
          return
        }

        if (req.method === 'POST' && sub === 'device-group/create') {
          const body = await readJsonBody(req, 1024 * 1024)
          const identity = getDeviceIdentity()
          if (typeof body.deviceName === 'string' && body.deviceName.trim()) {
            identity.deviceName = body.deviceName.trim()
          }
          if (Array.isArray(body.tags)) {
            identity.tags = body.tags.map(t => String(t).trim()).filter(Boolean)
          }
          identity.tags = discoveryTags(identity.tags,false)
          runtime.store.set(KV.deviceGroup.identity, identity)
          const groupName = typeof body.groupName === 'string' && body.groupName.trim() ? body.groupName.trim() : 'RHarness 内网设备组'
          const packet = createDeviceGroup(identity, groupName)
          runtime.store.set(KV.deviceGroup.packet, packet)
          sendJson(res, 200, { packet, members: verifyAndExtractGroupMembers(packet), nodes: getRegisteredNodes() })
          return
        }

        // Retag this node in place: update identity tags, re-sign own group claims, broadcast
        // the refreshed packet. `数据中心` is exclusive — refuse a second data center while
        // another member still carries the tag (remove it there first, then add it here).
        if (req.method === 'POST' && sub === 'device-group/retag') {
          const body = await readJsonBody(req, 1024 * 1024)
          const identity = getDeviceIdentity()
          let tags: string[]
          if (Array.isArray(body.tags)) {
            tags = body.tags.map(t => String(t).trim()).filter(Boolean)
          } else {
            const add = Array.isArray(body.addTags) ? body.addTags.map(t => String(t).trim()).filter(Boolean) : []
            const remove = new Set(Array.isArray(body.removeTags) ? body.removeTags.map(t => String(t).trim()) : [])
            tags = [...identity.tags.filter(t => !remove.has(t)), ...add]
          }
          if (tags.includes(DISCOVERY_TAG) || (Array.isArray(body.removeTags) && body.removeTags.includes(DISCOVERY_TAG))) {
            sendJson(res,409,{error:'请在「主动发现 → 执行与数据」中分配专用标签。'})
            return
          }
          tags = [...new Set(tags)]
          if (tags.includes(DATA_CENTER_TAG) && !identity.tags.includes(DATA_CENTER_TAG)) {
            const packet0 = runtime.store.get(KV.deviceGroup.packet)
            const holder = packet0
              ? verifyAndExtractGroupMembers(packet0).find(m => m.deviceId !== identity.deviceId && m.tags.includes(DATA_CENTER_TAG))
              : undefined
            if (holder) {
              sendJson(res, 409, { error: `「${holder.deviceName}」已经是数据中心了；先在那台上移除「${DATA_CENTER_TAG}」标签，再给本机添加。` })
              return
            }
          }
          identity.tags = tags
          runtime.store.set(KV.deviceGroup.identity, identity)
          let packet = runtime.store.get(KV.deviceGroup.packet)
          if (packet) {
            packet = retagOwnClaims(packet, identity, tags)
            runtime.store.set(KV.deviceGroup.packet, packet)
            const updatedNodes = groupMembersToWorkerNodes(identity.deviceId, packet, runtime.store.get(KV.nodes.registry) ?? [])
            runtime.store.set(KV.nodes.registry, updatedNodes)
            void broadcastGroupPacketToPeers(identity.deviceId, packet)
          }
          sendJson(res, 200, { tags, nodes: getRegisteredNodes() })
          return
        }

        if (req.method === 'POST' && sub === 'device-group/invite') {
          const body = await readJsonBody(req, 1024 * 1024)
          const identity = getDeviceIdentity()
          let packet = runtime.store.get(KV.deviceGroup.packet)
          if (!packet) {
            packet = createDeviceGroup(identity, 'RHarness 内网设备组')
            runtime.store.set(KV.deviceGroup.packet, packet)
          }
          const invitation = createGroupInvitation(identity, packet, body.canInvite !== false)
          sendJson(res, 200, { ...invitation, groupId: packet.groupId, groupName: packet.groupName })
          return
        }

        if (req.method === 'POST' && sub === 'device-group/redeem') {
          const body = await readJsonBody(req, 1024 * 1024)
          const identity = getDeviceIdentity()
          const packet = runtime.store.get(KV.deviceGroup.packet)
          if (!packet) throw new Error('本机尚未创建设备组')
          const updated = redeemGroupInvitation(
            identity,
            packet,
            String(body.token ?? ''),
            body.request as DeviceJoinRequest,
          )
          runtime.store.set(KV.deviceGroup.packet, updated)
          const updatedNodes = groupMembersToWorkerNodes(identity.deviceId, updated, runtime.store.get(KV.nodes.registry) ?? [])
          runtime.store.set(KV.nodes.registry, updatedNodes)
          void broadcastGroupPacketToPeers(identity.deviceId, updated)
          sendJson(res, 200, { packet: updated, members: verifyAndExtractGroupMembers(updated) })
          return
        }

        if (req.method === 'POST' && sub === 'device-group/join') {
          const body = await readJsonBody(req, 1024 * 1024)
          const uri = String(body.uri ?? '').trim()
          const identity = getDeviceIdentity()
          if (typeof body.deviceName === 'string' && body.deviceName.trim()) {
            identity.deviceName = body.deviceName.trim()
          }
          if (Array.isArray(body.tags)) {
            identity.tags = body.tags.map(t => String(t).trim()).filter(Boolean)
          } else if (typeof body.tags === 'string' && body.tags.trim()) {
            identity.tags = body.tags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean)
          }
          identity.tags = discoveryTags(identity.tags,false)
          runtime.store.set(KV.deviceGroup.identity, identity)
          const invitation = parseInvitationUri(uri)
          const joinReq = createJoinRequest(identity)
          let joinedPacket: DeviceGroupPacket | undefined
          let lastError = '无法连接邀请设备'
          for (const ep of invitation.endpoints) {
            try {
              const targetUrl = `${ep.replace(/\/+$/, '')}/orchestrator/standalone/device-group/redeem`
              const resp = await fetch(targetUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
                body: JSON.stringify({ token: invitation.token, request: joinReq }),
                signal: AbortSignal.timeout(8000),
              })
              const data = await resp.json() as { packet?: DeviceGroupPacket; error?: string }
              if (!resp.ok) throw new Error(data.error ?? `HTTP ${resp.status}`)
              if (data.packet) {
                const claims = verifyAndExtractGroupMembers(data.packet)
                if (data.packet.groupId !== invitation.groupId ||
                    !claims.some(member => member.deviceId === invitation.deviceId) ||
                    !claims.some(member => member.publicKeyB64 === identity.publicKeyB64)) throw new Error('Returned group does not match this invitation')
                joinedPacket = data.packet
                break
              }
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err)
            }
          }
          if (!joinedPacket) throw new Error(lastError)
          runtime.store.set(KV.deviceGroup.packet, joinedPacket)
          const updatedNodes = groupMembersToWorkerNodes(identity.deviceId, joinedPacket, runtime.store.get(KV.nodes.registry) ?? [])
          runtime.store.set(KV.nodes.registry, updatedNodes)
          sendJson(res, 200, {
            packet: joinedPacket,
            members: verifyAndExtractGroupMembers(joinedPacket),
            nodes: getRegisteredNodes(),
          })
          return
        }

        if (req.method === 'POST' && sub === 'device-group/sync') {
          const body = await readJsonBody(req, 1024 * 1024)
          const incoming = body.packet as DeviceGroupPacket
          const members = verifyAndExtractGroupMembers(incoming)
          const identity = getDeviceIdentity()
          const current = runtime.store.get(KV.deviceGroup.packet)
          const rootKey = (packet: DeviceGroupPacket) => verifySignedClaim(packet.root).publicKeyB64
          if (!current || current.groupId !== incoming.groupId || rootKey(current) !== rootKey(incoming)) throw new Error('Join the device group locally before accepting updates')
          guardDiscoveryRoot(current,incoming)
          if (!members.some(m => m.deviceId === identity.deviceId && m.publicKeyB64 === identity.publicKeyB64)) {
            throw new Error('同步的设备组证明不包含本机身份')
          }
          runtime.store.set(KV.deviceGroup.packet, incoming)
          const updatedNodes = groupMembersToWorkerNodes(identity.deviceId, incoming, runtime.store.get(KV.nodes.registry) ?? [])
          runtime.store.set(KV.nodes.registry, updatedNodes)
          sendJson(res, 200, { ok: true, members, nodes: getRegisteredNodes() })
          return
        }

        // Distributed LAN Worker Nodes registry endpoints
        if (req.method === 'GET' && sub === 'nodes') {
          sendJson(res, 200, { nodes: getRegisteredNodes() })
          return
        }

        if (req.method === 'POST' && sub === 'nodes') {
          const body = await readJsonBody(req, 1024 * 1024)
          const id = String(body.id ?? '').trim()
          const name = String(body.name ?? id).trim()
          const nodeUrl = String(body.url ?? '').trim()
          if (!id || id === 'local') throw new Error('Node ID is required and cannot be "local"')
          if (!nodeUrl) throw new Error('Node URL is required (e.g. http://192.168.1.20:4318)')
          const tags = Array.isArray(body.tags)
            ? body.tags.map(t => String(t).trim()).filter(Boolean)
            : typeof body.tags === 'string'
              ? body.tags.split(/[\s,]+/).map(t => t.trim()).filter(Boolean)
              : []
          if (tags.includes(DISCOVERY_TAG)) {
            sendJson(res,409,{error:'请在「主动发现 → 执行与数据」中分配专用标签。'})
            return
          }
          const gitUrl = typeof body.gitUrl === 'string' && body.gitUrl.trim() ? body.gitUrl.trim() : undefined
          const nodeHostname = typeof body.hostname === 'string' && body.hostname.trim() ? body.hostname.trim() : undefined
          const tailscaleDnsName = typeof body.tailscaleDnsName === 'string' && body.tailscaleDnsName.trim() ? body.tailscaleDnsName.trim() : undefined
          const tailscaleIps = Array.isArray(body.tailscaleIps)
            ? body.tailscaleIps.map(ip => String(ip).trim()).filter(Boolean)
            : typeof body.tailscaleIps === 'string'
              ? body.tailscaleIps.split(/[\s,]+/).map(ip => ip.trim()).filter(Boolean)
              : []
          const lanIps = Array.isArray(body.lanIps)
            ? body.lanIps.map(ip => String(ip).trim()).filter(Boolean)
            : typeof body.lanIps === 'string'
              ? body.lanIps.split(/[\s,]+/).map(ip => ip.trim()).filter(Boolean)
              : []
          const candidateEndpoints = buildNodeCandidateEndpoints({
            url: nodeUrl,
            hostname: nodeHostname || id,
            tailscaleDnsName,
            tailscaleIps,
            lanIps,
          })
          const status: 'online' | 'offline' = body.status === 'offline' ? 'offline' : 'online'
          const existing = (runtime.store.get(KV.nodes.registry) ?? []).filter(n => n.id !== 'local' && n.id !== id)
          const record: WorkerNodeRecord = {
            id,
            name: name || id,
            url: candidateEndpoints[0] ?? nodeUrl,
            endpoints: candidateEndpoints,
            ...(nodeHostname ? { hostname: nodeHostname } : {}),
            ...(tailscaleDnsName ? { tailscaleDnsName } : {}),
            ...(tailscaleIps.length ? { tailscaleIps } : {}),
            ...(lanIps.length ? { lanIps } : {}),
            tags,
            status,
            ...(gitUrl ? { gitUrl } : {}),
            lastSeenAt: new Date().toISOString(),
          }
          existing.push(record)
          runtime.store.set(KV.nodes.registry, existing)
          sendJson(res, 200, { node: record, nodes: getRegisteredNodes() })
          return
        }

        if (req.method === 'DELETE' && sub.startsWith('nodes/')) {
          const nodeId = decodeURIComponent(sub.slice('nodes/'.length))
          if (nodeId === 'local') throw new Error('Cannot remove the built-in local node')
          const existing = (runtime.store.get(KV.nodes.registry) ?? []).filter(n => n.id !== nodeId)
          runtime.store.set(KV.nodes.registry, existing)
          sendJson(res, 200, { nodes: getRegisteredNodes() })
          return
        }

        // Execute a personal business skill locally on this node (the hub) or proxy to the hub
        if (req.method === 'HEAD' && sub === 'personal-skills/execute') {
          if (!hasPersonalTarget() || !isPluginEnabled('dsh-personal-skills')) { res.writeHead(404); res.end(); return }
          res.writeHead(200, { 'x-personal-target': localPersonalTarget() })
          res.end()
          return
        }
        if (req.method === 'POST' && sub === 'personal-skills/execute') {
          const body = await readJsonBody(req, 512 * 1024)
          const toolName = String(body.name ?? '').trim()
          const toolArgs = (typeof body.args === 'object' && body.args !== null ? body.args : {}) as Record<string, unknown>
          if (!toolName) throw new Error('Personal skill tool name is required')
          if (body.expectedTarget && body.expectedTarget !== localPersonalTarget()) throw new Error('Connector account changed')
          if (needsWriteReview(toolName, toolArgs)) {
            const target = localPersonalTarget()
            const proof = body.proof as PeerOperation | undefined
            const content = [toolName, target, toolArgs]
            if (!proof || body.expectedTarget !== target || !validOperation(proof, 'connector-write', content, trustedPeers())) {
              sendJson(res, 403, { error: 'A reviewed write from a paired device is required' }); return
            }
            const key = proof.issuer + '/' + proof.key, digest = sha256Hex(JSON.stringify(content))
            const receipt = body.receiptOnly === true ? workspaceRecords().operation(key, digest)
              : await workspaceRecords().performOnce(key, digest, () => executePersonalSkillLocal(toolName, toolArgs))
            if (receipt?.state !== 'done') { sendJson(res, 409, { error: 'Check the destination before retrying', state: receipt?.state ?? 'unknown' }); return }
            sendJson(res, 200, { ok: true, result: receipt.result }); return
          }
          const result = await executePersonalSkillLocal(toolName, toolArgs)
          sendJson(res, 200, { ok: true, result })
          return
        }

        if (req.method === 'POST' && sub === 'worker-node/pull') {
          const { proof, known, update } = await readJsonBody(req, 24 * 1024 * 1024)
          if (!proof || typeof proof !== 'object' || (known !== null && (typeof known !== 'string' || !/^[a-f0-9]{64}$/.test(known)))) {
            sendJson(res, 400, { error: 'Invalid pull request' }); return
          }
          try {
            const offer = pullMailbox().exchange(getDeviceIdentity(), trustedPeers(), proof as PeerOperation, known, update)
            sendJson(res, 200, { offer })
          } catch { sendJson(res, 403, { error: 'Pull proof or receipt rejected' }) }
          return
        }
        if (req.method === 'HEAD' && sub === 'worker-node/execute') {
          res.writeHead(200, { 'x-turn-peer': getDeviceIdentity().deviceId, 'x-turn-protocol': '1' })
          res.end()
          return
        }
        // Execute a distributed Worker turn on this machine when dispatched by a Hub node
        if (req.method === 'POST' && sub === 'worker-node/execute') {
          const mode = url.searchParams.get('receipt')
          const key = req.headers['x-turn-receipt']
          const after = Number(url.searchParams.get('after') ?? 0)
          if (mode && (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !['read', 'start'].includes(mode) || !Number.isSafeInteger(after) || after < 0)) {
            sendJson(res, 400, { error: 'Invalid turn receipt request' })
            return
          }
          if (mode === 'read') {
            const receipt = receipts().read(key as string, after)
            sendJson(res, receipt ? 200 : 404, receipt ?? { error: 'Unknown receipt' })
            return
          }
          const body = await readJsonBody(req, 14 * 1024 * 1024) as unknown as RemoteTurnRequestBody
          if (!localOperator) {
            const raw = req.headers['x-turn-proof']
            const proof = typeof raw === 'string' ? JSON.parse(Buffer.from(raw, 'base64url').toString()) as PeerOperation : undefined
            if (!proof || proof.key !== key || !validOperation(proof, 'worker-turn', [getDeviceIdentity().deviceId,body], trustedPeers())) {
              sendJson(res, 403, { error: 'A signed dispatch from a paired hub is required' }); return
            }
          }
          const execute = (onEvent?: (event: { type: string; data: unknown }) => void) => runRemote(body, onEvent)
          if (mode === 'start') {
            const accepted = receipts().start(key as string, body, execute)
            sendJson(res, accepted ? 200 : 409, accepted ? receipts().read(key as string, after) : { error: 'Turn request changed after dispatch' })
          } else sendJson(res, 200, await execute())
          return
        }

        // Get only Session events added after a client cursor; this is polled by the live console.
         if (req.method === 'GET' && sub.startsWith('sessions/') && sub.endsWith('/events')) {
           const sessionId = decodeURIComponent(sub.slice('sessions/'.length, -'/events'.length))
           const after = Number(url.searchParams.get('after') ?? '0')
           const events = host.getSessionEvents(sessionId, Number.isFinite(after) ? after : 0)
           if (!events) { sendJson(res, 404, { error: 'Session not found' }); return }
           sendJson(res, 200, events)
           return
         }

         // Get session detail (events, tools, system prompt)
        if (req.method === 'GET' && sub.startsWith('sessions/')) {
          const sessionId = decodeURIComponent(sub.slice('sessions/'.length))
          const detail = host.getSessionDetail(sessionId)
          if (!detail) { sendJson(res, 404, { error: 'Session not found' }); return }
          sendJson(res, 200, detail)
          return
        }

        // Execute a tool inside a session (Human-as-Orchestrator / Human-as-Worker or manual debugging)
        if (req.method === 'POST' && sub.endsWith('/tool') && sub.startsWith('sessions/')) {
          const sessionId = decodeURIComponent(sub.slice('sessions/'.length, -'/tool'.length))
          const body = await readJsonBody(req, 20 * 1024 * 1024)
          const toolName = String(body.name ?? '')

          const callback = typeof body.callbackToken === 'string' ? body.callbackToken : undefined
          if (callback) {
            const grant = runtime.store.get(KV.nodes.dispatch(sessionId))
            if (!grant || !grant.expiresAt || Date.now() >= grant.expiresAt || sha256Hex(callback) !== grant.digest || !grant.tools.includes(toolName) || !/^[a-f0-9]{48}$/.test(String(body.operationKey))) {
              sendJson(res, 403, { error: 'Invalid dispatch tool grant' }); return
            }
          } else if (!sameOrigin(req, actualPort)) {
            sendJson(res, 403, { error: 'A session tool grant is required' }); return
          }
          const applyTool = async () => {
            // If a remote worker node attached its git bundle and/or synced files with `orchestrator_report`,
            // sync them into the Hub's repository and local ticket worktree BEFORE running `orchestrator_report`
            // so that when `Eval` wakes up immediately on `ready`, the commits and files are already on the Hub!
            if (
              sessionId.startsWith('worker-') &&
              (typeof body.gitBundleB64 === 'string' || Array.isArray(body.syncedFiles))
            ) {
              const ticketId = sessionId.slice('worker-'.length)
              const ticket = runtime.store.tickets.get(ticketId)
              const branch = typeof body.branch === 'string' ? body.branch : ''
              const gitSource = String(body.worktreeDir ?? body.repoRoot ?? 'remote')
              const synced = syncRemoteNodeGitBranch({
                hubRepoRoot: process.cwd(),
                remoteGitSource: gitSource,
                branch,
                ...(ticket?.title ? { title: ticket.title } : {}),
                ...(typeof body.gitBundleB64 === 'string' ? { gitBundleB64: body.gitBundleB64 } : {}),
                ...(ticket?.execution?.directory ? { localWorktreeDir: ticket.execution.directory } : {}),
                ...(Array.isArray(body.syncedFiles) ? { syncedFiles: body.syncedFiles as RemoteSyncedFile[] } : {}),
              })
              const existingAssigned = runtime.store.get(KV.nodes.ticketNode(ticketId))
              if (existingAssigned) {
                runtime.store.set(KV.nodes.ticketNode(ticketId), {
                  ...existingAssigned,
                  gitSource,
                  ...(branch ? { branch } : {}),
                  synced: synced.merged,
                })
              }
            }

            const result = await host.executeSessionTool(sessionId, toolName, body.args ?? {})
            await runtime.pump()
            if (toolName === 'orchestrator_report') tryAutoMergeTicket(sessionId)
            return result
          }
          if (callback) {
            const receipt = await workspaceRecords().performOnce('tool/' + sha256Hex(callback) + '/' + String(body.operationKey),
              sha256Hex(JSON.stringify([toolName,body.args])), applyTool)
            if (receipt.state !== 'done') { sendJson(res, 409, { error: 'Tool invocation already in progress or outcome uncertain' }); return }
            sendJson(res, 200, { result: receipt.result })
          } else sendJson(res, 200, { result: await applyTool() })
          return
        }

        // Append an assistant reply / finish turn for a session
        if (req.method === 'POST' && sub.endsWith('/reply') && sub.startsWith('sessions/')) {
          const sessionId = decodeURIComponent(sub.slice('sessions/'.length, -'/reply'.length))
          const body = await readJsonBody(req, 14 * 1024 * 1024)
          await host.appendAssistantReply(sessionId, String(body.text ?? ''), body.endTurn !== false)
          await runtime.pump()
          sendJson(res, 200, { ok: true })
          return
        }

        // Inspect or merge a Ticket's Git worktree back into the main repository branch
        if (req.method === 'GET' && sub.startsWith('tickets/') && sub.endsWith('/worktree')) {
          const ticketId = decodeURIComponent(sub.slice('tickets/'.length, -'/worktree'.length))
          const ticket = runtime.store.tickets.get(ticketId)
          if (!ticket) { sendJson(res, 404, { error: 'Ticket not found' }); return }
          sendJson(res, 200, inspectTicketWorktree(process.cwd(), ticket.execution?.directory))
          return
        }

        if (req.method === 'POST' && sub.startsWith('tickets/') && sub.endsWith('/worktree/merge')) {
          const ticketId = decodeURIComponent(sub.slice('tickets/'.length, -'/worktree/merge'.length))
          const ticket = runtime.store.tickets.get(ticketId)
          if (!ticket) { sendJson(res, 404, { error: 'Ticket not found' }); return }
          const body = await readJsonBody(req, 14 * 1024 * 1024)
          const result = mergeTicketWorktree(process.cwd(), ticket.execution?.directory, {
            title: ticket.title,
            commitDirty: body.commitDirty !== false,
            push: body.push === true,
          })
          sendJson(res, 200, result)
          return
        }

        // Refresh local DSH + Codex model catalog on demand
        if (req.method === 'POST' && sub === 'models/refresh') {
          const catalog = await host.refreshCatalog()
          sendJson(res, 200, catalog)
          return
        }

        // Markdown Document Catalog & Cross-Node Reader (`/orchestrator/standalone/markdown/list` & `markdown/read`)
        if (req.method === 'GET' && sub === 'markdown/list') {
          const repoRoot = process.cwd()
          const localHostname = getDeviceIdentity().deviceName
          const items: {
            path: string
            title: string
            group: 'artifacts' | 'worktree' | 'docs'
            size: number
            updatedAt: string
            nodeName: string
          }[] = []
          const seenPaths = new Set<string>()

          const extractMdTitle = (fullPath: string, fallback: string): string => {
            try {
              const head = readFileSync(fullPath, 'utf8').slice(0, 1500)
              const m = /^#\s+(.+)$/m.exec(head)
              return m?.[1]?.trim() || fallback
            } catch {
              return fallback
            }
          }

          const addMdFile = (fullPath: string, group: 'artifacts' | 'worktree' | 'docs', displayPath?: string) => {
            try {
              if (!existsSync(fullPath)) return
              const st = statSync(fullPath)
              if (!st.isFile()) return
              const rel = (displayPath ?? relative(repoRoot, fullPath)).replaceAll('\\', '/')
              if (seenPaths.has(rel)) return
              seenPaths.add(rel)
              items.push({
                path: rel,
                title: extractMdTitle(fullPath, basename(fullPath)),
                group,
                size: st.size,
                updatedAt: st.mtime.toISOString(),
                nodeName: localHostname,
              })
            } catch {}
          }

          // 1. `.artifacts/*.md`
          const artifactsDir = join(repoRoot, '.artifacts')
          if (existsSync(artifactsDir)) {
            for (const name of readdirSync(artifactsDir)) {
              if (name.toLowerCase().endsWith('.md')) {
                addMdFile(join(artifactsDir, name), 'artifacts', `.artifacts/${name}`)
              }
            }
          }

          // 2. Ticket worktree `.artifacts/*.md` (under `stateDir/work` and `stateDir/remote-work`)
          for (const wtRootName of ['work', 'remote-work']) {
            const wtRoot = join(stateDir, wtRootName)
            if (!existsSync(wtRoot)) continue
            try {
              for (const slug of readdirSync(wtRoot)) {
                const subArt = join(wtRoot, slug, '.artifacts')
                if (!existsSync(subArt)) continue
                for (const name of readdirSync(subArt)) {
                  if (name.toLowerCase().endsWith('.md')) {
                    addMdFile(join(subArt, name), 'worktree')
                  }
                }
              }
            } catch {}
          }

          // 3. Root `README.md`, `SETUP.md`, `AGENTS.md` and `docs/*.md`
          for (const rootDoc of ['README.md', 'SETUP.md', 'AGENTS.md']) {
            addMdFile(join(repoRoot, rootDoc), 'docs', rootDoc)
          }
          const docsDir = join(repoRoot, 'docs')
          if (existsSync(docsDir)) {
            for (const name of readdirSync(docsDir).sort()) {
              if (name.toLowerCase().endsWith('.md')) {
                addMdFile(join(docsDir, name), 'docs', `docs/${name}`)
              }
            }
          }

          sendJson(res, 200, { items })
          return
        }

        if (req.method === 'GET' && (sub === 'markdown/read' || sub === 'markdown/asset')) {
          const isAsset = sub === 'markdown/asset'
          const rawPath = String(url.searchParams.get('path') ?? '').trim()
          const rawBase = String(url.searchParams.get('base') ?? '').trim()
          const nodeHint = String(url.searchParams.get('node') ?? '').trim().toLowerCase()
          const localOnly = url.searchParams.get('localOnly') === '1'
          if (!rawPath) {
            sendJson(res, 400, { error: 'Path is required' })
            return
          }

          const normalizeUserPath = (value: string): string => {
            let s = value.trim()
            if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
            if (/^file:\/\//i.test(s)) {
              s = s.replace(/^file:\/\//i, '')
              if (/^\/[a-zA-Z]:[\\/]/.test(s)) s = s.slice(1)
            }
            try { s = decodeURIComponent(s) } catch {}
            if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
            return s.trim()
          }

          let cleanPath = rawPath.trim()
          let focusLine: number | undefined
          const hashMatch = /^([^#]+)#L(\d+)(?:-L?\d+)?$/i.exec(cleanPath)
          if (hashMatch) {
            cleanPath = hashMatch[1]!.trim()
            focusLine = Number(hashMatch[2])
          } else if (cleanPath.includes('#')) {
            cleanPath = cleanPath.split('#')[0]!.trim()
          }
          cleanPath = normalizeUserPath(cleanPath)
          const innerHash = /^([^#]+)#L(\d+)(?:-L?\d+)?$/i.exec(cleanPath)
          if (innerHash) {
            cleanPath = innerHash[1]!.trim()
            focusLine = focusLine ?? Number(innerHash[2])
          } else if (cleanPath.includes('#')) {
            cleanPath = cleanPath.split('#')[0]!.trim()
          }
          const lineMatch = /^(.+?\.[a-z0-9]{1,12}):(\d+)(?:-\d+)?$/i.exec(cleanPath)
          if (lineMatch) {
            cleanPath = lineMatch[1]!
            focusLine = focusLine ?? Number(lineMatch[2])
          }

          const cleanBase = rawBase ? normalizeUserPath(rawBase) : ''
          const lowerBaseName = basename(cleanPath.replaceAll('\\', '/')).toLowerCase()
          const forbiddenName =
            lowerBaseName === '.env' ||
            lowerBaseName.startsWith('.env.') ||
            lowerBaseName === '.credentials.yaml' ||
            lowerBaseName === 'id_rsa' ||
            lowerBaseName === 'id_ed25519' ||
            lowerBaseName === 'ntuser.dat' ||
            lowerBaseName === 'passwd' ||
            lowerBaseName === 'shadow' ||
            /\.(?:pem|key|p12|pfx|token|sqlite|sqlite-wal|sqlite-shm|db)$/i.test(lowerBaseName)
          if (forbiddenName) {
            sendJson(res, 403, { error: 'Forbidden sensitive file path' })
            return
          }
          if (!cleanBase && cleanPath.includes('..')) {
            sendJson(res, 400, { error: 'Disallowed or unsafe document path' })
            return
          }

          const READABLE_TEXT_EXTS = new Set([
            '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.log',
            '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.cs', '.go', '.cpp', '.cc',
            '.c', '.h', '.hpp', '.java', '.kt', '.css', '.scss', '.html', '.htm', '.xml', '.sql',
            '.sh', '.ps1', '.bat', '.ini', '.cfg', '.conf',
          ])
          const ASSET_MIME: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml',
            '.bmp': 'image/bmp',
            '.avif': 'image/avif',
            '.ico': 'image/x-icon',
            '.mp4': 'video/mp4',
            '.webm': 'video/webm',
            '.mov': 'video/quicktime',
            '.m4v': 'video/mp4',
            '.ogv': 'video/ogg',
            '.mkv': 'video/x-matroska',
            '.3gp': 'video/3gpp',
            '.mp3': 'audio/mpeg',
            '.wav': 'audio/wav',
            '.ogg': 'audio/ogg',
            '.m4a': 'audio/mp4',
            '.flac': 'audio/flac',
            '.pdf': 'application/pdf',
            '.zip': 'application/zip',
            '.doc': 'application/msword',
            '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.xls': 'application/vnd.ms-excel',
            '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            '.ppt': 'application/vnd.ms-powerpoint',
            '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            '.md': 'text/markdown; charset=utf-8',
            '.markdown': 'text/markdown; charset=utf-8',
            '.txt': 'text/plain; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.csv': 'text/csv; charset=utf-8',
            '.html': 'text/html; charset=utf-8',
            '.xml': 'application/xml; charset=utf-8',
            '.yaml': 'text/yaml; charset=utf-8',
            '.yml': 'text/yaml; charset=utf-8',
            '.log': 'text/plain; charset=utf-8',
          }

          const ext = extname(cleanPath).toLowerCase()
          if (isAsset) {
            if (!ASSET_MIME[ext]) {
              sendJson(res, 400, { error: `不支持的媒体或附件格式：${ext || '(无扩展名)'}` })
              return
            }
          } else {
            if (!READABLE_TEXT_EXTS.has(ext)) {
              sendJson(res, 400, { error: 'Only safe .md or text/code document paths are allowed' })
              return
            }
          }

          // Direct SiYuan document virtual path: `siyuan/<instance>/<docId>.md`
          if (!isAsset) {
            const siyuanMatch = /^siyuan\/(siyuan|siyuan-rh)\/([0-9a-z-]+)\.md$/i.exec(cleanPath.replaceAll('\\', '/'))
            if (siyuanMatch) {
              const inst = siyuanMatch[1]!.toLowerCase()
              const docId = siyuanMatch[2]!
              const syOut = (await executePersonalSkillWithRemoteFallback(
                'siyuan_read',
                { instance: inst, id: docId },
                getRegisteredNodes,
              )) as { ok?: boolean; content?: string; hpath?: string; instanceLabel?: string; error?: string }
              if (syOut?.ok && typeof syOut.content === 'string') {
                const cleanContent = syOut.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '')
                sendJson(res, 200, {
                  path: cleanPath,
                  resolvedPath: `${syOut.instanceLabel ?? inst}: ${syOut.hpath ?? docId}`,
                  title: syOut.hpath ? syOut.hpath.replace(/^\/+/, '') : docId,
                  content: cleanContent,
                  size: Buffer.byteLength(cleanContent, 'utf8'),
                  updatedAt: new Date().toISOString(),
                  sourceNode: syOut.instanceLabel ?? `tc:${inst}`,
                })
                return
              }
              sendJson(res, 404, { error: syOut?.error ?? `未找到思源文档：${docId}` })
              return
            }
          }

          const repoRoot = process.cwd()
          const normalized = cleanPath.replaceAll('\\', '/')
          const baseName = basename(normalized)

          const localCandidates: string[] = []
          const winAbs = /^[a-zA-Z]:[\\/]/.test(cleanPath)
          if (isAbsolute(cleanPath) || winAbs) {
            localCandidates.push(cleanPath)
          } else if (cleanBase) {
            const baseDir = existsSync(cleanBase) && statSync(cleanBase).isDirectory() ? cleanBase : dirname(cleanBase)
            localCandidates.push(resolve(baseDir, cleanPath))
          }
          localCandidates.push(
            cleanPath,
            resolve(repoRoot, cleanPath),
            resolve(stateDir, cleanPath),
            join(repoRoot, '.artifacts', baseName),
            join(repoRoot, 'docs', baseName),
          )
          const rharnessIdx = normalized.toLowerCase().indexOf('/rharness/')
          if (rharnessIdx >= 0) {
            const afterRharness = normalized.slice(rharnessIdx + '/rharness/'.length)
            localCandidates.unshift(resolve(repoRoot, afterRharness))
            if (afterRharness.includes('/remote-work/')) {
              localCandidates.push(resolve(repoRoot, afterRharness.replace('/remote-work/', '/work/')))
            } else if (afterRharness.includes('/work/')) {
              localCandidates.push(resolve(repoRoot, afterRharness.replace('/work/', '/remote-work/')))
            }
          }

          const tryLocal = (): boolean => {
            for (const candidate of [...new Set(localCandidates)]) {
              try {
                if (!existsSync(candidate)) continue
                const st = statSync(candidate)
                if (!st.isFile()) continue
                if (isAsset) {
                  const mime = ASSET_MIME[ext]!
                  const headers: Record<string, string | number> = {
                    'content-type': mime,
                    'accept-ranges': 'bytes',
                    'cache-control': 'private, max-age=30',
                    'x-content-type-options': 'nosniff',
                  }
                  if (ext === '.svg' || ext === '.html') {
                    headers['content-security-policy'] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
                  }
                  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
                  const rangeMatch = rangeHeader ? /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim()) : null
                  if (rangeMatch && st.size > 0) {
                    let start = rangeMatch[1] ? Number(rangeMatch[1]) : 0
                    let end = rangeMatch[2] ? Number(rangeMatch[2]) : st.size - 1
                    if (!rangeMatch[1] && rangeMatch[2]) {
                      const suffix = Number(rangeMatch[2])
                      start = Math.max(0, st.size - suffix)
                      end = st.size - 1
                    }
                    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
                      res.writeHead(416, { 'content-range': `bytes */${st.size}` })
                      res.end()
                      return true
                    }
                    end = Math.min(end, st.size - 1)
                    headers['content-range'] = `bytes ${start}-${end}/${st.size}`
                    headers['content-length'] = end - start + 1
                    res.writeHead(206, headers)
                    createReadStream(candidate, { start, end }).pipe(res)
                  } else {
                    headers['content-length'] = st.size
                    res.writeHead(200, headers)
                    createReadStream(candidate).pipe(res)
                  }
                  return true
                }
                if (st.size > 4 * 1024 * 1024) {
                  sendJson(res, 413, { error: '文档超过 4 MB 阅读上限，请使用资产链接下载查看' })
                  return true
                }
                const content = readFileSync(candidate, 'utf8')
                const rel = relative(repoRoot, candidate).replaceAll('\\', '/')
                sendJson(res, 200, {
                  path: rel.startsWith('..') ? normalized : rel,
                  resolvedPath: candidate.replaceAll('\\', '/'),
                  title: (ext === '.md' || ext === '.markdown' ? (/^#\s+(.+)$/m.exec(content.slice(0, 1500))?.[1]?.trim()) : undefined) || baseName,
                  content,
                  ext,
                  size: st.size,
                  updatedAt: st.mtime.toISOString(),
                  sourceNode: getDeviceIdentity().deviceName,
                  ...(focusLine !== undefined ? { focusLine } : {}),
                })
                return true
              } catch {}
            }
            return false
          }

          const localIdentity = getDeviceIdentity()
          const hintedRemote =
            !localOnly &&
            Boolean(nodeHint) &&
            !localIdentity.deviceName.toLowerCase().includes(nodeHint) &&
            localIdentity.deviceId.toLowerCase() !== nodeHint

          if (!hintedRemote && tryLocal()) return

          // Query online remote Worker Nodes (prioritizing hinted node)
          if (!localOnly) {
            const remoteNodes = getRegisteredNodes()
              .filter(n => n.id !== 'local' && n.status === 'online' && n.url !== 'local' && n.url !== '')
              .sort((a, b) => {
                const aHit = nodeHint && (a.name.toLowerCase().includes(nodeHint) || a.id.toLowerCase() === nodeHint || a.deviceId?.toLowerCase() === nodeHint) ? 1 : 0
                const bHit = nodeHint && (b.name.toLowerCase().includes(nodeHint) || b.id.toLowerCase() === nodeHint || b.deviceId?.toLowerCase() === nodeHint) ? 1 : 0
                return bHit - aHit
              })
            const qs = new URLSearchParams({ path: cleanPath, localOnly: '1' })
            if (cleanBase) qs.set('base', cleanBase)
            for (const node of remoteNodes) {
              for (const ep of buildNodeCandidateEndpoints(node)) {
                try {
                  const baseUrl = ep.replace(/\/+$/, '')
                  const reqHeaders: Record<string, string> = { 'x-orchestrator-request': '1' }
                  if (isAsset && typeof req.headers.range === 'string') reqHeaders.range = req.headers.range
                  const remoteRes = await fetch(
                    `${baseUrl}/orchestrator/standalone/${sub}?${qs.toString()}`,
                    {
                      headers: reqHeaders,
                      signal: AbortSignal.timeout(isAsset ? 30_000 : 6_000),
                    },
                  )
                  if (remoteRes.ok || remoteRes.status === 206) {
                    if (isAsset) {
                      const outHeaders: Record<string, string> = {
                        'content-type': remoteRes.headers.get('content-type') ?? ASSET_MIME[ext]!,
                        'accept-ranges': remoteRes.headers.get('accept-ranges') ?? 'bytes',
                        'cache-control': 'private, max-age=30',
                        'x-content-type-options': 'nosniff',
                      }
                      const cr = remoteRes.headers.get('content-range')
                      const cl = remoteRes.headers.get('content-length')
                      const csp = remoteRes.headers.get('content-security-policy')
                      if (cr) outHeaders['content-range'] = cr
                      if (cl) outHeaders['content-length'] = cl
                      if (csp) outHeaders['content-security-policy'] = csp
                      res.writeHead(remoteRes.status, outHeaders)
                      if (remoteRes.body) {
                        Readable.fromWeb(remoteRes.body as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(res)
                      } else {
                        res.end(Buffer.from(await remoteRes.arrayBuffer()))
                      }
                      return
                    }
                    const data = await remoteRes.json() as {
                      path: string
                      resolvedPath: string
                      title: string
                      content: string
                      ext?: string
                      size: number
                      updatedAt: string
                      sourceNode?: string
                    }
                    sendJson(res, 200, {
                      ...data,
                      sourceNode: data.sourceNode ?? node.name,
                      ...(focusLine !== undefined ? { focusLine } : {}),
                    })
                    return
                  }
                } catch {}
              }
            }
          }
          if (hintedRemote && tryLocal()) return

          sendJson(res, 404, { error: `未找到文件：${cleanPath}` })
          return
        }

        // Update machine limits in standalone mode
        if (req.method === 'PUT' && sub === 'machine') {
          const body = await readJsonBody(req, 14 * 1024 * 1024)
          if (typeof body.promptMaxChars === 'number') promptMaxChars = body.promptMaxChars
          if (typeof body.admissionContextMaxPages === 'number') admissionContextMaxPages = body.admissionContextMaxPages
          if (typeof body.admissionContextTimeoutMs === 'number') admissionContextTimeoutMs = body.admissionContextTimeoutMs
          sendJson(res, 200, { promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs })
          return
        }

        sendJson(res, 404, { error: 'Unknown standalone endpoint' })
      } catch (err) {
        sendJson(res, err instanceof PluginError ? err.status : err instanceof RevisionConflict ? 409 : 400, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    const isGetOrHead = req.method === 'GET' || req.method === 'HEAD'
    // 3. Static web assets & Mobile PWA (`lib/standalone-web.js`, `/manifest.webmanifest`, `/sw.js`, `/favicon.svg`, or `index.html`)
    if (isGetOrHead && url.pathname === '/manifest.webmanifest') {
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' })
      res.end(
        JSON.stringify(
          {
            name: 'RHarness 智能体工作台',
            short_name: 'RHarness',
            description: '个人助理 · 手机通知 · 思源知识库 · 分布式工程工作台',
            start_url: '/',
            scope: '/',
            display: 'standalone',
            orientation: 'portrait-primary',
            background_color: '#f8fafc',
            theme_color: '#ffffff',
            icons: [
              {
                src: '/favicon.svg',
                sizes: 'any',
                type: 'image/svg+xml',
                purpose: 'any maskable',
              },
            ],
          },
          null,
          2,
        ),
      )
      return
    }

    if (isGetOrHead && url.pathname === '/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
      res.end(
        `self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', event => event.waitUntil(self.clients.claim()));\nself.addEventListener('fetch', () => {});\n`,
      )
      return
    }

    if (isGetOrHead && (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico')) {
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' })
      res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="8" fill="#2563EB"/>
  <path d="M9.5 23V9H16.2C18.85 9 20.6 10.55 20.6 13.05C20.6 14.95 19.45 16.35 17.6 16.85L21.2 23H18.05L14.85 17.15H12.3V23H9.5ZM12.3 14.8H15.85C17.15 14.8 17.9 14.1 17.9 13.05C17.9 12 17.15 11.35 15.85 11.35H12.3V14.8Z" fill="#FFFFFF"/>
  <circle cx="23.5" cy="9.5" r="2.5" fill="#60A5FA"/>
  <circle cx="23.5" cy="22.5" r="2.2" fill="#93C5FD"/>
  <path d="M20.2 12.2L22.2 10.5M19.8 19.5L22.1 21.4" stroke="#93C5FD" stroke-width="1.6" stroke-linecap="round"/>
</svg>`)
      return
    }

    if (isGetOrHead && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#ffffff" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <meta name="apple-mobile-web-app-title" content="RHarness" />
  <meta name="mobile-web-app-capable" content="yes" />
  <title>RHarness · 智能体工作台</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="apple-touch-icon" href="/favicon.svg" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <style>
    :root {
      color-scheme: light;
      --dsw-alias-bg-base: #f8fafc;
      --dsw-alias-bg-layer-1: #ffffff;
      --dsw-alias-bg-layer-2: #ffffff;
      --dsw-alias-bg-layer-3: #f1f5f9;
      --dsw-alias-bg-module-platform: #f4f7fb;
      --dsw-alias-bg-mask-1: rgba(177, 193, 212, 0.44);
      --dsw-mask-blur: blur(4px);
      --dsw-alias-label-primary: #0f172a;
      --dsw-alias-label-primary-foreground: #ffffff;
      --dsw-alias-label-secondary: #334155;
      --dsw-alias-label-tertiary: #64748b;
      --dsw-alias-label-caption: #64748b;
      --dsw-alias-label-dimmed: #94a3b8;
      --dsw-alias-border-l2: #e2e8f0;
      --dsw-alias-border-l3: #cbd5e1;
      --dsw-alias-border-l4: #94a3b8;
      --dsw-alias-brand-primary: #2563eb;
      --dsw-alias-link: #2563eb;
      --dsw-alias-button-primary-fill: #2563eb;
      --dsw-alias-button-primary-hover: #1d4ed8;
      --dsw-alias-button-ghost-active-fill: #e7f0ff;
      --dsw-alias-button-ghost-active-border: #93c5fd;
      --dsw-alias-interactive-bg-hover: #f1f5f9;
      --dsw-alias-interactive-bg-active: #e2e8f0;
      --dsw-alias-state-success-primary: #16a34a;
      --dsw-alias-state-warn-primary: #d97706;
      --dsw-alias-state-error-primary: #dc2626;
      --dsw-alias-state-business-primary: #2563eb;
      --dsw-alias-state-idle-primary: #94a3b8;
      --dsw-alias-tooltip-bg: #1e293b;
      --dsw-alias-toast-bg: #1e293b;
      --dsw-static-neutral-bluish-00: #ffffff;
      --dsw-elevation-soft: 0 1px 2px rgba(15, 23, 42, 0.06);
      --dsw-elevation-prominent: 0 12px 32px rgba(15, 23, 42, 0.14);
      --dsw-shadow-lv3: 0 8px 24px rgba(15, 23, 42, 0.12);
    }
    body {
      margin: 0;
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .dt-card, .dt-form.dt-block {
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/standalone-web.js"></script>
  <script>if ('serviceWorker' in navigator) { window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {})); }</script>
</body>
</html>`)
      return
    }

    if (req.method === 'GET' && url.pathname === '/standalone-web.js') {
      const builtPath = packagePath('lib', 'standalone-web.js')
      if (existsSync(builtPath)) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
        res.end(readFileSync(builtPath))
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Run `pnpm build` to generate lib/standalone-web.js')
      return
    }

    const ext = extname(url.pathname)
    if (req.method === 'GET' && ext === '.js') {
      const candidate = packagePath('lib', url.pathname.slice(1))
      if (existsSync(candidate)) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
        res.end(readFileSync(candidate))
        return
      }
    }

    res.writeHead(404).end('Not found')
  }

  const httpServer = createServer(handleHttpRequest)
  const listenHost = options.host ?? process.env.DSH_SUPERAGENT_HOST ?? '0.0.0.0'
  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen)
    httpServer.listen(port, listenHost, () => resolveListen())
  })

  const address = httpServer.address()
  actualPort = typeof address === 'object' && address ? address.port : port
  ;(host.ctx.webServer as { port: number }).port = actualPort

  // Optional Direct Tailscale HTTPS Server(s) (`https://<node>.<tailnet>.ts.net` on `:443` + `:8443`) for zero-port LAN + Tailscale PWA
  const httpsServers: HttpsServer[] = []
  let httpsUrl: string | undefined
  const autoTls = options.liveAgents !== false ? discoverTailscaleTlsFiles(stateDir) : undefined
  const certPath = options.tlsCertFile ?? process.env.RHARNESS_TLS_CERT ?? autoTls?.certFile
  const keyPath = options.tlsKeyFile ?? process.env.RHARNESS_TLS_KEY ?? autoTls?.keyFile
  if (certPath && keyPath && existsSync(certPath) && existsSync(keyPath)) {
    const tlsOptions = {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    }
    const candidateHttpsPorts =
      options.httpsPort !== undefined
        ? [options.httpsPort]
        : process.env.RHARNESS_HTTPS_PORT
          ? process.env.RHARNESS_HTTPS_PORT.split(',')
              .map(s => Number(s.trim()))
              .filter(n => Number.isFinite(n) && n > 0)
          : [443, 8443]
    const domainName = autoTls?.domain ?? getDeviceIdentity().tailscaleDnsName ?? 'localhost'

    for (const candidatePort of candidateHttpsPorts) {
      try {
        const srv = createHttpsServer(tlsOptions, handleHttpRequest)
        await new Promise<void>((resolveTls, rejectTls) => {
          srv.once('error', rejectTls)
          srv.listen(candidatePort, listenHost, () => resolveTls())
        })
        httpsServers.push(srv)
        const tlsAddr = srv.address()
        const boundPort = typeof tlsAddr === 'object' && tlsAddr ? tlsAddr.port : candidatePort
        if (actualHttpsPort === undefined || boundPort === 443) {
          actualHttpsPort = boundPort
          httpsUrl = `https://${domainName}${boundPort === 443 ? '' : `:${boundPort}`}`
        }
      } catch {}
    }
  }

  const pollStop = new AbortController()
  if (liveAgents) {
    federationFork = host.ctx.plugin(federationPlugin, {
      stateDir,
      peers: {
        identity: getDeviceIdentity,
        members: pairedGroupMembers,
        endpoints: peerEndpoints,
        baseUrl: () => `http://127.0.0.1:${actualPort}`,
      },
    })
  }
  const eventTimer = liveAgents ? setInterval(() => void storage.tick(),60_000) : undefined
  eventTimer?.unref()
  const poll = outbound && createWorkerPoll(outbound, getDeviceIdentity, trustedPeers, receipts, runRemote)
  const pollLoop = poll && (async () => {
    let interval = 0
    while (!pollStop.signal.aborted) {
      if (interval) await waitForPoll(interval, undefined, { signal: pollStop.signal }).catch(() => {})
      if (pollStop.signal.aborted) break
      try {
        const working = await poll(pollStop.signal)
        outboundStatus = working ? 'working' : 'idle'
        interval = working ? 500 : 5000
      } catch {
        outboundStatus = 'retrying'
        interval = Math.min(30_000, Math.max(1000, interval * 2))
      }
    }
  })()
  runDiscoveryTick()
  return {
    port: actualPort,
    ...(actualHttpsPort !== undefined ? { httpsPort: actualHttpsPort } : {}),
    url: `http://127.0.0.1:${actualPort}`,
    ...(httpsUrl ? { httpsUrl } : {}),
    stateDir,
    get runtime() { return runtime },
    config: layeredConfig,
    host,
    stop: async () => {
      const fed = getFederation()
      federationFork?.dispose()
      await fed?.close()
      clearInterval(scheduleTimer)
      clearInterval(backupCheckTimer)
      clearTimeout(backupStartupTimer)
      layeredConfig.close()
      await discoveryTick
      await native.stop()
      clearInterval(eventTimer)
      await storage.close()
      connectivity.close()
      pollStop.abort()
      clearTimeout(hubUpdateTimer)
      await pollLoop
      clearInterval(stickerInterval)
      clearTimeout(stickerTimer)
      stickerStop.abort()
      await stickerJob
      clearInterval(ambientRefreshTimer)
      if (updateDrainTimer) {
        clearInterval(updateDrainTimer)
        updateDrainTimer = undefined
      }
      await Promise.all([httpServer, ...httpsServers].map(server => closeStandaloneListener(server)))
      await turnReceipts?.close()
      workspace?.close()
      eventStore?.close()
      await runtime.stop()
      mailbox?.close()
    },
  }
}

// Run directly when executed from CLI (`node lib/standalone.js` or `tsx src/server/standalone.ts`)
const isMain = process.argv[1] && (process.argv[1].endsWith('standalone.ts') || process.argv[1].endsWith('standalone.js'))
if (isMain) {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', short: 'h' },
      port: { type: 'string', short: 'p' },
      'state-dir': { type: 'string', short: 'd' },
      daemon: { type: 'boolean' },
      supervisor: { type: 'boolean' },
      stop: { type: 'boolean' },
      'publish-update': { type: 'boolean' },
      set: { type: 'string', multiple: true },
    },
    strict: false,
  })
  const runtimeConfigOverrides: Record<string, unknown> = {}
  const setArgs = Array.isArray(values.set) ? values.set : typeof values.set === 'string' ? [values.set] : []
  for (const item of setArgs) {
    if (typeof item !== 'string') continue
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    const p = item.slice(0, eq).trim()
    const v = item.slice(eq + 1)
    if (p) Object.assign(runtimeConfigOverrides, setAtPath(runtimeConfigOverrides, p, v))
  }
  const host = typeof values.host === 'string' ? values.host : (process.env.DSH_SUPERAGENT_HOST ?? '0.0.0.0')
  const port = typeof values.port === 'string' ? Number(values.port) : 4318
  const stateDir = resolve(typeof values['state-dir'] === 'string' ? values['state-dir'] : '.rharness-dev/superagent')
  mkdirSync(stateDir, { recursive: true })
  const pidFile = join(stateDir, 'standalone.pid')
  const supervisorPidFile = join(stateDir, 'standalone.supervisor.pid')
  const logFile = join(stateDir, 'standalone.log')
  const lockDir = `${stateDir}.lock`

  if (values['publish-update']) {
    const targetBase = `http://127.0.0.1:${port}`
    fetch(`${targetBase}/orchestrator/standalone/cluster-update/publish`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orchestrator-request': '1',
        origin: targetBase,
      },
      body: '{}',
      signal: AbortSignal.timeout(60_000),
    }).then(async res => {
      const data = (await res.json()) as Record<string, unknown>
      if (!res.ok) {
        console.error(`[publish-update] Failed (HTTP ${res.status}):`, data.error ?? data)
        process.exit(1)
      }
      const m = data.manifest as { buildId?: string; subject?: string } | undefined
      console.log(`[publish-update] Published ${m?.buildId ?? '?'} (${m?.subject ?? ''}) -> stored on ${String(data.storedOn ?? '?')}, notified ${String(data.notifiedPeers ?? 0)} peer(s).`)
      process.exit(0)
    }).catch(err => {
      console.error('[publish-update] Request failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
  } else {

  const killRecordedPid = (file: string) => {
    if (!existsSync(file)) return
    const pid = Number(readFileSync(file, 'utf8').trim())
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 'SIGTERM') } catch {}
    }
    rmSync(file, { force: true })
  }

  const cleanStopped = () => {
    // Stop supervisor first so it does not respawn the worker
    killRecordedPid(supervisorPidFile)
    killRecordedPid(pidFile)
    rmSync(lockDir, { recursive: true, force: true })
  }

  if (values.stop) {
    cleanStopped()
    console.log('Stopped standalone server')
    process.exit(0)
  }

  if (values.daemon) {
    cleanStopped()
    const child = spawn(process.execPath, [
      process.argv[1]!,
      '--supervisor',
      '--host', host,
      '--port', String(port),
      '--state-dir', stateDir,
    ], {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    })
    child.unref()
    writeFileSync(supervisorPidFile, `${child.pid}\n`)
    console.log(`Started self-healing background supervisor (PID ${child.pid}) at http://127.0.0.1:${port}`)
    console.log(`Log file: ${logFile}`)
    process.exit(0)
  }

  if (values.supervisor) {
    // Singleton guard: never spawn a second supervisor for the same `stateDir` (root cause of `superagent.lock` races!)
    if (existsSync(supervisorPidFile)) {
      const existingSup = Number(readFileSync(supervisorPidFile, 'utf8').trim())
      if (existingSup && existingSup !== process.pid && isProcessAlive(existingSup)) {
        process.exit(0)
      }
    }
    writeFileSync(supervisorPidFile, `${process.pid}\n`)
    let stopping = false
    let activeChild: ReturnType<typeof spawn> | undefined
    let backoffMs = 2000

    const writeSupervisorLog = (line: string) => {
      const entry = `[${new Date().toISOString()}] [SUPERVISOR:${process.pid}] ${line}\n`
      try {
        if (existsSync(logFile) && statSync(logFile).size > 10 * 1024 * 1024) {
          rmSync(`${logFile}.1`, { force: true })
          renameSync(logFile, `${logFile}.1`)
        }
        appendFileSync(logFile, entry, 'utf8')
      } catch {}
    }

    const stopAll = () => {
      if (stopping) return
      stopping = true
      writeSupervisorLog('Received shutdown signal; stopping worker...')
      rmSync(supervisorPidFile, { force: true })
      if (activeChild?.pid) {
        try { activeChild.kill('SIGTERM') } catch {}
      }
      setTimeout(() => process.exit(0), 1500).unref()
    }
    process.on('SIGINT', stopAll)
    process.on('SIGTERM', stopAll)

    const launchWorker = () => {
      if (stopping) return
      recoverStaleStateLock(stateDir)
      writeSupervisorLog(`Launching worker (host=${host}, port=${port}, stateDir=${stateDir})`)
      const startedAt = Date.now()
      let logFd: number | undefined
      try {
        logFd = openSync(logFile, 'a')
      } catch {}
      const worker = spawn(process.execPath, [
        process.argv[1]!,
        '--host', host,
        '--port', String(port),
        '--state-dir', stateDir,
      ], {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: logFd !== undefined ? ['ignore', logFd, logFd] : 'ignore',
      })
      if (logFd !== undefined) {
        try { closeSync(logFd) } catch {}
      }
      activeChild = worker
      if (worker.pid) writeFileSync(pidFile, `${worker.pid}\n`)

      worker.on('exit', (code, signal) => {
        activeChild = undefined
        if (stopping || code === 0) {
          writeSupervisorLog(`Worker PID ${worker.pid ?? '?'} exited cleanly (code=${code ?? 0}).`)
          rmSync(supervisorPidFile, { force: true })
          process.exit(0)
        }
        if (code === UPDATE_RESTART_EXIT_CODE) {
          backoffMs = 2000
          writeSupervisorLog(`Worker PID ${worker.pid ?? '?'} exited for cluster auto-update (code=${UPDATE_RESTART_EXIT_CODE}); respawning immediately...`)
          recoverStaleStateLock(stateDir)
          setTimeout(launchWorker, 250)
          return
        }
        const uptimeMs = Date.now() - startedAt
        backoffMs = uptimeMs > 30_000 ? 2000 : Math.min(30_000, backoffMs * 2)
        writeSupervisorLog(
          `Worker PID ${worker.pid ?? '?'} exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}, uptime=${Math.round(uptimeMs / 1000)}s); recovering stale lock if dead and restarting in ${backoffMs}ms...`,
        )
        recoverStaleStateLock(stateDir)
        setTimeout(launchWorker, backoffMs)
      })
    }

    launchWorker()
  } else {
    const TRANSIENT_NET_CODES = new Set([
      'ECONNRESET',
      'EPIPE',
      'ECANCELED',
      'ETIMEDOUT',
      'ECONNABORTED',
      'ERR_STREAM_WRITE_AFTER_END',
      'ERR_STREAM_PREMATURE_CLOSE',
    ])

    process.on('unhandledRejection', reason => {
      console.error(`[${new Date().toISOString()}] [CRASH-GUARD] Unhandled promise rejection (server kept alive):`, reason)
    })

    process.on('uncaughtException', err => {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (TRANSIENT_NET_CODES.has(code)) {
        console.error(`[${new Date().toISOString()}] [CRASH-GUARD] Ignored transient socket exception (${code}):`, err.message)
        return
      }
      console.error(`[${new Date().toISOString()}] [CRASH-GUARD] Fatal uncaught exception:`, err)
      rmSync(pidFile, { force: true })
      rmSync(lockDir, { recursive: true, force: true })
      process.exit(1)
    })

    let activeSrv: Awaited<ReturnType<typeof startStandaloneServer>> | undefined
    let updateExiting = false
    startStandaloneServer({
      host,
      port,
      stateDir,
      ...(Object.keys(runtimeConfigOverrides).length > 0 ? { runtimeConfigOverrides } : {}),
      onUpdateRestart: () => {
        if (updateExiting) return
        updateExiting = true
        console.log(`[${new Date().toISOString()}] [AUTO-UPDATE] Staged release ready & node idle; restarting worker (exit ${UPDATE_RESTART_EXIT_CODE})...`)
        setTimeout(() => {
          rmSync(pidFile, { force: true })
          const stopPromise = activeSrv ? activeSrv.stop() : Promise.resolve()
          stopPromise.then(
            () => process.exit(UPDATE_RESTART_EXIT_CODE),
            () => process.exit(UPDATE_RESTART_EXIT_CODE),
          )
        }, 150)
      },
    }).then(srv => {
      activeSrv = srv
      writeFileSync(pidFile, `${process.pid}\n`)
      console.log(
        `[${new Date().toISOString()}] dsh-superagent standalone server listening on ${srv.url}${srv.httpsUrl ? ` and ${srv.httpsUrl}` : ''} (PID: ${process.pid}, stateDir: ${srv.stateDir})`,
      )
      const shutdown = () => {
        rmSync(pidFile, { force: true })
        srv.stop().then(() => process.exit(0), () => process.exit(1))
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
    }).catch(err => {
      console.error(`[${new Date().toISOString()}] Failed to start dsh-superagent standalone server:`, err)
      process.exit(1)
    })
  }
  }
}
