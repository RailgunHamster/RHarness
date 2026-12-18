/**
 * General-Purpose Multi-Layer Configuration Engine (`@rharness/layered-config`).
 *
 * Precedence order (lowest -> highest; higher scope overrides lower scope via deep merge):
 *   1. `default` : Built-in Zod schema defaults
 *   2. `global`  : User-wide JSON (`~/.rharness/config.json`)
 *   3. `cluster` : Data-Center authoritative KV store (`KV.config.cluster`)
 *   4. `local`   : Instance/node-local JSON (`<stateDir>/config.json`)
 *   5. `env`     : Process environment variables (`RHARNESS_CFG__*` & ergonomic `RHARNESS_BACKUP_*` aliases)
 *   6. `runtime` : Ephemeral in-memory overrides (`--set` CLI flags or runtime API overrides)
 *
 * Features:
 * - Full override-chain provenance (`trace`): shows every layer's value, active winner, shadowed layers,
 *   file/env location, actor (`updatedBy`), channel (`via`), timestamp (`updatedAt`), and automatic
 *   detection of manual hand-edits to JSON files via value digest comparison.
 * - Dynamic reload: file-backed layers automatically refresh when modified on disk (mtime/size check
 *   + optional fs watcher), firing change listeners so schedulers/retention react immediately.
 * - Append-only change audit trail (`<stateDir>/config-audit.jsonl`) for `config history`.
 */
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

// ============================================================================
// 1. Schema Definitions (Extensible top-level config, starting with `backup`)
// ============================================================================

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/

export const BackupReasonRetentionSchema = z.object({
  maxCount: z.number().int().min(0).nullable().default(null),
  maxAgeDays: z.number().min(0).nullable().default(null),
  protected: z.boolean().default(false),
})

export const BackupGfsRetentionSchema = z.object({
  enabled: z.boolean().default(false),
  keepHourly: z.number().int().min(0).default(24),
  keepDaily: z.number().int().min(0).default(14),
  keepWeekly: z.number().int().min(0).default(8),
  keepMonthly: z.number().int().min(0).default(12),
})

export const DataCenterBackupIncludeSchema = z.object({
  persona: z.boolean().default(true),
  personaLearnings: z.boolean().default(true),
  ambient: z.boolean().default(true),
  memories: z.boolean().default(true),
  assistantMessages: z.boolean().default(true),
  assistantContextConfig: z.boolean().default(true),
  modelProfiles: z.boolean().default(true),
  pluginState: z.boolean().default(true),
  clawfeedItems: z.boolean().default(true),
  workspace: z.boolean().default(true),
  losslessDag: z.boolean().default(true),
  selfImprovingLearnings: z.boolean().default(true),
  stickers: z.boolean().default(true),
  stickerFiles: z.boolean().default(true),
})

export const DataCenterBackupRetentionSchema = z.object({
  maxTotalCount: z.number().int().min(1).nullable().default(14),
  maxAgeDays: z.number().min(0.01).nullable().default(null),
  maxTotalMb: z.number().min(1).nullable().default(null),
  minFreeDiskMb: z.number().min(1).nullable().default(null),
  keepAtLeast: z.number().int().min(0).default(1),
  byReason: z.object({
    autoDaily: BackupReasonRetentionSchema.default({ maxCount: null, maxAgeDays: null, protected: false }),
    manualSnapshot: BackupReasonRetentionSchema.default({ maxCount: null, maxAgeDays: null, protected: true }),
    preImport: BackupReasonRetentionSchema.default({ maxCount: 5, maxAgeDays: null, protected: false }),
  }).default({
    autoDaily: { maxCount: null, maxAgeDays: null, protected: false },
    manualSnapshot: { maxCount: null, maxAgeDays: null, protected: true },
    preImport: { maxCount: 5, maxAgeDays: null, protected: false },
  }),
  gfs: BackupGfsRetentionSchema.default({
    enabled: false,
    keepHourly: 24,
    keepDaily: 14,
    keepWeekly: 8,
    keepMonthly: 12,
  }),
})

export const DataCenterBackupAutoSchema = z.object({
  enabled: z.boolean().default(true),
  intervalMs: z.number().int().min(60_000).default(24 * 60 * 60 * 1000),
  dailyAt: z.string().regex(HHMM_REGEX, 'Must be HH:MM (00:00-23:59)').nullable().default(null),
  checkIntervalMs: z.number().int().min(10_000).default(15 * 60 * 1000),
  startupDelayMs: z.number().int().min(0).default(12_000),
  skipIfUnchanged: z.boolean().default(false),
})

export const DataCenterBackupConfigSchema = z.object({
  enabled: z.boolean().default(true),
  dir: z.string().min(1).nullable().default(null),
  filePrefix: z.string().regex(/^[a-zA-Z0-9._-]+$/, 'Only letters, digits, ., _, - allowed').default('rharness'),
  compressionLevel: z.number().int().min(0).max(9).default(6),
  includeSecrets: z.boolean().default(true),
  preImportSnapshot: z.boolean().default(true),
  auto: DataCenterBackupAutoSchema.default({
    enabled: true,
    intervalMs: 24 * 60 * 60 * 1000,
    dailyAt: null,
    checkIntervalMs: 15 * 60 * 1000,
    startupDelayMs: 12_000,
    skipIfUnchanged: false,
  }),
  include: DataCenterBackupIncludeSchema.default({
    persona: true,
    personaLearnings: true,
    ambient: true,
    memories: true,
    assistantMessages: true,
    assistantContextConfig: true,
    modelProfiles: true,
    pluginState: true,
    clawfeedItems: true,
    workspace: true,
    losslessDag: true,
    selfImprovingLearnings: true,
    stickers: true,
    stickerFiles: true,
  }),
  retention: DataCenterBackupRetentionSchema.default({
    maxTotalCount: 14,
    maxAgeDays: null,
    maxTotalMb: null,
    minFreeDiskMb: null,
    keepAtLeast: 1,
    byReason: {
      autoDaily: { maxCount: null, maxAgeDays: null, protected: false },
      manualSnapshot: { maxCount: null, maxAgeDays: null, protected: true },
      preImport: { maxCount: 5, maxAgeDays: null, protected: false },
    },
    gfs: {
      enabled: false,
      keepHourly: 24,
      keepDaily: 14,
      keepWeekly: 8,
      keepMonthly: 12,
    },
  }),
  ui: z.object({
    listLimit: z.number().int().min(1).max(500).default(20),
  }).default({ listLimit: 20 }),
})

export const BackupConfigSchema = z.object({
  datacenter: DataCenterBackupConfigSchema.default(() => DataCenterBackupConfigSchema.parse({})),
  memoryTrash: z.object({
    retentionDays: z.number().min(0).default(30),
    maxCount: z.number().int().min(1).nullable().default(null),
  }).default({ retentionDays: 30, maxCount: null }),
  assistantChatTrash: z.object({
    retentionDays: z.number().min(0).default(30),
    maxCount: z.number().int().min(1).nullable().default(null),
  }).default({ retentionDays: 30, maxCount: null }),
  stickerTrash: z.object({
    retentionHours: z.number().min(0).default(24),
  }).default({ retentionHours: 24 }),
  storageSnapshots: z.object({
    maxPerNode: z.number().int().min(1).default(180),
  }).default({ maxPerNode: 180 }),
  clusterReleases: z.object({
    keepPrevious: z.number().int().min(0).default(1),
  }).default({ keepPrevious: 1 }),
})

export const RHarnessConfigSchema = z.object({
  backup: BackupConfigSchema.default(() => BackupConfigSchema.parse({})),
})

export type RHarnessConfig = z.infer<typeof RHarnessConfigSchema>
export type BackupConfig = z.infer<typeof BackupConfigSchema>
export type DataCenterBackupConfig = z.infer<typeof DataCenterBackupConfigSchema>
export type DataCenterBackupRetentionConfig = z.infer<typeof DataCenterBackupRetentionSchema>
export type DataCenterBackupIncludeConfig = z.infer<typeof DataCenterBackupIncludeSchema>
export type BackupReasonRetentionConfig = z.infer<typeof BackupReasonRetentionSchema>

export const DEFAULT_RHARNESS_CONFIG: RHarnessConfig = RHarnessConfigSchema.parse({})

// ============================================================================
// 2. Scope, Provenance, Audit & Field Catalog Types
// ============================================================================

export const CONFIG_SCOPES = ['default', 'global', 'cluster', 'local', 'env', 'runtime'] as const
export type ConfigScope = (typeof CONFIG_SCOPES)[number]
export const WRITABLE_CONFIG_SCOPES = ['global', 'cluster', 'local', 'runtime'] as const
export type WritableConfigScope = (typeof WRITABLE_CONFIG_SCOPES)[number]

export type ConfigChangeVia = 'default' | 'cli' | 'api' | 'ui' | 'env' | 'manual-file-edit' | 'sync'

export interface ConfigFieldMeta {
  updatedAt: string
  updatedBy?: string
  via: ConfigChangeVia
  note?: string
  valueDigest?: string
}

export interface ConfigLayerDocument {
  $schema?: string
  values: Record<string, unknown>
  meta: Record<string, ConfigFieldMeta>
}

export interface ConfigLayerEntry {
  scope: ConfigScope
  present: boolean
  value?: unknown
  active: boolean
  shadowedBy?: ConfigScope
  location: string
  updatedAt?: string
  updatedBy?: string
  via?: ConfigChangeVia
  note?: string
  manuallyEdited?: boolean
}

export interface ConfigFieldDescriptor {
  path: string
  valueType: 'boolean' | 'number' | 'number|null' | 'string' | 'string|null'
  unit?: 'ms' | 'mb' | 'days' | 'hours' | 'count' | 'level' | 'hhmm'
  description: string
  descriptionZh: string
  envAliases?: string[]
  defaultValue: unknown
}

export interface ConfigFieldTrace {
  path: string
  effectiveValue: unknown
  effectiveScope: ConfigScope
  defaultValue: unknown
  isOverridden: boolean
  valueType: ConfigFieldDescriptor['valueType']
  unit?: ConfigFieldDescriptor['unit']
  description: string
  descriptionZh: string
  envVar: string
  envAliases: string[]
  layers: ConfigLayerEntry[]
}

export interface ConfigScopeInfo {
  scope: ConfigScope
  writable: boolean
  exists: boolean
  location: string
  fieldCount: number
  updatedAt?: string
  warnings?: string[]
}

export interface ConfigAuditEntry {
  at: string
  scope: WritableConfigScope
  action: 'set' | 'unset' | 'patch' | 'reset'
  path: string
  oldValue?: unknown
  newValue?: unknown
  updatedBy: string
  via: ConfigChangeVia
  note?: string
}

export interface ConfigMutationActor {
  updatedBy?: string
  via?: ConfigChangeVia
  note?: string
}

// ============================================================================
// 3. Field Catalog & Env Aliases
// ============================================================================

const FIELD_METADATA: Record<string, {
  valueType: ConfigFieldDescriptor['valueType']
  unit?: ConfigFieldDescriptor['unit']
  description: string
  descriptionZh: string
  envAliases?: string[]
}> = {
  'backup.datacenter.enabled': {
    valueType: 'boolean',
    description: 'Master toggle for Data-Center backup subsystem',
    descriptionZh: '数据中心备份总开关',
    envAliases: ['RHARNESS_BACKUP_ENABLED'],
  },
  'backup.datacenter.dir': {
    valueType: 'string|null',
    description: 'Custom directory for rolling snapshots (null uses <stateDir>/datacenter-backups)',
    descriptionZh: '自定义快照存放目录（null 时使用 <stateDir>/datacenter-backups）',
    envAliases: ['RHARNESS_BACKUP_DIR'],
  },
  'backup.datacenter.filePrefix': {
    valueType: 'string',
    description: 'Filename prefix for generated .rhbak.gz archives',
    descriptionZh: '快照文件名前缀',
    envAliases: ['RHARNESS_BACKUP_FILE_PREFIX'],
  },
  'backup.datacenter.compressionLevel': {
    valueType: 'number',
    unit: 'level',
    description: 'Gzip compression level (0 = none, 9 = max compression)',
    descriptionZh: 'Gzip 压缩等级（0 无压缩，9 最高压缩）',
    envAliases: ['RHARNESS_BACKUP_COMPRESSION_LEVEL'],
  },
  'backup.datacenter.includeSecrets': {
    valueType: 'boolean',
    description: 'Include secrets (such as Amap API key) in automatic/manual rolling snapshots',
    descriptionZh: '快照默认是否包含密钥（如高德 Key）',
    envAliases: ['RHARNESS_BACKUP_INCLUDE_SECRETS'],
  },
  'backup.datacenter.preImportSnapshot': {
    valueType: 'boolean',
    description: 'Automatically take a pre-import safety snapshot before restoring any archive',
    descriptionZh: '导入或恢复前自动拍一份防误操作保护快照',
    envAliases: ['RHARNESS_BACKUP_PRE_IMPORT_SNAPSHOT'],
  },
  'backup.datacenter.auto.enabled': {
    valueType: 'boolean',
    description: 'Enable scheduled automatic Data-Center snapshots',
    descriptionZh: '启用定时自动备份',
    envAliases: ['RHARNESS_BACKUP_AUTO_ENABLED'],
  },
  'backup.datacenter.auto.intervalMs': {
    valueType: 'number',
    unit: 'ms',
    description: 'Minimum interval between automatic snapshots (ms; CLI accepts 6h/24h/30m)',
    descriptionZh: '自动备份间隔（毫秒，支持 6h/24h 等写法）',
    envAliases: ['RHARNESS_BACKUP_INTERVAL', 'RHARNESS_BACKUP_INTERVAL_MS'],
  },
  'backup.datacenter.auto.dailyAt': {
    valueType: 'string|null',
    unit: 'hhmm',
    description: 'Optional preferred local clock time HH:MM for daily backup (null = pure interval)',
    descriptionZh: '可选每日固定触发时刻 HH:MM（如 03:30，null 则按纯间隔）',
    envAliases: ['RHARNESS_BACKUP_DAILY_AT'],
  },
  'backup.datacenter.auto.checkIntervalMs': {
    valueType: 'number',
    unit: 'ms',
    description: 'How frequently the scheduler checks if an automatic backup is due',
    descriptionZh: '自动备份调度检查周期（毫秒）',
    envAliases: ['RHARNESS_BACKUP_CHECK_INTERVAL_MS'],
  },
  'backup.datacenter.auto.startupDelayMs': {
    valueType: 'number',
    unit: 'ms',
    description: 'Delay after server startup before the first automatic backup check',
    descriptionZh: '服务启动后首次检查备份的延迟（毫秒）',
  },
  'backup.datacenter.auto.skipIfUnchanged': {
    valueType: 'boolean',
    description: 'Skip writing a new automatic snapshot when live payload digest equals the latest snapshot',
    descriptionZh: '数据与上一份快照完全一致时跳过自动备份（去重省空间）',
    envAliases: ['RHARNESS_BACKUP_SKIP_IF_UNCHANGED'],
  },
  'backup.datacenter.include.persona': { valueType: 'boolean', description: 'Include persona profile config', descriptionZh: '包含人设配置' },
  'backup.datacenter.include.personaLearnings': { valueType: 'boolean', description: 'Include persona learnings', descriptionZh: '包含相处默契记录' },
  'backup.datacenter.include.ambient': { valueType: 'boolean', description: 'Include ambient & resident addresses', descriptionZh: '包含常驻地址与环境感知配置' },
  'backup.datacenter.include.memories': { valueType: 'boolean', description: 'Include long-term memory entries', descriptionZh: '包含长期记忆库' },
  'backup.datacenter.include.assistantMessages': { valueType: 'boolean', description: 'Include personal assistant conversation history', descriptionZh: '包含助理聊天记录' },
  'backup.datacenter.include.assistantContextConfig': { valueType: 'boolean', description: 'Include assistant context window config', descriptionZh: '包含助理上下文窗口配置' },
  'backup.datacenter.include.modelProfiles': { valueType: 'boolean', description: 'Include model profile presets & schedules', descriptionZh: '包含模型配置与排班' },
  'backup.datacenter.include.pluginState': { valueType: 'boolean', description: 'Include plugin registry enabled/disabled state', descriptionZh: '包含插件启停状态' },
  'backup.datacenter.include.clawfeedItems': { valueType: 'boolean', description: 'Include ClawFeed notifications', descriptionZh: '包含 ClawFeed 通知缓存' },
  'backup.datacenter.include.workspace': { valueType: 'boolean', description: 'Include workspace-records.sqlite archive', descriptionZh: '包含工作区文档与报告归档' },
  'backup.datacenter.include.losslessDag': { valueType: 'boolean', description: 'Include lossless context DAG', descriptionZh: '包含无损上下文 DAG' },
  'backup.datacenter.include.selfImprovingLearnings': { valueType: 'boolean', description: 'Include self-improving learnings ledger', descriptionZh: '包含自进化学习账本' },
  'backup.datacenter.include.stickers': { valueType: 'boolean', description: 'Include sticker metadata catalog', descriptionZh: '包含表情包元数据' },
  'backup.datacenter.include.stickerFiles': { valueType: 'boolean', description: 'Include raw sticker image binaries (can be large)', descriptionZh: '包含表情包原图文件（体积较大）' },

  'backup.datacenter.retention.maxTotalCount': {
    valueType: 'number|null',
    unit: 'count',
    description: 'Maximum total unprotected snapshots to retain (null = unlimited by total count)',
    descriptionZh: '总快照份数上限（null 表示不按总份数限制）',
    envAliases: ['RHARNESS_BACKUP_MAX_COUNT'],
  },
  'backup.datacenter.retention.maxAgeDays': {
    valueType: 'number|null',
    unit: 'days',
    description: 'Maximum age in days for unprotected snapshots (null = no age limit)',
    descriptionZh: '快照最大保留天数（null 表示不按天数清理）',
    envAliases: ['RHARNESS_BACKUP_MAX_AGE_DAYS'],
  },
  'backup.datacenter.retention.maxTotalMb': {
    valueType: 'number|null',
    unit: 'mb',
    description: 'Maximum total disk budget in MB for snapshots (null = no size cap)',
    descriptionZh: '快照总占用空间上限 MB（超限从最旧开始清理，null 不限）',
    envAliases: ['RHARNESS_BACKUP_MAX_TOTAL_MB'],
  },
  'backup.datacenter.retention.minFreeDiskMb': {
    valueType: 'number|null',
    unit: 'mb',
    description: 'Minimum free disk space in MB to preserve by pruning oldest snapshots when low',
    descriptionZh: '磁盘最低剩余空间阈值 MB（低于此值时加速淘汰旧快照）',
    envAliases: ['RHARNESS_BACKUP_MIN_FREE_DISK_MB'],
  },
  'backup.datacenter.retention.keepAtLeast': {
    valueType: 'number',
    unit: 'count',
    description: 'Safety floor: never prune below this many newest snapshots',
    descriptionZh: '安全保底份数（任何自动清理至少保留最新 N 份）',
    envAliases: ['RHARNESS_BACKUP_KEEP_AT_LEAST'],
  },
  'backup.datacenter.retention.byReason.autoDaily.maxCount': { valueType: 'number|null', unit: 'count', description: 'Max automatic snapshots to retain', descriptionZh: '自动快照独立数量上限' },
  'backup.datacenter.retention.byReason.autoDaily.maxAgeDays': { valueType: 'number|null', unit: 'days', description: 'Max age (days) for automatic snapshots', descriptionZh: '自动快照独立保留天数' },
  'backup.datacenter.retention.byReason.autoDaily.protected': { valueType: 'boolean', description: 'Protect automatic snapshots from global pruning', descriptionZh: '保护自动快照不被全局上限清理' },
  'backup.datacenter.retention.byReason.manualSnapshot.maxCount': { valueType: 'number|null', unit: 'count', description: 'Max manual snapshots to retain (null = unlimited)', descriptionZh: '手动快照独立数量上限' },
  'backup.datacenter.retention.byReason.manualSnapshot.maxAgeDays': { valueType: 'number|null', unit: 'days', description: 'Max age (days) for manual snapshots', descriptionZh: '手动快照独立保留天数' },
  'backup.datacenter.retention.byReason.manualSnapshot.protected': { valueType: 'boolean', description: 'Protect manual snapshots from being evicted by auto-daily/global caps', descriptionZh: '保护手动快照不被自动备份挤掉' },
  'backup.datacenter.retention.byReason.preImport.maxCount': { valueType: 'number|null', unit: 'count', description: 'Max pre-import safety snapshots to retain', descriptionZh: '导入前保护快照独立数量上限' },
  'backup.datacenter.retention.byReason.preImport.maxAgeDays': { valueType: 'number|null', unit: 'days', description: 'Max age (days) for pre-import safety snapshots', descriptionZh: '导入前保护快照独立保留天数' },
  'backup.datacenter.retention.byReason.preImport.protected': { valueType: 'boolean', description: 'Protect pre-import snapshots from global pruning', descriptionZh: '保护导入前快照不被全局上限清理' },
  'backup.datacenter.retention.gfs.enabled': {
    valueType: 'boolean',
    description: 'Enable Grandfather-Father-Son tiered retention (hourly/daily/weekly/monthly)',
    descriptionZh: '启用 GFS 分级保留策略（按小时/天/周/月阶梯留存）',
    envAliases: ['RHARNESS_BACKUP_GFS_ENABLED'],
  },
  'backup.datacenter.retention.gfs.keepHourly': { valueType: 'number', unit: 'count', description: 'GFS: number of hourly buckets to keep', descriptionZh: 'GFS：保留最近 N 个小时桶各 1 份' },
  'backup.datacenter.retention.gfs.keepDaily': { valueType: 'number', unit: 'count', description: 'GFS: number of daily buckets to keep', descriptionZh: 'GFS：保留最近 N 天每天 1 份' },
  'backup.datacenter.retention.gfs.keepWeekly': { valueType: 'number', unit: 'count', description: 'GFS: number of ISO weekly buckets to keep', descriptionZh: 'GFS：保留最近 N 周每周 1 份' },
  'backup.datacenter.retention.gfs.keepMonthly': { valueType: 'number', unit: 'count', description: 'GFS: number of monthly buckets to keep', descriptionZh: 'GFS：保留最近 N 个月每月 1 份' },
  'backup.datacenter.ui.listLimit': {
    valueType: 'number',
    unit: 'count',
    description: 'How many snapshots to show in the Web UI list',
    descriptionZh: '前端界面默认展示的快照条数',
  },
  'backup.memoryTrash.retentionDays': {
    valueType: 'number',
    unit: 'days',
    description: 'Retention window (days) for deleted/replaced memory entries',
    descriptionZh: '记忆防误删备份箱保留天数',
    envAliases: ['RHARNESS_BACKUP_MEMORY_RETENTION_DAYS'],
  },
  'backup.memoryTrash.maxCount': {
    valueType: 'number|null',
    unit: 'count',
    description: 'Optional max count of memory backup files (null = unlimited within retention window)',
    descriptionZh: '记忆防误删备份文件数上限（null 不限）',
  },
  'backup.assistantChatTrash.retentionDays': {
    valueType: 'number',
    unit: 'days',
    description: 'Retention window (days) for deleted/cleared assistant chat archives',
    descriptionZh: '助理聊天删除备份箱保留天数',
    envAliases: ['RHARNESS_BACKUP_CHAT_RETENTION_DAYS'],
  },
  'backup.assistantChatTrash.maxCount': {
    valueType: 'number|null',
    unit: 'count',
    description: 'Optional max count of assistant chat backup files (null = unlimited)',
    descriptionZh: '助理聊天删除备份文件数上限（null 不限）',
  },
  'backup.stickerTrash.retentionHours': {
    valueType: 'number',
    unit: 'hours',
    description: 'Retention window (hours) for soft-deleted stickers before permanent file removal',
    descriptionZh: '表情包回收站保留小时数',
    envAliases: ['RHARNESS_BACKUP_STICKER_RETENTION_HOURS'],
  },
  'backup.storageSnapshots.maxPerNode': {
    valueType: 'number',
    unit: 'count',
    description: 'Maximum storage health snapshots kept per node in assistant-events.sqlite',
    descriptionZh: '单节点磁盘健康快照最大保留条数',
    envAliases: ['RHARNESS_BACKUP_STORAGE_SNAPSHOTS_MAX'],
  },
  'backup.clusterReleases.keepPrevious': {
    valueType: 'number',
    unit: 'count',
    description: 'Number of previous cluster release packages kept on Data Center alongside latest',
    descriptionZh: '数据中心保留的旧版集群更新包数量',
    envAliases: ['RHARNESS_BACKUP_RELEASES_KEEP_PREVIOUS'],
  },
}

// ============================================================================
// 4. Path & Deep-Object Utilities
// ============================================================================

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function valueDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16)
}

export function flattenLeafPaths(obj: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(obj)) {
    if (key.startsWith('$')) continue
    const path = prefix ? `${prefix}.${key}` : key
    if (isPlainObject(val)) {
      Object.assign(out, flattenLeafPaths(val, path))
    } else {
      out[path] = val
    }
  }
  return out
}

export function getAtPath(obj: unknown, dotPath: string): { found: boolean; value: unknown } {
  if (!dotPath) return { found: true, value: obj }
  const parts = dotPath.split('.').filter(Boolean)
  let cur: unknown = obj
  for (const p of parts) {
    if (!isPlainObject(cur) || !(p in cur)) return { found: false, value: undefined }
    cur = cur[p]
  }
  return { found: true, value: cur }
}

export function setAtPath(root: Record<string, unknown>, dotPath: string, value: unknown): Record<string, unknown> {
  const parts = dotPath.split('.').filter(Boolean)
  if (parts.length === 0) throw new Error('Config path cannot be empty')
  const cloned = structuredClone(root)
  let cur: Record<string, unknown> = cloned
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!
    if (!isPlainObject(cur[key])) cur[key] = {}
    cur = cur[key] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]!] = value
  return cloned
}

export function deleteAtPath(root: Record<string, unknown>, dotPath: string): { next: Record<string, unknown>; removed: boolean } {
  const parts = dotPath.split('.').filter(Boolean)
  if (parts.length === 0) return { next: structuredClone(root), removed: false }
  const cloned = structuredClone(root)
  const walk = (node: Record<string, unknown>, idx: number): boolean => {
    const key = parts[idx]!
    if (!(key in node)) return false
    if (idx === parts.length - 1) {
      delete node[key]
      return true
    }
    const child = node[key]
    if (!isPlainObject(child)) return false
    const removed = walk(child, idx + 1)
    if (removed && Object.keys(child).length === 0) {
      delete node[key]
    }
    return removed
  }
  const removed = walk(cloned, 0)
  return { next: cloned, removed }
}

export function deepMergeObjects(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (k.startsWith('$') || v === undefined) continue
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMergeObjects(out[k] as Record<string, unknown>, v)
    } else {
      out[k] = structuredClone(v)
    }
  }
  return out
}

const DEFAULT_LEAVES = flattenLeafPaths(DEFAULT_RHARNESS_CONFIG as unknown as Record<string, unknown>)

export const CONFIG_FIELD_DESCRIPTORS: readonly ConfigFieldDescriptor[] = Object.keys(DEFAULT_LEAVES)
  .sort((a, b) => a.localeCompare(b))
  .map(path => {
    const def = DEFAULT_LEAVES[path]
    const meta = FIELD_METADATA[path]
    const inferredType: ConfigFieldDescriptor['valueType'] =
      typeof def === 'boolean' ? 'boolean' : typeof def === 'number' ? 'number' : 'string|null'
    return {
      path,
      valueType: meta?.valueType ?? inferredType,
      ...(meta?.unit ? { unit: meta.unit } : {}),
      description: meta?.description ?? path,
      descriptionZh: meta?.descriptionZh ?? path,
      ...(meta?.envAliases ? { envAliases: meta.envAliases } : {}),
      defaultValue: def,
    }
  })

const DESCRIPTOR_BY_PATH = new Map<string, ConfigFieldDescriptor>(
  CONFIG_FIELD_DESCRIPTORS.map(d => [d.path, d]),
)

export function canonicalEnvVarForPath(dotPath: string): string {
  return `RHARNESS_CFG__${dotPath.replaceAll('.', '__')}`
}

/** Normalized lookup table for `RHARNESS_CFG__*` matching regardless of camelCase vs SNAKE_CASE. */
const NORMALIZED_PATH_MAP = new Map<string, string>()
const ENV_ALIAS_MAP = new Map<string, string>()

function normalizeSegment(s: string): string {
  return s.replaceAll('_', '').toLowerCase()
}

for (const desc of CONFIG_FIELD_DESCRIPTORS) {
  const norm = desc.path.split('.').map(normalizeSegment).join('__')
  NORMALIZED_PATH_MAP.set(norm, desc.path)
  for (const alias of desc.envAliases ?? []) {
    ENV_ALIAS_MAP.set(alias.toUpperCase(), desc.path)
  }
}

export function isKnownLeafPath(dotPath: string): boolean {
  return DESCRIPTOR_BY_PATH.has(dotPath)
}

export function isKnownBranchOrLeafPath(dotPath: string): boolean {
  if (!dotPath) return true
  if (DESCRIPTOR_BY_PATH.has(dotPath)) return true
  const prefix = `${dotPath}.`
  return CONFIG_FIELD_DESCRIPTORS.some(d => d.path.startsWith(prefix))
}

export function listDescriptorsUnder(prefix = ''): ConfigFieldDescriptor[] {
  const clean = prefix.trim().replace(/^\.+|\.+$/g, '')
  if (!clean) return [...CONFIG_FIELD_DESCRIPTORS]
  if (DESCRIPTOR_BY_PATH.has(clean)) return [DESCRIPTOR_BY_PATH.get(clean)!]
  const dotPrefix = `${clean}.`
  return CONFIG_FIELD_DESCRIPTORS.filter(d => d.path.startsWith(dotPrefix))
}

// ============================================================================
// 5. Smart Value Parsing (CLI & Env ergonomics: 24h, 2gb, null, booleans, JSON)
// ============================================================================

export function parseDurationToMs(raw: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)\s*$/i.exec(raw)
  if (!m) return undefined
  const num = Number(m[1])
  if (!Number.isFinite(num) || num < 0) return undefined
  const unit = m[2]!.toLowerCase()
  if (unit === 'ms') return Math.round(num)
  if (unit.startsWith('s')) return Math.round(num * 1000)
  if (unit.startsWith('m')) return Math.round(num * 60_000)
  if (unit.startsWith('h')) return Math.round(num * 3_600_000)
  if (unit.startsWith('d')) return Math.round(num * 86_400_000)
  return undefined
}

export function parseSizeToMb(raw: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(kb|mb|gb|tb)\s*$/i.exec(raw)
  if (!m) return undefined
  const num = Number(m[1])
  if (!Number.isFinite(num) || num < 0) return undefined
  const unit = m[2]!.toLowerCase()
  if (unit === 'kb') return Math.max(1, Math.round((num / 1024) * 100) / 100)
  if (unit === 'mb') return num
  if (unit === 'gb') return num * 1024
  if (unit === 'tb') return num * 1024 * 1024
  return undefined
}

/** Parses a string or raw value into the expected typed value for a given config path. */
export function parseConfigValueForPath(dotPath: string, raw: unknown): unknown {
  const desc = DESCRIPTOR_BY_PATH.get(dotPath)
  if (!desc) {
    // Allow JSON object patching when targeting a branch path
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        return JSON.parse(trimmed)
      }
    }
    return raw
  }
  if (raw === null) return null
  if (typeof raw !== 'string') return raw

  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()

  if (desc.valueType.endsWith('|null') && (lower === 'null' || lower === 'none' || lower === 'unlimited' || lower === '')) {
    return null
  }

  if (desc.valueType === 'boolean') {
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false
    throw new Error(`Invalid boolean value for ${dotPath}: "${raw}"`)
  }

  if (desc.valueType === 'number' || desc.valueType === 'number|null') {
    if (desc.unit === 'ms') {
      const dur = parseDurationToMs(trimmed)
      if (dur !== undefined) return dur
    }
    if (desc.unit === 'mb') {
      const sz = parseSizeToMb(trimmed)
      if (sz !== undefined) return sz
    }
    const n = Number(trimmed)
    if (!Number.isFinite(n) || trimmed === '') {
      throw new Error(`Invalid numeric value for ${dotPath}: "${raw}"`)
    }
    return n
  }

  // String / string|null: strip surrounding JSON quotes if passed like `"03:30"`
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try { return JSON.parse(trimmed) } catch {}
  }
  return trimmed
}

// ============================================================================
// 6. Disk & Env Layer Readers / Writers
// ============================================================================

export function defaultGlobalConfigPath(): string {
  const override = process.env.RHARNESS_GLOBAL_CONFIG_PATH?.trim()
  if (override) return resolve(override)
  return join(homedir() || '.', '.rharness', 'config.json')
}

export function defaultLocalConfigPath(stateDir: string): string {
  const override = process.env.RHARNESS_LOCAL_CONFIG_PATH?.trim()
  if (override) return resolve(override)
  return join(resolve(stateDir), 'config.json')
}

export function defaultConfigAuditPath(stateDir: string): string {
  return join(resolve(stateDir), 'config-audit.jsonl')
}

export function currentActorName(): string {
  const explicit = process.env.RHARNESS_CONFIG_ACTOR?.trim()
  if (explicit) return explicit
  try {
    const u = userInfo().username
    if (u) return u
  } catch {}
  return process.env.USER || process.env.USERNAME || 'operator'
}

interface DiskLayerRead {
  exists: boolean
  values: Record<string, unknown>
  meta: Record<string, ConfigFieldMeta>
  mtimeIso?: string
  mtimeMs?: number
  size?: number
  warnings: string[]
}

function readDiskLayer(filePath: string): DiskLayerRead {
  if (!existsSync(filePath)) {
    return { exists: false, values: {}, meta: {}, warnings: [] }
  }
  try {
    const st = statSync(filePath)
    const rawText = readFileSync(filePath, 'utf8')
    if (!rawText.trim()) {
      return { exists: true, values: {}, meta: {}, mtimeIso: st.mtime.toISOString(), mtimeMs: st.mtimeMs, size: st.size, warnings: [] }
    }
    const parsed = JSON.parse(rawText) as Record<string, unknown>
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        values: {},
        meta: {},
        mtimeIso: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
        size: st.size,
        warnings: [`${filePath} root must be a JSON object`],
      }
    }
    const rawMeta = isPlainObject(parsed.$meta) && isPlainObject((parsed.$meta as Record<string, unknown>).fields)
      ? ((parsed.$meta as Record<string, unknown>).fields as Record<string, ConfigFieldMeta>)
      : {}
    const values: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (k.startsWith('$')) continue
      values[k] = v
    }
    return {
      exists: true,
      values,
      meta: rawMeta,
      mtimeIso: st.mtime.toISOString(),
      mtimeMs: st.mtimeMs,
      size: st.size,
      warnings: [],
    }
  } catch (err) {
    return {
      exists: true,
      values: {},
      meta: {},
      warnings: [`Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
}

function writeDiskLayer(filePath: string, values: Record<string, unknown>, meta: Record<string, ConfigFieldMeta>): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload: Record<string, unknown> = {
    $schema: 'rharness-config-v1',
    ...values,
    ...(Object.keys(meta).length > 0 ? { $meta: { fields: meta } } : {}),
  }
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

interface EnvLayerRead {
  values: Record<string, unknown>
  sources: Record<string, string>
  warnings: string[]
}

function readEnvLayer(env: NodeJS.ProcessEnv): EnvLayerRead {
  let values: Record<string, unknown> = {}
  const sources: Record<string, string> = {}
  const warnings: string[] = []

  // First pass: short ergonomic aliases (`RHARNESS_BACKUP_*`)
  for (const [envKey, rawVal] of Object.entries(env)) {
    if (rawVal === undefined) continue
    const dotPath = ENV_ALIAS_MAP.get(envKey.toUpperCase())
    if (!dotPath) continue
    try {
      const parsed = parseConfigValueForPath(dotPath, rawVal)
      values = setAtPath(values, dotPath, parsed)
      sources[dotPath] = envKey
    } catch (err) {
      warnings.push(`Ignored invalid env ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Second pass: generic canonical `RHARNESS_CFG__*` (higher specificity than short alias if both set)
  for (const [envKey, rawVal] of Object.entries(env)) {
    if (rawVal === undefined) continue
    if (!envKey.toUpperCase().startsWith('RHARNESS_CFG__')) continue
    const body = envKey.slice('RHARNESS_CFG__'.length)
    const norm = body.split('__').map(normalizeSegment).join('__')
    const dotPath = NORMALIZED_PATH_MAP.get(norm)
    if (!dotPath) {
      warnings.push(`Unknown config env variable: ${envKey}`)
      continue
    }
    try {
      const parsed = parseConfigValueForPath(dotPath, rawVal)
      values = setAtPath(values, dotPath, parsed)
      sources[dotPath] = envKey
    } catch (err) {
      warnings.push(`Ignored invalid env ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { values, sources, warnings }
}

// ============================================================================
// 7. LayeredConfigManager (Live Engine + Hot Reload + Provenance + Audit)
// ============================================================================

export interface ClusterConfigAdapter {
  read(): ConfigLayerDocument | undefined
  write(doc: ConfigLayerDocument): void
  locationLabel?: string
}

export interface LayeredConfigOptions {
  stateDir: string
  globalConfigPath?: string
  localConfigPath?: string
  auditLogPath?: string
  cluster?: ClusterConfigAdapter
  env?: NodeJS.ProcessEnv
  initialRuntimeOverrides?: Record<string, unknown>
  actor?: string
  watchFiles?: boolean
}

/**
 * Multi-layer configuration manager resolving `default < global < cluster < local < env < runtime`,
 * tracking per-field override provenance, detecting manual JSON edits, hot-reloading disk changes,
 * and recording an append-only mutation audit trail.
 */
export class LayeredConfigManager {
  readonly stateDir: string
  readonly globalPath: string
  readonly localPath: string
  readonly auditPath: string
  private readonly cluster?: ClusterConfigAdapter
  private readonly envSource: () => NodeJS.ProcessEnv
  private runtimeDoc: ConfigLayerDocument = { values: {}, meta: {} }
  private cachedGlobal?: DiskLayerRead
  private cachedLocal?: DiskLayerRead
  private cachedEffective?: RHarnessConfig
  private lastSignature = ''
  private readonly listeners = new Set<(next: RHarnessConfig, prev?: RHarnessConfig) => void>()
  private readonly watchers: FSWatcher[] = []
  private reloadDebounce?: ReturnType<typeof setTimeout>

  constructor(options: LayeredConfigOptions) {
    this.stateDir = resolve(options.stateDir)
    this.globalPath = resolve(options.globalConfigPath ?? defaultGlobalConfigPath())
    this.localPath = resolve(options.localConfigPath ?? defaultLocalConfigPath(this.stateDir))
    this.auditPath = resolve(options.auditLogPath ?? defaultConfigAuditPath(this.stateDir))
    this.cluster = options.cluster
    this.envSource = options.env ? () => options.env! : () => process.env

    if (options.initialRuntimeOverrides) {
      const now = new Date().toISOString()
      const actor = options.actor ?? currentActorName()
      const flat = flattenLeafPaths(options.initialRuntimeOverrides)
      for (const [p, v] of Object.entries(flat)) {
        if (!isKnownLeafPath(p)) continue
        const parsed = parseConfigValueForPath(p, v)
        this.runtimeDoc.values = setAtPath(this.runtimeDoc.values, p, parsed)
        this.runtimeDoc.meta[p] = {
          updatedAt: now,
          updatedBy: actor,
          via: 'cli',
          note: 'CLI startup override',
          valueDigest: valueDigest(parsed),
        }
      }
    }

    this.reload(false)
    if (options.watchFiles) this.startWatchers()
  }

  private startWatchers(): void {
    const dirs = new Set([dirname(this.globalPath), dirname(this.localPath)])
    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      try {
        const watcher = watch(dir, { persistent: false }, (_event, fileName) => {
          if (!fileName) return
          const name = String(fileName)
          if (name.endsWith('.json')) {
            if (this.reloadDebounce) clearTimeout(this.reloadDebounce)
            this.reloadDebounce = setTimeout(() => { this.reload(true) }, 120)
            this.reloadDebounce.unref?.()
          }
        })
        watcher.on('error', () => {})
        this.watchers.push(watcher)
      } catch {}
    }
  }

  close(): void {
    if (this.reloadDebounce) clearTimeout(this.reloadDebounce)
    for (const w of this.watchers) {
      try { w.close() } catch {}
    }
    this.watchers.length = 0
  }

  onChange(listener: (next: RHarnessConfig, prev?: RHarnessConfig) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private statSignature(filePath: string): string {
    try {
      if (!existsSync(filePath)) return 'missing'
      const st = statSync(filePath)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return 'err'
    }
  }

  private refreshDiskCachesIfNeeded(): void {
    const gSig = this.statSignature(this.globalPath)
    if (!this.cachedGlobal || `${this.cachedGlobal.mtimeMs ?? 'missing'}:${this.cachedGlobal.size ?? ''}` !== gSig) {
      this.cachedGlobal = readDiskLayer(this.globalPath)
    }
    const lSig = this.statSignature(this.localPath)
    if (!this.cachedLocal || `${this.cachedLocal.mtimeMs ?? 'missing'}:${this.cachedLocal.size ?? ''}` !== lSig) {
      this.cachedLocal = readDiskLayer(this.localPath)
    }
  }

  private readClusterDoc(): { exists: boolean; values: Record<string, unknown>; meta: Record<string, ConfigFieldMeta> } {
    const doc = this.cluster?.read()
    if (!doc) return { exists: false, values: {}, meta: {} }
    return {
      exists: Object.keys(doc.values ?? {}).length > 0,
      values: isPlainObject(doc.values) ? doc.values : {},
      meta: isPlainObject(doc.meta) ? doc.meta : {},
    }
  }

  /** Recomputes effective config across all 6 layers and notifies listeners if anything changed. */
  reload(emit = true): RHarnessConfig {
    this.cachedGlobal = readDiskLayer(this.globalPath)
    this.cachedLocal = readDiskLayer(this.localPath)
    const env = readEnvLayer(this.envSource())
    const cluster = this.readClusterDoc()

    let merged: Record<string, unknown> = structuredClone(DEFAULT_RHARNESS_CONFIG) as unknown as Record<string, unknown>
    for (const layerValues of [this.cachedGlobal.values, cluster.values, this.cachedLocal.values, env.values, this.runtimeDoc.values]) {
      merged = deepMergeObjects(merged, layerValues)
    }

    let validated: RHarnessConfig
    try {
      validated = RHarnessConfigSchema.parse(merged)
    } catch {
      // Fallback safely to field-by-field validation so one corrupted external edit cannot brick startup
      validated = structuredClone(DEFAULT_RHARNESS_CONFIG)
      const flat = flattenLeafPaths(merged)
      for (const [path, val] of Object.entries(flat)) {
        if (!isKnownLeafPath(path)) continue
        try {
          const candidate = setAtPath(validated as unknown as Record<string, unknown>, path, val)
          validated = RHarnessConfigSchema.parse(candidate)
        } catch {}
      }
    }

    const prev = this.cachedEffective
    const nextSig = JSON.stringify(validated)
    this.cachedEffective = validated
    if (emit && this.lastSignature && nextSig !== this.lastSignature) {
      this.lastSignature = nextSig
      for (const fn of this.listeners) {
        try { fn(validated, prev) } catch {}
      }
    } else {
      this.lastSignature = nextSig
    }
    return validated
  }

  /** Returns current effective validated config, automatically picking up external JSON edits. */
  getConfig(): RHarnessConfig {
    this.refreshDiskCachesIfNeeded()
    return this.reload(true)
  }

  /** Gets the effective value at an optional dot path (empty string returns full config). */
  get(dotPath = ''): unknown {
    const cfg = this.getConfig()
    const clean = dotPath.trim().replace(/^\.+|\.+$/g, '')
    if (!clean) return cfg
    const res = getAtPath(cfg, clean)
    if (!res.found) throw new Error(`Unknown config path: ${clean}`)
    return res.value
  }

  /** Returns full provenance/override-chain traces for one field, a subtree, or the entire config. */
  trace(dotPath = ''): ConfigFieldTrace[] {
    this.refreshDiskCachesIfNeeded()
    const effective = this.reload(false)
    const clean = dotPath.trim().replace(/^\.+|\.+$/g, '')
    if (clean && !isKnownBranchOrLeafPath(clean)) {
      throw new Error(`Unknown config path: ${clean}`)
    }
    const descriptors = listDescriptorsUnder(clean)
    const g = this.cachedGlobal ?? readDiskLayer(this.globalPath)
    const l = this.cachedLocal ?? readDiskLayer(this.localPath)
    const c = this.readClusterDoc()
    const env = readEnvLayer(this.envSource())

    const layerSpecs: {
      scope: ConfigScope
      values: Record<string, unknown>
      meta: Record<string, ConfigFieldMeta>
      location: string
      mtimeIso?: string
      envSources?: Record<string, string>
    }[] = [
      { scope: 'default', values: DEFAULT_RHARNESS_CONFIG as unknown as Record<string, unknown>, meta: {}, location: 'built-in default' },
      { scope: 'global', values: g.values, meta: g.meta, location: this.globalPath, ...(g.mtimeIso ? { mtimeIso: g.mtimeIso } : {}) },
      { scope: 'cluster', values: c.values, meta: c.meta, location: this.cluster?.locationLabel ?? 'datacenter-kv' },
      { scope: 'local', values: l.values, meta: l.meta, location: this.localPath, ...(l.mtimeIso ? { mtimeIso: l.mtimeIso } : {}) },
      { scope: 'env', values: env.values, meta: {}, location: 'process.env', envSources: env.sources },
      { scope: 'runtime', values: this.runtimeDoc.values, meta: this.runtimeDoc.meta, location: 'runtime-memory' },
    ]

    return descriptors.map(desc => {
      const eff = getAtPath(effective, desc.path).value
      const entries: ConfigLayerEntry[] = layerSpecs.map(spec => {
        const hit = getAtPath(spec.values, desc.path)
        if (!hit.found) {
          return {
            scope: spec.scope,
            present: false,
            active: false,
            location: spec.location,
          }
        }
        if (spec.scope === 'default') {
          return {
            scope: 'default',
            present: true,
            value: hit.value,
            active: false,
            location: spec.location,
            via: 'default',
          }
        }
        if (spec.scope === 'env') {
          const envKey = spec.envSources?.[desc.path] ?? canonicalEnvVarForPath(desc.path)
          return {
            scope: 'env',
            present: true,
            value: hit.value,
            active: false,
            location: `env:${envKey}`,
            via: 'env',
          }
        }
        const m = spec.meta[desc.path]
        const digestNow = valueDigest(hit.value)
        const manuallyEdited = (spec.scope === 'global' || spec.scope === 'local')
          && (!m || (m.valueDigest !== undefined && m.valueDigest !== digestNow))
        return {
          scope: spec.scope,
          present: true,
          value: hit.value,
          active: false,
          location: spec.location,
          ...(manuallyEdited
            ? {
                via: 'manual-file-edit' as const,
                ...(spec.mtimeIso ? { updatedAt: spec.mtimeIso } : {}),
                manuallyEdited: true,
              }
            : {
                ...(m?.updatedAt ? { updatedAt: m.updatedAt } : spec.mtimeIso ? { updatedAt: spec.mtimeIso } : {}),
                ...(m?.updatedBy ? { updatedBy: m.updatedBy } : {}),
                ...(m?.via ? { via: m.via } : {}),
                ...(m?.note ? { note: m.note } : {}),
              }),
        }
      })

      // Determine winning scope (highest-precedence present layer) and mark shadowed layers
      let winningIdx = 0
      for (let i = 0; i < entries.length; i++) {
        if (entries[i]!.present) winningIdx = i
      }
      const winnerScope = entries[winningIdx]!.scope
      entries[winningIdx]!.active = true
      for (let i = 0; i < winningIdx; i++) {
        if (entries[i]!.present) entries[i]!.shadowedBy = winnerScope
      }

      return {
        path: desc.path,
        effectiveValue: eff,
        effectiveScope: winnerScope,
        defaultValue: desc.defaultValue,
        isOverridden: winnerScope !== 'default' || JSON.stringify(eff) !== JSON.stringify(desc.defaultValue),
        valueType: desc.valueType,
        ...(desc.unit ? { unit: desc.unit } : {}),
        description: desc.description,
        descriptionZh: desc.descriptionZh,
        envVar: canonicalEnvVarForPath(desc.path),
        envAliases: desc.envAliases ?? [],
        layers: entries,
      }
    })
  }

  /** Returns only fields whose effective value or active scope differs from built-in default. */
  diff(dotPath = ''): ConfigFieldTrace[] {
    return this.trace(dotPath).filter(t => t.isOverridden)
  }

  /** Summarizes every scope's path, existence, field count, and parse warnings. */
  scopes(): ConfigScopeInfo[] {
    this.refreshDiskCachesIfNeeded()
    const g = this.cachedGlobal ?? readDiskLayer(this.globalPath)
    const l = this.cachedLocal ?? readDiskLayer(this.localPath)
    const c = this.readClusterDoc()
    const env = readEnvLayer(this.envSource())
    const rtLeaves = flattenLeafPaths(this.runtimeDoc.values)

    return [
      {
        scope: 'default',
        writable: false,
        exists: true,
        location: 'built-in default',
        fieldCount: CONFIG_FIELD_DESCRIPTORS.length,
      },
      {
        scope: 'global',
        writable: true,
        exists: g.exists,
        location: this.globalPath,
        fieldCount: Object.keys(flattenLeafPaths(g.values)).length,
        ...(g.mtimeIso ? { updatedAt: g.mtimeIso } : {}),
        ...(g.warnings.length ? { warnings: g.warnings } : {}),
      },
      {
        scope: 'cluster',
        writable: Boolean(this.cluster),
        exists: c.exists,
        location: this.cluster?.locationLabel ?? 'datacenter-kv (unavailable offline)',
        fieldCount: Object.keys(flattenLeafPaths(c.values)).length,
      },
      {
        scope: 'local',
        writable: true,
        exists: l.exists,
        location: this.localPath,
        fieldCount: Object.keys(flattenLeafPaths(l.values)).length,
        ...(l.mtimeIso ? { updatedAt: l.mtimeIso } : {}),
        ...(l.warnings.length ? { warnings: l.warnings } : {}),
      },
      {
        scope: 'env',
        writable: false,
        exists: Object.keys(env.sources).length > 0,
        location: 'process.env (RHARNESS_CFG__* / RHARNESS_BACKUP_*)',
        fieldCount: Object.keys(env.sources).length,
        ...(env.warnings.length ? { warnings: env.warnings } : {}),
      },
      {
        scope: 'runtime',
        writable: true,
        exists: Object.keys(rtLeaves).length > 0,
        location: 'runtime-memory (ephemeral)',
        fieldCount: Object.keys(rtLeaves).length,
      },
    ]
  }

  private validateCandidateValue(dotPath: string, parsedValue: unknown): unknown {
    // Validate by patching onto a fresh default config and running the full Zod schema!
    const testConfig = setAtPath(structuredClone(DEFAULT_RHARNESS_CONFIG) as unknown as Record<string, unknown>, dotPath, parsedValue)
    const validated = RHarnessConfigSchema.parse(testConfig)
    return getAtPath(validated, dotPath).value
  }

  private appendAudit(entry: ConfigAuditEntry): void {
    try {
      mkdirSync(dirname(this.auditPath), { recursive: true })
      appendFileSync(this.auditPath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {}
  }

  /** Reads recent audit history entries (newest first), optionally filtered by path prefix or scope. */
  history(options?: { path?: string; scope?: WritableConfigScope; limit?: number }): ConfigAuditEntry[] {
    if (!existsSync(this.auditPath)) return []
    const limit = Math.max(1, Math.min(500, options?.limit ?? 50))
    const pathFilter = options?.path?.trim()
    try {
      const lines = readFileSync(this.auditPath, 'utf8').split(/\r?\n/).filter(Boolean)
      const out: ConfigAuditEntry[] = []
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const item = JSON.parse(lines[i]!) as ConfigAuditEntry
          if (options?.scope && item.scope !== options.scope) continue
          if (pathFilter && item.path !== pathFilter && !item.path.startsWith(`${pathFilter}.`)) continue
          out.push(item)
        } catch {}
      }
      return out
    } catch {
      return []
    }
  }

  private readMutableScope(scope: WritableConfigScope): { values: Record<string, unknown>; meta: Record<string, ConfigFieldMeta> } {
    if (scope === 'global') {
      const d = readDiskLayer(this.globalPath)
      return { values: d.values, meta: { ...d.meta } }
    }
    if (scope === 'local') {
      const d = readDiskLayer(this.localPath)
      return { values: d.values, meta: { ...d.meta } }
    }
    if (scope === 'cluster') {
      if (!this.cluster) throw new Error('Cluster config scope is unavailable in offline mode without a connected Data Center store')
      const d = this.readClusterDoc()
      return { values: structuredClone(d.values), meta: { ...d.meta } }
    }
    return { values: structuredClone(this.runtimeDoc.values), meta: { ...this.runtimeDoc.meta } }
  }

  private writeMutableScope(scope: WritableConfigScope, values: Record<string, unknown>, meta: Record<string, ConfigFieldMeta>): void {
    if (scope === 'global') {
      writeDiskLayer(this.globalPath, values, meta)
      return
    }
    if (scope === 'local') {
      writeDiskLayer(this.localPath, values, meta)
      return
    }
    if (scope === 'cluster') {
      if (!this.cluster) throw new Error('Cluster config scope is unavailable')
      this.cluster.write({ $schema: 'rharness-config-v1', values, meta })
      return
    }
    this.runtimeDoc = { values, meta }
  }

  /** Sets a single leaf path (or merges a subtree object) in the specified scope with schema validation + audit logging. */
  set(
    dotPath: string,
    rawValue: unknown,
    scope: WritableConfigScope = 'local',
    actor?: ConfigMutationActor,
  ): {
    scope: WritableConfigScope
    path: string
    value: unknown
    effective: RHarnessConfig
    trace: ConfigFieldTrace[]
    shadowedBy?: ConfigScope
  } {
    const clean = dotPath.trim().replace(/^\.+|\.+$/g, '')
    if (!clean || !isKnownBranchOrLeafPath(clean)) {
      throw new Error(`Unknown config path: ${clean || '(empty)'}`)
    }
    const now = new Date().toISOString()
    const updatedBy = actor?.updatedBy?.trim() || currentActorName()
    const via: ConfigChangeVia = actor?.via ?? 'api'
    const note = actor?.note?.trim() || undefined

    const current = this.readMutableScope(scope)

    if (isKnownLeafPath(clean)) {
      const oldHit = getAtPath(current.values, clean)
      const parsed = parseConfigValueForPath(clean, rawValue)
      const validatedVal = this.validateCandidateValue(clean, parsed)
      const nextValues = setAtPath(current.values, clean, validatedVal)
      current.meta[clean] = {
        updatedAt: now,
        updatedBy,
        via,
        ...(note ? { note } : {}),
        valueDigest: valueDigest(validatedVal),
      }
      this.writeMutableScope(scope, nextValues, current.meta)
      this.appendAudit({
        at: now,
        scope,
        action: 'set',
        path: clean,
        ...(oldHit.found ? { oldValue: oldHit.value } : {}),
        newValue: validatedVal,
        updatedBy,
        via,
        ...(note ? { note } : {}),
      })
      const effective = this.reload(true)
      const traces = this.trace(clean)
      const targetLayer = traces[0]?.layers.find(l => l.scope === scope)
      return {
        scope,
        path: clean,
        value: validatedVal,
        effective,
        trace: traces,
        ...(targetLayer?.shadowedBy ? { shadowedBy: targetLayer.shadowedBy } : {}),
      }
    }

    // Subtree object patch
    const parsedObj = parseConfigValueForPath(clean, rawValue)
    if (!isPlainObject(parsedObj)) {
      throw new Error(`Path "${clean}" is a config group; provide a JSON object or target a leaf field`)
    }
    const flatLeaves = flattenLeafPaths(parsedObj, clean)
    let nextValues = current.values
    for (const [leafPath, leafRaw] of Object.entries(flatLeaves)) {
      if (!isKnownLeafPath(leafPath)) {
        throw new Error(`Unknown config path inside patch: ${leafPath}`)
      }
      const oldHit = getAtPath(nextValues, leafPath)
      const parsed = parseConfigValueForPath(leafPath, leafRaw)
      const validatedVal = this.validateCandidateValue(leafPath, parsed)
      nextValues = setAtPath(nextValues, leafPath, validatedVal)
      current.meta[leafPath] = {
        updatedAt: now,
        updatedBy,
        via,
        ...(note ? { note } : {}),
        valueDigest: valueDigest(validatedVal),
      }
      this.appendAudit({
        at: now,
        scope,
        action: 'patch',
        path: leafPath,
        ...(oldHit.found ? { oldValue: oldHit.value } : {}),
        newValue: validatedVal,
        updatedBy,
        via,
        ...(note ? { note } : {}),
      })
    }
    this.writeMutableScope(scope, nextValues, current.meta)
    const effective = this.reload(true)
    return {
      scope,
      path: clean,
      value: getAtPath(effective, clean).value,
      effective,
      trace: this.trace(clean),
    }
  }

  /** Removes an override at `dotPath` (leaf or subtree) from `scope`, allowing lower layers to take effect. */
  unset(
    dotPath: string,
    scope: WritableConfigScope = 'local',
    actor?: ConfigMutationActor,
  ): {
    scope: WritableConfigScope
    path: string
    removed: boolean
    effective: RHarnessConfig
    trace: ConfigFieldTrace[]
  } {
    const clean = dotPath.trim().replace(/^\.+|\.+$/g, '')
    if (!clean || !isKnownBranchOrLeafPath(clean)) {
      throw new Error(`Unknown config path: ${clean || '(empty)'}`)
    }
    const now = new Date().toISOString()
    const updatedBy = actor?.updatedBy?.trim() || currentActorName()
    const via: ConfigChangeVia = actor?.via ?? 'api'
    const note = actor?.note?.trim() || undefined

    const current = this.readMutableScope(scope)
    const oldHit = getAtPath(current.values, clean)
    const { next, removed } = deleteAtPath(current.values, clean)

    // Clean metadata for this leaf or subtree
    for (const key of Object.keys(current.meta)) {
      if (key === clean || key.startsWith(`${clean}.`)) {
        delete current.meta[key]
      }
    }

    if (removed) {
      this.writeMutableScope(scope, next, current.meta)
      this.appendAudit({
        at: now,
        scope,
        action: 'unset',
        path: clean,
        ...(oldHit.found ? { oldValue: oldHit.value } : {}),
        updatedBy,
        via,
        ...(note ? { note } : {}),
      })
    }
    const effective = this.reload(true)
    return {
      scope,
      path: clean,
      removed,
      effective,
      trace: this.trace(clean),
    }
  }

  /** Resets an entire writable scope (clears all overrides in that scope). */
  resetScope(scope: WritableConfigScope, actor?: ConfigMutationActor): { effective: RHarnessConfig } {
    const now = new Date().toISOString()
    const updatedBy = actor?.updatedBy?.trim() || currentActorName()
    const via: ConfigChangeVia = actor?.via ?? 'api'
    const note = actor?.note?.trim() || undefined
    this.writeMutableScope(scope, {}, {})
    this.appendAudit({
      at: now,
      scope,
      action: 'reset',
      path: '*',
      updatedBy,
      via,
      ...(note ? { note } : {}),
    })
    return { effective: this.reload(true) }
  }
}

// ============================================================================
// 8. Human-Readable CLI Formatters for Override Chain Trace
// ============================================================================

export function formatConfigValue(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return '<unset>'
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

export function formatTraceText(traces: readonly ConfigFieldTrace[], options?: { onlyOverridden?: boolean; mode?: 'live' | 'offline' }): string {
  const list = options?.onlyOverridden ? traces.filter(t => t.isOverridden) : traces
  if (list.length === 0) return '(no matching configuration fields)'
  const lines: string[] = []
  if (options?.mode) {
    lines.push(`[source: ${options.mode === 'live' ? 'running standalone server' : 'offline files + current shell env'}]`)
  }
  for (const t of list) {
    lines.push(`${t.path} = ${formatConfigValue(t.effectiveValue)}  (effective: ${t.effectiveScope}${t.isOverridden ? '' : ', default'})`)
    for (const layer of t.layers) {
      const marker = layer.active ? '[*]' : layer.present ? '[x]' : '[-]'
      const valText = layer.present ? formatConfigValue(layer.value) : '<unset>'
      const metaParts: string[] = []
      if (layer.present && layer.scope !== 'default') {
        metaParts.push(layer.location)
        if (layer.manuallyEdited) metaParts.push('manual-file-edit')
        else if (layer.via && layer.via !== 'env') metaParts.push(`via ${layer.via}`)
        if (layer.updatedBy) metaParts.push(`by ${layer.updatedBy}`)
        if (layer.updatedAt) metaParts.push(`@ ${layer.updatedAt}`)
        if (layer.note) metaParts.push(`note: ${layer.note}`)
        if (layer.shadowedBy) metaParts.push(`shadowed by ${layer.shadowedBy}`)
      }
      const suffix = metaParts.length > 0 ? `  (${metaParts.join(' | ')})` : ''
      lines.push(`  ${marker} ${layer.scope.padEnd(7)} : ${valText}${suffix}`)
    }
  }
  return lines.join('\n')
}
