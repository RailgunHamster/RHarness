import { PromptCache, usePromptDirectory } from './federation-prompts.ts'
import type { HistoryPrompt, HistoryRequest } from '../app/federation-history.ts'
import { ResourceLibrary } from './federation-resources.tsx'
import { useBackAction } from './app-back.ts'
import { createPortal } from 'react-dom'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentRole,
  AuditConfig,
  ReviewOptions,
  AuditState,
  CollaborationSpace,
  NativeCreation,
  NativeGoalInfo,
  NativeIndex,
  NativeModel,
  NativeSendReceipt,
  NativeSession,
  PermissionPreset,
  NativeView,
  RuntimeId,
  SpaceIterationConfig,
  SpaceTrack,
} from '../app/federation-types.ts'
import { patrolTimeoutMinutes } from '../app/federation-types.ts'
import type { CreationPermissions } from '../app/federation-permissions.ts'
import { CodexApprovalControl, PermissionFields, permissionLabel, SessionPermissionControl } from './federation-permissions.tsx'
import { buildSessionGroups, GroupDialog, SessionTree, type GroupDraft } from './federation-groups.tsx'
import { useComposerKeys } from './federation-composer.tsx'
import { Button, Icon, Input, Modal, SegmentedControl, StateDot, Switch, Tag } from './controls.tsx'
import { DirectoryInput } from './directory-picker.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { readPersistedState, usePersistedState, useTextDraft, writePersistedState } from './panel-draft.ts'
import {
  AttachmentChips,
  ResourcePickerModal,
  RichGoalEditor,
  uploadResourceFile,
  type ResourceAttachment,
} from './resource-picker.tsx'
import { SelectMenu, type SelectMenuOption } from './select-menu.tsx'
import { projectName, sessionSortOptions, type SessionSort } from './session-sort.ts'
import { SessionPathButton, SessionPickerField, SessionPickerModal } from './session-picker.tsx'
import { trace } from './diagnostics.ts'
import { formatSmartTimestamp, standaloneFetch, type Lang } from './node-api.ts'
import styles from './federation.css?raw'

type Models = { models: NativeModel[]; permissionPresets?: PermissionPreset[] }
type Pane = 'sessions' | 'chat' | 'audit'
type Section = 'chats' | 'spaces' | 'agents'
type Mode = 'steer' | 'queue'
const api = 'federation/'
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const nameOf = (item: NativeSession) => item.title.trim() || item.id
const timestamp = (at: number, lang: Lang) => formatSmartTimestamp(new Date(at).toISOString(), lang)
// crypto.randomUUID is limited to secure origins. Device-group web clients also use LAN HTTP.
function messageId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-')
}

const Markdown = memo(MarkdownText)

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Grok Build (Cursor)',
  claude: 'Claude Code',
  chatgpt: 'ChatGPT',
}

const RUNTIME_CREATION_SPECS: Record<RuntimeId, {
  protocol: string
  zhSummary: string
  enSummary: string
  zhDefaults: string
  enDefaults: string
  canCreate: boolean
}> = {
  dsh: {
    protocol: 'DSH Native Session Bridge (POST /create)',
    zhSummary: '立即在本机 DSH 创建真实主会话，可在 DSH 网页端同步打开和继续对话。',
    enSummary: 'Creates a real DSH main session immediately; openable in DSH Web.',
    zhDefaults: '未指定的项继承本机 DSH 当前默认工作区、已启用插件/工具、记忆与权限策略。',
    enDefaults: 'Unspecified fields inherit local DSH workspace, enabled plugins/tools, and policies.',
    canCreate: true,
  },
  codex: {
    protocol: 'codex app-server JSON-RPC (thread/start)',
    zhSummary: '立即调用本地 codex app-server 创建真实线程，生成 codex://threads/<id> 深度链接。',
    enSummary: 'Calls codex app-server thread/start immediately and yields a codex:// deep link.',
    zhDefaults: '未显式选择的审批策略、沙箱与模型会沿用目标机 ~/.codex/config.toml 默认值。',
    enDefaults: 'Unspecified approval policy, sandbox, and model inherit ~/.codex/config.toml defaults.',
    canCreate: true,
  },
  antigravity: {
    protocol: 'Antigravity CLI (agy --input-format stream-json)',
    zhSummary: '新建时先持久化保存草稿（刷新或重启不丢），发送第一条消息后按此处目录、模型与强度启动 agy CLI 并正式落盘绑定 conversation_id。',
    enSummary: 'Registers a session draft; first message spawns agy CLI with these exact flags and binds its conversation_id.',
    zhDefaults: '未指定模型/强度时使用本机 agy CLI 默认设置；之后可在 agy agentview 查看。',
    enDefaults: 'Unspecified model/effort uses local agy CLI defaults; visible later in agy agentview.',
    canCreate: true,
  },
  cursor: {
    protocol: 'Grok Build · Agent CLI + Desktop',
    zhSummary: 'Windows 节点可启用桌面桥接，操作当前可见的原对话。其他桌面历史只读。新建对话使用 Agent CLI。',
    enSummary: 'Opt into the Windows bridge to control a visible desktop chat. Other desktop history stays read-only. New chats use Agent CLI.',
    zhDefaults: '使用 Agent CLI 自己的登录状态和模型列表，未指定模型时使用 Auto。',
    enDefaults: 'Uses the Agent CLI login and model list. The default model is Auto.',
    canCreate: true,
  },
  claude: {
    protocol: 'Claude Code CLI (claude -p --output-format stream-json)',
    zhSummary: '分配独立会话 UUID，发送消息时按指定工作目录、模型、权限模式与系统指令执行 --resume 续聊。',
    enSummary: 'Allocates a dedicated session UUID; runs claude -p --resume with the chosen flags.',
    zhDefaults: '未指定权限模式或模型时沿用目标机 Claude Code CLI 本地配置。',
    enDefaults: 'Unspecified permission mode or model inherits local Claude Code CLI settings.',
    canCreate: true,
  },
  chatgpt: {
    protocol: 'ChatGPT Workspace Agents API (trigger only)',
    zhSummary: 'ChatGPT 官方 API 不支持直接新建空白个人会话，请先在 ChatGPT 后台创建 Workspace Agent 并在「智能体与连接」页登记。',
    enSummary: 'ChatGPT Workspace Agents API does not create blank chats; register an existing Workspace Agent in Agents & Runtimes.',
    zhDefaults: '仅关联已存在的 Workspace Agent，不以普通 Completion API 冒充个人网页对话。',
    enDefaults: 'Only links existing Workspace Agents; never fakes personal web chats.',
    canCreate: false,
  },
}

const ROLE_LABELS: Record<AgentRole, [string, string]> = {
  executor: ['执行者', 'Executor'],
  auditor: ['审计员', 'Auditor'],
  designer: ['设计师', 'Designer'],
  advisor: ['顾问', 'Advisor'],
  coordinator: ['总负责人', 'Project lead'],
  assistant: ['助理', 'Assistant'],
}

const ROLE_DESCRIPTIONS: Record<AgentRole, [string, string]> = {
  executor: ['负责实现、执行命令并提交交付，触发自动验收。', 'Implements tasks and submits deliveries for review.'],
  auditor: ['独立核对验收标准与证据，给出通过、返工或请人拍板结论。', 'Independently verifies evidence and issues approve/rework/ask_user verdicts.'],
  designer: ['架构、交互与方案评审；验收标准变更时自动同步，也可一键邀审方案或由执行者通过 MCP 求助。', 'Architecture & UX reviewer; receives requirement syncs and on-demand design reviews.'],
  advisor: ['领域专家与第二意见（如 ChatGPT/Claude 会话）；返工受阻或有技术分歧时一键诊断参考。', 'Domain advisor for second opinions and diagnosing stuck rework loops.'],
  coordinator: ['按需协调不同对话的架构、依赖与分工。', 'Coordinates architecture and dependencies on demand.'],
  assistant: ['记录、整理与文档归档；可一键将当前空间目标、动态与验收结论整理为纪要。', 'Summarizes space decisions, criteria, and outcomes into clean notes.'],
}

const ROLE_CONSULT_LABELS: Partial<Record<AgentRole, [string, string]>> = {
  designer: ['审方案', 'Review design'],
  advisor: ['请诊断', 'Consult'],
  coordinator: ['请统筹', 'Coordinate'],
  assistant: ['整理纪要', 'Summarize'],
}

interface ReworkLimitsValue extends ReviewOptions {
  maxReworks: number
  unlimitedReworks: boolean
  maxDurationMinutes: number
  maxNoProgressRounds: number
  checkpointEveryRounds: number
  checkpointEveryMinutes: number
  stopCondition: string
}

function reviewSettings(v: ReviewOptions): ReviewOptions {
  return { requireEvidence: v.requireEvidence, reviewTimeoutMinutes: v.reviewTimeoutMinutes,
    askOnConflict: v.askOnConflict, backupAuditor: v.backupAuditor }
}

function ReviewSettings({value, onChange, index, zh, excluded}: {
  value: ReworkLimitsValue; onChange: (v: ReworkLimitsValue) => void
  index: NativeIndex; zh: boolean; excluded: string[]
}) {
  const patch = (p: ReviewOptions) => onChange({...value, ...p})
  const unavailable = new Set([...excluded, ...index.bindings.map(b => b.executor)])
  return <details className="rf-limits-box">
    <summary>{zh ? '原生取证与候补审计' : 'Native evidence and backup review'}</summary>
    <div className="rf-row"><span>{zh ? '通过前必须独立取证' : 'Require evidence to approve'}</span>
      <Switch label="require-evidence" checked={!!value.requireEvidence} onChange={requireEvidence => patch({requireEvidence})} /></div>
    <small>{zh ? '优先使用同节点、同项目的原生只读工具。未取得本轮工具回执和证据时标记为“仅核对材料”。开启强制取证后不能据此通过。' : 'Prefer native read-only tools on the same device and project. Without a successful tool record and evidence, the review is marked report-only and cannot pass a required check.'}</small>
    <div className="rf-row"><span>{zh ? '会签意见不一致时询问我' : 'Ask me when reviewers disagree'}</span>
      <Switch label="ask-on-conflict" checked={!!value.askOnConflict} onChange={askOnConflict => patch({askOnConflict})} /></div>
    <label>{zh ? '审计超时（分钟）' : 'Review timeout (minutes)'}
      <input type="number" min={1} max={240} aria-label="review-timeout" value={value.reviewTimeoutMinutes ?? ''} placeholder="10"
        onBlur={e => { if (!e.target.value) patch({reviewTimeoutMinutes:10}) }}
        onChange={e => patch({reviewTimeoutMinutes: e.target.value ? Math.min(240, Math.max(1, Math.floor(Number(e.target.value)))) : undefined})} /></label>
    <SessionPickerField ariaLabel="backup-auditor" sessions={index.sessions.filter(s => ![s.id, ...(s.aliases ?? [])].some(id => unavailable.has(id)))}
      devices={index.devices} value={value.backupAuditor ?? ''} onChange={backupAuditor => patch({backupAuditor})}
      placeholder={zh ? '选择候补审计员（可选）' : 'Optional backup reviewer'}
      modalTitle={zh ? '选择候补审计员' : 'Choose backup reviewer'} zh={zh} lang={zh ? 'zh' : 'en'} />
    {value.backupAuditor && <Button type="button" size="sm" onClick={() => patch({backupAuditor: ''})}>{zh ? '移除候补' : 'Remove backup'}</Button>}
    <small>{zh ? '主审离线、超时或额度不足时，同一份送审材料会发给候补。候补只代一票。' : 'When a reviewer goes offline, times out or reaches quota, the backup receives the same material and replaces one vote.'}</small>
  </details>
}

function formatReworkLimits(
  cfg: {
    maxReworks: number
    unlimitedReworks?: boolean
    maxDurationMinutes?: number
    maxNoProgressRounds?: number
    checkpointEveryRounds?: number
    checkpointEveryMinutes?: number
    stopCondition?: string
  },
  zh: boolean,
): string {
  const parts: string[] = [
    cfg.unlimitedReworks
      ? (zh ? '次数不限' : 'Unlimited reworks')
      : (zh ? `最多 ${cfg.maxReworks} 次` : `Up to ${cfg.maxReworks} reworks`),
  ]
  if (cfg.maxDurationMinutes && cfg.maxDurationMinutes > 0) {
    parts.push(zh ? `限 ${cfg.maxDurationMinutes} 分钟` : `Max ${cfg.maxDurationMinutes}m`)
  }
  if (cfg.maxNoProgressRounds && cfg.maxNoProgressRounds > 0) {
    parts.push(zh ? `同错 ${cfg.maxNoProgressRounds} 轮熔断` : `Fuse after ${cfg.maxNoProgressRounds} repeats`)
  }
  if (cfg.checkpointEveryRounds && cfg.checkpointEveryRounds > 0) {
    parts.push(zh ? '每 ' + cfg.checkpointEveryRounds + ' 项工作巡检' : 'Review every ' + cfg.checkpointEveryRounds + ' work units')
  }
  const timeout = patrolTimeoutMinutes(cfg)
  if (timeout) parts.push(zh ? timeout + ' 分钟耗时检查' : timeout + ' min slow-task check')
  if (cfg.stopCondition?.trim()) {
    parts.push(zh ? '含自定义终止条件' : 'Custom stop rule')
  }
  return parts.join(' · ')
}

function ReworkLimitsEditor({
  value,
  onChange,
  zh,
}: {
  value: ReworkLimitsValue
  onChange: (next: ReworkLimitsValue) => void
  zh: boolean
}) {
  const patch = (p: Partial<ReworkLimitsValue>) => onChange({ ...value, ...p })
  return (
    <div className="rf-limits-box">
      <div className="rf-row">
        <strong>{zh ? '返工预算与熔断限制' : 'Rework budget & stop limits'}</strong>
        <Switch
          label={zh ? '不限返工次数' : 'Unlimited count'}
          checked={value.unlimitedReworks}
          onChange={unlimitedReworks => patch({ unlimitedReworks })}
        />
      </div>
      <div className="rf-limits-grid">
        <label>
          <span>{zh ? '最多返工次数' : 'Max rework rounds'}</span>
          <input
            type="number"
            aria-label="max-reworks"
            min={0}
            max={999}
            disabled={value.unlimitedReworks}
            value={value.unlimitedReworks ? '' : value.maxReworks}
            placeholder={value.unlimitedReworks ? (zh ? '不限次数' : 'Unlimited') : '2'}
            onChange={e => patch({ maxReworks: Math.max(0, Math.min(999, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="rf-preset-row">
            {[0, 2, 5, 10, 20].map(n => (
              <button
                key={n}
                type="button"
                className="rf-preset-btn"
                data-active={!value.unlimitedReworks && value.maxReworks === n}
                onClick={() => patch({ unlimitedReworks: false, maxReworks: n })}
              >
                {n === 0 ? (zh ? '0次' : '0') : `${n}${zh ? '次' : 'x'}`}
              </button>
            ))}
            <button
              type="button"
              className="rf-preset-btn"
              data-active={value.unlimitedReworks}
              onClick={() => patch({ unlimitedReworks: true })}
            >
              ∞ {zh ? '不限' : 'Inf'}
            </button>
          </div>
        </label>

        <label>
          <span>{zh ? '最长耗时（分钟，0=不限）' : 'Time limit (min, 0=none)'}</span>
          <input
            type="number"
            aria-label="max-duration-minutes"
            min={0}
            max={1440}
            value={value.maxDurationMinutes}
            onChange={e => patch({ maxDurationMinutes: Math.max(0, Math.min(1440, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="rf-preset-row">
            {[0, 15, 30, 60, 120].map(m => (
              <button
                key={m}
                type="button"
                className="rf-preset-btn"
                data-active={value.maxDurationMinutes === m}
                onClick={() => patch({ maxDurationMinutes: m })}
              >
                {m === 0 ? (zh ? '不限' : 'None') : `${m}m`}
              </button>
            ))}
          </div>
        </label>

        <label>
          <span>{zh ? '连续同错熔断（轮，0=关）' : 'No-progress fuse (0=off)'}</span>
          <input
            type="number"
            aria-label="max-no-progress-rounds"
            min={0}
            max={20}
            value={value.maxNoProgressRounds}
            onChange={e => patch({ maxNoProgressRounds: Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="rf-preset-row">
            {[0, 2, 3].map(r => (
              <button
                key={r}
                type="button"
                className="rf-preset-btn"
                data-active={value.maxNoProgressRounds === r}
                onClick={() => patch({ maxNoProgressRounds: r })}
              >
                {r === 0 ? (zh ? '关闭' : 'Off') : (zh ? `${r}轮` : `${r}x`)}
              </button>
            ))}
          </div>
        </label>
      </div>
      <div className="rf-limits-grid">
        <label>
          <span>{zh ? '每完成几项工作巡检' : 'Work units per review'}</span>
          <Input
            type="number"
            min={0}
            max={100}
            aria-label={zh ? '巡检工作量' : 'Work units per review'}
            value={value.checkpointEveryRounds}
            onChange={e => patch({ checkpointEveryRounds: Math.max(0, Math.min(100, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="rf-preset-row">
            {[0, 10, 5, 3].map(r => (
              <button
                key={r}
                type="button"
                className="rf-preset-btn"
                data-active={value.checkpointEveryRounds === r}
                onClick={() => patch({ checkpointEveryRounds: r })}
              >
                {r === 0 ? (zh ? '关闭' : 'Off') : (zh ? (r === 3 ? '严格' : r === 5 ? '均衡' : '宽松') : (r === 3 ? 'Strict' : r === 5 ? 'Balanced' : 'Relaxed')) + ' ' + r}
              </button>
            ))}
          </div>
        </label>
        <label>
          <span>{zh ? '耗时检查（分钟）' : 'Slow-task check (minutes)'}</span>
          <Input
            type="number"
            min={0}
            max={240}
            aria-label={zh ? '耗时检查分钟数' : 'Slow-task check in minutes'}
            value={value.checkpointEveryMinutes}
            onChange={e => patch({ checkpointEveryMinutes: Math.max(0, Math.min(240, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="rf-preset-row">
            {[0, 10, 15, 30].map(m => (
              <button
                key={m}
                type="button"
                className="rf-preset-btn"
                data-active={value.checkpointEveryMinutes === m}
                onClick={() => patch({ checkpointEveryMinutes: m })}
              >
                {m === 0 ? (value.checkpointEveryRounds ? (zh ? '默认 30' : 'Auto 30') : (zh ? '关闭' : 'Off')) : (zh ? m + ' 分' : m + 'm')}
              </button>
            ))}
          </div>
        </label>
      </div>
      <small>{zh
        ? '按原生轮次或工作量巡检。普通建议只记入审计记录。同一项验证多次未能实测时，审计员可向运行中的执行者提建议。执行者可带证据申请复议，每条意见最多两轮，不占返工次数。严重风险立即送审，正常等待不打扰。两项均为 0 时仅保留事件、里程碑与最终会审。'
        : 'Count native rounds or work units. Routine advice stays in review history. Reviewers may suggest a next step when the same verification repeatedly stalls. Executors may appeal with evidence twice per opinion without spending rework attempts. Urgent risks trigger review immediately. Normal waits stay quiet. Set both to 0 for events, milestones and final review only.'}</small>
      <label>
        <span>{zh ? '自定义终止 / 人工升级条件（可选）' : 'Custom stop / escalation rule (optional)'}</span>
        <input
          type="text"
          aria-label="stop-condition"
          value={value.stopCondition}
          placeholder={zh ? '例如：若需修改数据库结构、删除数据或单次改动超过 10 个文件，立即停止并询问我' : 'e.g. Stop and ask me if destructive changes or schema edits are required'}
          onChange={e => patch({ stopCondition: e.target.value })}
        />
      </label>
    </div>
  )
}

const phases = {
  waiting: ['待验收', 'Waiting', 'neutral'],
  reviewing: ['审计中', 'Reviewing', 'info'],
  reworking: ['返工中', 'Reworking', 'info'],
  asked: ['待你决策', 'Decision needed', 'warning'],
  approved: ['已通过', 'Approved', 'success'],
  paused: ['已暂停', 'Paused', 'neutral'],
  error: ['审计异常', 'Review failed', 'danger'],
} as const

const FED_NAV_STORAGE_KEY = 'rharness:federation:nav-v2'
const FED_NAV_LEGACY_KEY = 'rharness:federation:nav-v1'
interface PersistedFederationNav {
  section?: Section
  id?: string
  spaceId?: string
  pane?: Pane
  query?: string
  searchScope?: 'metadata' | 'project' | 'content'
  deviceFilter?: string
  runtimeFilter?: string
  auditOpen?: boolean
  spaceSidebarOpen?: boolean
  sessionsOpen?: boolean
}
function readPersistedNav(): PersistedFederationNav {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(FED_NAV_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedFederationNav
      return parsed && typeof parsed === 'object' ? parsed : {}
    }
    const legacyRaw = window.localStorage.getItem(FED_NAV_LEGACY_KEY)
    if (!legacyRaw) return {}
    const legacy = JSON.parse(legacyRaw) as PersistedFederationNav
    if (!legacy || typeof legacy !== 'object') return {}
    return {
      section: legacy.section,
      id: legacy.id,
      spaceId: legacy.spaceId,
      pane: legacy.pane,
      deviceFilter: legacy.deviceFilter,
      runtimeFilter: legacy.runtimeFilter,
    }
  } catch {
    return {}
  }
}
function writePersistedNav(nav: PersistedFederationNav): void {
  if (typeof window === 'undefined') return
  try { window.localStorage.setItem(FED_NAV_STORAGE_KEY, JSON.stringify(nav)) } catch {}
}

// Keep one set of actions when the chat pane narrows or the audit panel opens.
function SessionActions({ zh, children }: { zh: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => { setOpen(false); trigger.current?.focus() }
  useBackAction(open, 120, close)
  useEffect(() => {
    if (!open) return
    const dismiss = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open])
  return <div ref={wrap} className="rf-session-actions" onKeyDown={e => {
    if (open && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
  }}>
    <button ref={trigger} type="button" className="rf-more" aria-label={zh ? '更多对话操作' : 'More chat actions'}
      aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
    <div className="rf-session-options" data-open={open} onClick={() => { if (open) setOpen(false) }}>{children}</div>
  </div>
}

type ActionMenuItem = {
  label: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
  sep?: boolean
}

function ActionMenu({ label, items }: { label: string; items: ActionMenuItem[] }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className="rf-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className="dt-btn dt-btn-ghost dt-btn-sm rf-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        onClick={() => setOpen(v => !v)}
      >
        ⋯
      </button>
      {open && (
        <div className="rf-menu-popover" role="menu" aria-label={label}>
          {items.map((item, idx) => (
            <div key={`${item.label}-${idx}`}>
              {item.sep && <div className="rf-menu-sep" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className="rf-menu-item"
                data-danger={item.danger ? 'true' : undefined}
                disabled={item.disabled}
                onClick={() => { setOpen(false); item.onClick() }}
              >
                {item.label}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const MAX_ATTACHED_REFS = 5

function matchMentionQuery(text: string, caret: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, caret)
  const m = /(?:^|\s)(@([^\s@]*))$/.exec(before)
  if (!m) return null
  const token = m[1]!
  return { start: caret - token.length, end: caret, query: m[2] ?? '' }
}

function SessionGoalEditor({ goal, native, zh, disabled, busy, failure, apply, compose }: {
  goal?: NativeGoalInfo
  native: boolean
  zh: boolean
  disabled: boolean
  busy: boolean
  failure: string
  apply: (edit: import('../app/federation-types.ts').GoalEdit) => Promise<boolean>
  compose: (text: string) => void
}) {
  const [edit, setEdit] = useState<{text: string; original?: NativeGoalInfo; native: boolean} | null>(null)
  const [failed, setFailed] = useState(false)
  const existing = goal && goal.autonomous !== false ? goal : undefined
  const title = existing ? (zh ? '修改目标' : 'Edit goal') : (zh ? '设置目标' : 'Set goal')
  const save = async () => {
    if (!edit || disabled || busy || !edit.text.trim()) return
    const objective = edit.text.trim()
    if (!edit.native) {
      compose((zh ? '请将本会话的任务目标调整为以下内容。' : 'Please update the session goal as follows.') + '\n' + objective)
    } else {
      const g = edit.original
      const expected = g && {id: g.id, revision: g.revision, updatedAt: g.updatedAt, objective: g.objective}
      if (!await apply({objective, expected})) { setFailed(true); return }
    }
    setEdit(null)
  }
  return <>
    <button type="button" className="rf-goal-edit" title={title} aria-label={title} disabled={disabled || busy} onClick={() => {
      setFailed(false)
      setEdit({text: goal?.objective ?? '', original: existing, native})
    }}><Icon name={existing ? 'edit' : 'target'} size={16} /><span>{title}</span></button>
    {edit && <Modal open title={title} closeLabel={zh ? '关闭' : 'Close'} className="rf-dialog" onClose={() => { if (!busy) setEdit(null) }}>
      <form className="rf-form" onSubmit={event => { event.preventDefault(); event.stopPropagation(); void save() }}>
        <label className="rf-field"><span>{zh ? '任务目标' : 'Task goal'}</span>
          <textarea autoFocus rows={6} maxLength={8000} disabled={busy} value={edit.text}
            onChange={e => setEdit({...edit, text: e.target.value})} />
        </label>
        <small>{edit.native ? (edit.original ? (zh ? '直接更新原生目标，保留当前状态。' : 'Update the native goal and keep its status.')
          : (zh ? '在原生会话中创建目标。平台可能开始自动执行。' : 'Create a native goal. The agent may start working automatically.'))
          : (zh ? '此连接未提供目标编辑接口。将指令追加到草稿，等你确认发送。' : 'No goal API available. Add the request to your draft for review.')}</small>
        {failed && failure && <div role="alert">{failure}</div>}
        <div className="rf-row"><Button type="submit" disabled={disabled || busy || !edit.text.trim() || edit.text.trim() === edit.original?.objective}>
          {edit.native ? (zh ? '保存目标' : 'Save goal') : (zh ? '加入草稿' : 'Add to draft')}
        </Button></div>
      </form>
    </Modal>}
  </>
}

function SessionActivity({ text, zh, live = false }: {text?: string; zh: boolean; live?: boolean}) {
  if (!text) return null
  return <details className="rf-progress" open={live || undefined}>
    <summary>{text === '…' ? (zh ? '思考中…' : 'Thinking…') : (zh ? '思考摘要与工具进度' : 'Thinking summary and tools')}</summary>
    {text !== '…' && <div><Markdown text={text} idPrefix="progress" /></div>}
  </details>
}

const GOAL_PHASE_LABELS: Record<NativeGoalInfo['phase'], [string, string, 'info' | 'success' | 'warning' | 'neutral' | 'danger']> = {
  active: ['进行中', 'Active', 'info'],
  blocked: ['受阻', 'Blocked', 'warning'],
  usageLimited: ['额度受限', 'Usage limited', 'warning'],
  budgetLimited: ['预算受限', 'Budget limited', 'warning'],
  completed: ['已完成', 'Completed', 'success'],
  paused: ['已暂停', 'Paused', 'warning'],
  cancelled: ['已取消', 'Cancelled', 'neutral'],
  failed: ['失败', 'Failed', 'danger'],
}

function NativeGoalBanner({
  goal,
  editor,
  zh,
  basePath,
  canControl = false,
  busy = false,
  onGoalAction,
}: {
  goal: NativeGoalInfo
  editor?: React.ReactNode
  zh: boolean
  basePath?: string
  canControl?: boolean
  busy?: boolean
  onGoalAction?: (action: 'pause' | 'resume' | 'complete' | 'clear') => void
}) {
  const [expanded, setExpanded] = useState(false)
  const meta = GOAL_PHASE_LABELS[goal.phase] ?? GOAL_PHASE_LABELS.active
  const roundLabel = goal.round
    ? (goal.maxRounds ? (zh ? `第 ${goal.round} / ${goal.maxRounds} 轮` : `Round ${goal.round}/${goal.maxRounds}`) : (zh ? `第 ${goal.round} 轮` : `Round ${goal.round}`))
    : ''
  const doneSteps = goal.steps?.filter(s => s.status === 'done' || s.status === 'skipped').length ?? 0
  const totalSteps = goal.steps?.length ?? 0
  return (
    <div className="rf-goal-banner" data-phase={goal.phase} role="region" aria-label={zh ? '原生任务目标' : 'Native task goal'}>
      <div className="rf-goal-banner-bar">
        <button type="button" className="rf-goal-banner-head" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          <span className="rf-goal-banner-title">
            <Icon name="target" size={16} /><strong>{goal.source ? `${goal.source} ` : ''}{goal.autonomous === false ? (zh ? '任务计划' : 'Plan') : (zh ? '任务目标' : 'Goal')}</strong>
            <Tag tone={meta[2]}>{meta[zh ? 0 : 1]}</Tag>
            {roundLabel && <span className="rf-badge">{roundLabel}</span>}
            {totalSteps > 0 && <span className="rf-badge">{doneSteps}/{totalSteps}</span>}
          </span>
          <span className="rf-goal-banner-summary">{goal.objective}</span>
          <span className="rf-goal-banner-toggle" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
        </button>
        {editor}
        {canControl && onGoalAction && !['completed', 'cancelled'].includes(goal.phase) && (
          <div className="rf-goal-banner-actions">
            {goal.phase === 'active' ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onGoalAction('pause')}>
                {zh ? '⏸ 暂停目标' : '⏸ Pause goal'}
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onGoalAction('resume')}>
                {zh ? '▶ 恢复目标' : '▶ Resume goal'}
              </Button>
            )}
          </div>
        )}
      </div>
      {expanded && (
        <div className="rf-goal-banner-body">
          {(roundLabel || totalSteps > 0) && <small className="rf-goal-details">
            {[roundLabel, totalSteps ? `${doneSteps}/${totalSteps}` : ''].filter(Boolean).join(' · ')}
          </small>}
          <div className="rf-goal-md">
            <Markdown text={goal.objective} idPrefix="native-goal" basePath={basePath} />
          </div>
          {goal.tokensUsed != null && <small>{goal.tokensUsed.toLocaleString()}{goal.tokenBudget != null ? ' / ' + goal.tokenBudget.toLocaleString() : ''} tokens{goal.timeUsedSeconds != null && ' · ' + goal.timeUsedSeconds + ' s'}</small>}
          {totalSteps > 0 && (
            <ul className="rf-goal-steps">
              {goal.steps!.map((st, idx) => (
                <li key={idx} className="rf-goal-step" data-status={st.status}>
                  <span>{st.status === 'done' ? '✓' : st.status === 'in_progress' ? '●' : st.status === 'failed' ? '✗' : st.status === 'skipped' ? '⊘' : '○'}</span>
                  <span>{st.label}</span>
                </li>
              ))}
            </ul>
          )}
          {canControl && onGoalAction && (
            <div className="rf-row">
              <div className="rf-chips">
                {goal.phase !== 'completed' && <Button size="sm" variant="outline" disabled={busy} onClick={() => onGoalAction('complete')}>
                  {zh ? '✓ 标记完成' : '✓ Mark complete'}
                </Button>}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => onGoalAction('clear')}>
                  {zh ? '✕ 清除目标' : '✕ Clear goal'}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ReferenceChips({
  refs,
  sessions,
  onRemove,
  onInsertPath,
  zh,
}: {
  refs: string[]
  onInsertPath: (session: NativeSession) => void
  sessions: NativeSession[]
  onRemove: (ref: string) => void
  zh: boolean
}) {
  if (!refs.length) return null
  const byId = new Map<string, NativeSession>()
  for (const s of sessions) byId.set(s.id, s)
  return (
    <div className="rf-ref-chips" aria-label={zh ? '已引用的对话' : 'Referenced conversations'}>
      {refs.map(ref => {
        const s = byId.get(ref)
        const rt = s?.runtime ?? 'dsh'
        const label = s ? nameOf(s) : ref
        return (
          <span key={ref} className="rf-ref-chip" title={ref}>
            <span>@</span>
            <span className="rf-badge" data-rt={rt}>{RUNTIME_LABELS[rt]}</span>
            <span>{s?.deviceName ? `${s.deviceName} · ` : ''}{label}</span>
            {s?.cwd?.trim() && <SessionPathButton session={s} zh={zh} convert onInsert={onInsertPath} />}
            <button
              type="button"
              aria-label={zh ? `移除引用 ${label}` : `Remove reference ${label}`}
              onClick={() => onRemove(ref)}
            >
              ×
            </button>
          </span>
        )
      })}
    </div>
  )
}

function MentionPopover({
  sessions,
  attachedRefs,
  query,
  showSearch,
  onQueryChange,
  activeIdx,
  setActiveIdx,
  onPick,
  onInsertPath,
  onOpenPicker,
  onOpenResourcePicker,
  lang,
  zh,
}: {
  sessions: NativeSession[]
  attachedRefs: string[]
  query: string
  showSearch: boolean
  onQueryChange: (q: string) => void
  activeIdx: number
  setActiveIdx: (i: number) => void
  onPick: (session: NativeSession) => void
  onInsertPath: (session: NativeSession) => void
  onOpenPicker?: () => void
  onOpenResourcePicker?: () => void
  lang: Lang
  zh: boolean
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    listRef.current?.children[activeIdx]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIdx])
  useEffect(() => {
    if (showSearch) inputRef.current?.focus()
  }, [showSearch])
  const attachedSet = new Set(attachedRefs)
  return (
    <div className="rf-mention-popover" role="listbox" aria-label={zh ? '引用其他对话' : 'Reference conversation'}>
      {showSearch && (
        <input
          ref={inputRef}
          type="search"
          className="rf-mention-search"
          placeholder={zh ? '搜索标题、设备或目录…' : 'Search title, device or folder…'}
          value={query}
          onChange={e => { onQueryChange(e.target.value); setActiveIdx(0) }}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' && sessions.length) {
              e.preventDefault(); setActiveIdx((activeIdx + 1) % sessions.length)
            } else if (e.key === 'ArrowUp' && sessions.length) {
              e.preventDefault(); setActiveIdx((activeIdx - 1 + sessions.length) % sessions.length)
            } else if (e.key === 'Enter' && sessions[activeIdx]) {
              e.preventDefault(); onPick(sessions[activeIdx]!)
            }
          }}
        />
      )}
      <div className="rf-mention-list" ref={listRef}>
        {!sessions.length ? (
          <div className="rf-mention-empty">{zh ? '没有匹配的对话' : 'No matching conversations'}</div>
        ) : sessions.map((s, idx) => {
          const rt = s.runtime ?? 'dsh'
          const already = attachedSet.has(s.id)
          const when = s.updatedAt ?? s.createdAt
          return <div className="rf-path-row" key={s.id}>
            <button
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              data-active={idx === activeIdx ? 'true' : undefined}
              className="rf-mention-item"
              disabled={already || (!already && attachedRefs.length >= MAX_ATTACHED_REFS)}
              onMouseEnter={() => setActiveIdx(idx)}
              onMouseDown={e => e.preventDefault()}
              onClick={() => onPick(s)}
            >
              <span className="rf-badge" data-rt={rt}>{RUNTIME_LABELS[rt]}</span>
              <span>{nameOf(s)}{already ? (zh ? '（已引用）' : ' (added)') : ''}</span>
              <small>{[s.deviceName, s.cwd, when ? timestamp(when, lang) : ''].filter(Boolean).join(' · ')}</small>
            </button>
            <SessionPathButton session={s} zh={zh} onInsert={onInsertPath} />
          </div>
        })}
      </div>
      {(onOpenPicker || onOpenResourcePicker) && (
        <div className="rf-mention-foot">
          <small>{zh ? `共 ${sessions.length} 条` : `${sessions.length} chats`}</small>
          <div className="rf-actions">
            {onOpenResourcePicker && (
              <button type="button" onMouseDown={e => e.preventDefault()} onClick={onOpenResourcePicker}>
                {zh ? '🖼 文件 / 图片 / 视频…' : '🖼 Files / Media…'}
              </button>
            )}
            {onOpenPicker && (
              <button type="button" onMouseDown={e => e.preventDefault()} onClick={onOpenPicker}>
                {zh ? '🔍 筛选对话…' : '🔍 Browse chats…'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function useMentionComposer({
  sessions,
  excludeId,
  text,
  setText,
  attachedRefs,
  setAttachedRefs,
}: {
  sessions: NativeSession[]
  excludeId?: string
  text: string
  setText: (next: string) => void
  attachedRefs: string[]
  setAttachedRefs: (next: string[]) => void
}) {
  const wrapRef = useRef<HTMLFormElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [buttonOpen, setButtonOpen] = useState(false)
  const [buttonQuery, setButtonQuery] = useState('')
  const [inlineMatch, setInlineMatch] = useState<{ start: number; end: number; query: string } | null>(null)
  const [dismissedStart, setDismissedStart] = useState<number | null>(null)
  const [activeIdx, setActiveIdx] = useState(0)

  const open = buttonOpen || inlineMatch !== null
  const query = buttonOpen ? buttonQuery : (inlineMatch?.query ?? '')
  const candidates = (() => {
    const q = query.trim().toLowerCase()
    return sessions.filter(s => {
      if (excludeId && s.id === excludeId) return false
      if (!q) return true
      return [s.title, s.deviceName, s.cwd, s.runtime, s.id].join(' ').toLowerCase().includes(q)
    })
  })()

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setButtonOpen(false)
        setInlineMatch(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (inlineMatch) setDismissedStart(inlineMatch.start)
        setButtonOpen(false)
        setInlineMatch(null)
      }
    }
    document.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, inlineMatch])

  const syncInline = (nextText: string, caret: number | null) => {
    if (caret === null) { setInlineMatch(null); return }
    const hit = matchMentionQuery(nextText, caret)
    if (!hit) {
      setInlineMatch(null)
      setDismissedStart(null)
      return
    }
    if (dismissedStart === hit.start) {
      setInlineMatch(null)
      return
    }
    setInlineMatch(hit)
    setActiveIdx(0)
  }

  const pick = (session: NativeSession) => {
    if (!attachedRefs.includes(session.id) && attachedRefs.length < MAX_ATTACHED_REFS) {
      setAttachedRefs([...attachedRefs, session.id])
    }
    if (inlineMatch) {
      const next = (text.slice(0, inlineMatch.start) + text.slice(inlineMatch.end)).replace(/[ \t]{2,}/g, ' ')
      setText(next)
      const nextCaret = inlineMatch.start
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
        try { textareaRef.current?.setSelectionRange(nextCaret, nextCaret) } catch {}
      })
    } else {
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
    setButtonOpen(false)
    setButtonQuery('')
    setInlineMatch(null)
    setDismissedStart(null)
  }

  // A path is ordinary draft text. Never request transcript or attachment data for it.
  const insertPath = (session: NativeSession) => {
    const path = session.cwd
    const input = textareaRef.current
    if (!path?.trim() || !input || input.readOnly || input.disabled) return
    const start = input.selectionStart
    const end = input.selectionEnd
    // The expanded picker closes inline suggestions but leaves the @query in the draft.
    const token = start === end ? matchMentionQuery(text, start) : null
    const from = token?.start ?? start
    const caret = from + path.length
    setText(text.slice(0, from) + path + text.slice(end))
    const remaining = attachedRefs.filter(ref => ref !== session.id && !session.aliases?.includes(ref))
    if (remaining.length !== attachedRefs.length) setAttachedRefs(remaining)
    closeAll()
    setDismissedStart(null)
    requestAnimationFrame(() => {
      if (textareaRef.current !== input) return
      input.focus()
      input.setSelectionRange(caret, caret)
    })
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false
    if (e.key === 'ArrowDown' && candidates.length) {
      e.preventDefault(); setActiveIdx(i => (i + 1) % candidates.length); return true
    }
    if (e.key === 'ArrowUp' && candidates.length) {
      e.preventDefault(); setActiveIdx(i => (i - 1 + candidates.length) % candidates.length); return true
    }
    if (e.key === 'Enter' && e.altKey) {
      e.preventDefault()
      const session = candidates[activeIdx]
      if (session) insertPath(session)
      return true
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && candidates[activeIdx]) {
      e.preventDefault(); pick(candidates[activeIdx]!); return true
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      if (inlineMatch) setDismissedStart(inlineMatch.start)
      setButtonOpen(false)
      setInlineMatch(null)
      return true
    }
    return false
  }

  const toggleButton = () => {
    if (open) {
      setButtonOpen(false)
      setInlineMatch(null)
      setButtonQuery('')
    } else {
      setButtonOpen(true)
      setButtonQuery('')
      setActiveIdx(0)
    }
  }

  const closeAll = () => {
    setButtonOpen(false)
    setInlineMatch(null)
    setButtonQuery('')
  }

  return {
    wrapRef,
    textareaRef,
    open,
    buttonOpen,
    query,
    setButtonQuery,
    candidates,
    activeIdx,
    setActiveIdx,
    syncInline,
    insertPath,
    pick,
    handleKeyDown,
    toggleButton,
    closeAll,
  }
}

// Keep the last snapshot on screen. An Android WebView may freeze a stream indefinitely
// while backgrounded, without an EOF, error or an online event. Reconnect only readers.
function useForegroundReader(subscribe: (returning: boolean) => void | (() => void), deps: readonly unknown[]) {
  useEffect(() => {
    let stop: void | (() => void)
    let timer: ReturnType<typeof setTimeout>
    const suspend = () => { clearTimeout(timer); stop?.(); stop = undefined }
    const resume = () => {
      suspend()
      if (!document.hidden) timer = setTimeout(() => {
        if (!document.hidden) stop = subscribe(true)
      }, 120)
    }
    const show = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    if (!document.hidden) stop = subscribe(false)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('cordis-resume', resume)
    window.addEventListener('online', resume)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', show)
    return () => {
      suspend()
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('cordis-resume', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('pagehide', suspend)
      window.removeEventListener('pageshow', show)
    }
  }, deps)
}

// Each endpoint returns a complete snapshot. Never append a partial reply or let a slow
// response replace another session. Always fetches the initial snapshot immediately over standard
// HTTP (never blocked by SSE buffering or connection pool limits), and attaches a single
// authenticated SSE stream for live session view updates when supported.
function useSnapshot<T extends NativeIndex | NativeView | Models>(path: string, refresh = 0, paused = false) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string; epoch?: number }>({ path })
  // Reopening a recent chat paints the last known page while a fresh request is in flight.
  const recent = useRef(new Map<string,T>())
  useEffect(() => {
    if (!result.data || !('history' in result.data) || !result.data.history) return
    const pages = recent.current
    pages.delete(result.path)
    pages.set(result.path, result.data)
    if (pages.size > 4) pages.delete(pages.keys().next().value!)
  }, [result])
  useForegroundReader(returning => {
    if (!path || paused) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let consecutiveErrors = 0
    let receivedFull = false
    const isView = path.startsWith('view?id=')
    const canStreamView = isView && typeof EventSource !== 'undefined' && typeof ReadableStream !== 'undefined'

    async function load(scheduleNext = true) {
      let delay = path === 'index' ? 6000 : 2000
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25000)])
        const preview = canStreamView && !scheduleNext && !recent.current.has(path)
        const data = await standaloneFetch<T>(api + path + (preview ? '&preview=1' : ''), 'GET', undefined, signal)
        if (controller.signal.aborted || (preview && receivedFull)) return
        if (path === 'index' && 'indexPending' in data && data.indexPending) delay = 1200
        if ('running' in data) {
          const matchesId = path === `view?id=${encodeURIComponent(data.id)}`
          const matchesAlias = Boolean(data.aliases?.some(a => path === `view?id=${encodeURIComponent(a)}`))
          if (!matchesId && !matchesAlias) throw new Error('Session ID mismatch')
          if (data.running) delay = 850
        }
        consecutiveErrors = 0
        if (!preview) receivedFull = true
        setResult({ path, data, epoch: preview ? undefined : refresh })
      } catch (error) {
        if (!controller.signal.aborted && !(canStreamView && !scheduleNext && receivedFull)) {
          consecutiveErrors++
          const msg = errorText(error)
          setResult(old => {
            const hasWarm = old.path === path && old.data !== undefined
            if (hasWarm && consecutiveErrors < 2 && (returning || /timeout|aborted/i.test(msg))) {
              return old
            }
            return { path, error: msg, data: hasWarm ? old.data : undefined }
          })
        }
      }
      if (returning && consecutiveErrors === 1) delay = 750
      if (scheduleNext && !controller.signal.aborted && !path.startsWith('models')) {
        timer = setTimeout(() => { void load(true) }, delay)
      }
    }

    async function streamViewLoop() {
      const streamUrl = `/orchestrator/standalone/${api}stream?${path.slice('view?'.length)}`
      try {
        const res = await fetch(streamUrl, {
          cache: 'no-store',
          headers: { 'x-orchestrator-request': '1', accept: 'text/event-stream' },
          signal: controller.signal,
        })
        trace.record('stream', { action: 'open', status: res.status })
        if (!res.ok || !res.body) {
          if (!controller.signal.aborted) timer = setTimeout(() => {
            if (res.status === 404 || res.status === 405) void load(true)
            else void reconnect()
          }, 1500)
          return
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          if (controller.signal.aborted) return
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let sep: number
          while ((sep = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, sep)
            buffer = buffer.slice(sep + 2)
            if (!block.trim() || block.startsWith(':')) continue
            let evName = 'message'
            const dataLines: string[] = []
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('event:')) evName = line.slice(6).trim()
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
            }
            if (!dataLines.length) continue
            const rawData = dataLines.join('\n')
            if (evName === 'view') {
              try {
                const data = JSON.parse(rawData) as T
                if ('running' in data && path !== `view?id=${encodeURIComponent(data.id)}` &&
                  !data.aliases?.some(a => path === `view?id=${encodeURIComponent(a)}`)) continue
                consecutiveErrors = 0
                receivedFull = true
                setResult({ path, data, epoch: refresh })
              } catch {}
            } else if (evName === 'err') {
              try {
                const payload = JSON.parse(rawData) as { error?: string }
                const msg = payload.error || 'Stream error'
                consecutiveErrors++
                setResult(old => {
                  const hasWarm = old.path === path && old.data !== undefined
                  if (hasWarm && consecutiveErrors < 2 && (returning || /timeout|aborted/i.test(msg))) return old
                  return { path, error: msg, data: hasWarm ? old.data : undefined }
                })
              } catch {}
            }
          }
        }
        if (!controller.signal.aborted) {
          trace.record('stream', { action: 'closed' })
          timer = setTimeout(() => { void streamViewLoop() }, 1500)
        }
      } catch {
        if (!controller.signal.aborted) {
          trace.record('stream', { action: 'fallback' })
          timer = setTimeout(() => { void reconnect() }, 850)
        }
      }
    }

    async function reconnect() {
      // A transient network failure should not downgrade the session to polling forever.
      void load(false)
      if (!controller.signal.aborted) void streamViewLoop()
    }

    if (canStreamView) {
      // A refresh must never replace live controls with the abbreviated first paint.
      if (!returning && recent.current.has(path)) void streamViewLoop()
      else void reconnect()
    } else {
      void load(true)
    }

    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, refresh, paused])
  return result.path === path ? { ...result, stale: paused || result.epoch !== refresh } : { path, data: recent.current.get(path), stale: true }
}

function CreateSession({
  index,
  zh,
  close,
  created,
  initialCwd,
  initialTitle,
  initialDeviceId,
  initialRole,
  onOpenAgents,
}: {
  index?: NativeIndex
  zh: boolean
  close: () => void
  created: (id: string, meta?: { title: string; runtime: RuntimeId; deviceId?: string; deviceName?: string; cwd?: string; model?: string }) => void
  initialCwd?: string
  initialTitle?: string
  initialDeviceId?: string
  initialRole?: AgentRole
  onOpenAgents?: () => void
}) {
  const standalone = !initialTitle && !initialRole
  const savedDraft = useRef(standalone ? readPersistedState<{
    deviceId?: string
    runtime?: RuntimeId
    title?: string
    cwd?: string
    choice?: string
    effort?: string
    systemPrompt?: string
  }>('fed:create-session-draft') : undefined).current
  const devices = index?.devices?.filter(d => d.online) ?? []
  const [deviceId, setDeviceId] = useState(initialDeviceId || savedDraft?.deviceId || index?.localDeviceId || '')
  const [runtime, setRuntime] = useState<RuntimeId>(savedDraft?.runtime ?? 'dsh')
  const modelQuery = deviceId || runtime !== 'dsh'
    ? `models?${new URLSearchParams({ ...(deviceId ? { deviceId } : {}), runtime }).toString()}`
    : 'models'
  const [modelRetry, setModelRetry] = useState(0)
  const { data, error: modelError, stale: modelsStale } = useSnapshot<Models>(modelQuery, modelRetry)
  const [title, setTitle] = useState(initialTitle ?? savedDraft?.title ?? '')
  const [cwd, setCwd] = useState(initialCwd ?? savedDraft?.cwd ?? '')
  const [choice, setChoice] = useState(savedDraft?.choice ?? ''), [effort, setEffort] = useState(savedDraft?.effort ?? '')
  // Permission grants belong to one session, never to the next saved creation draft.
  const [chosenPermissions, setPermissions] = useState<CreationPermissions>()
  const permissions: CreationPermissions = chosenPermissions ?? (initialRole !== 'auditor' ? {} :
    runtime === 'codex' ? {sandbox:'read-only'} :
    runtime === 'dsh' && data?.permissionPresets?.some(p => p.value === 'read-only') ? {dshPreset:'read-only'} :
    runtime === 'cursor' ? {cursorMode:'ask'} : {})
  const [systemPrompt, setSystemPrompt] = useState(savedDraft?.systemPrompt ?? '')
  useEffect(() => {
    if (!standalone) return
    writePersistedState('fed:create-session-draft', {
      deviceId, runtime, title, cwd, choice, effort, systemPrompt,
    })
  }, [standalone, deviceId, runtime, title, cwd, choice, effort, systemPrompt])
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const selected = choice ? data?.models[Number(choice)] : undefined
  const defaults = zh ? '跟随默认设置' : 'Use runtime defaults'
  const spec = RUNTIME_CREATION_SPECS[runtime]
  const currentDevice = devices.find(d => d.deviceId === deviceId) ?? devices.find(d => d.local)
  const runtimeStatus = index?.runtimes?.find(r => r.runtime === runtime && (!deviceId || r.deviceId === deviceId))

  async function create() {
    if (busy || !spec.canCreate) return
    setBusy(true); setError('')
    try {
      const payload: NativeCreation = {
        title: title.trim() || undefined,
        cwd: cwd.trim() || undefined,
        provider: selected?.provider,
        model: selected?.id,
        effort: effort || undefined,
        ...(deviceId ? { deviceId } : {}),
        ...(runtime !== 'dsh' || index?.runtimes?.length ? { runtime } : {}),
        ...permissions,
        ...(runtime !== 'dsh' && systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
      }
      const { id } = await standaloneFetch<{ id: string }>(api + 'create', 'POST', payload, AbortSignal.timeout(30000))
      if (standalone) {
        writePersistedState('fed:create-session-draft', {
          deviceId, runtime, title: '', cwd, choice, effort, systemPrompt: '',
        })
      }
      created(id, {
        title: title.trim() || `${RUNTIME_LABELS[runtime]} · ${id.slice(-8)}`,
        runtime,
        deviceId: currentDevice?.deviceId || deviceId || undefined,
        deviceName: currentDevice?.deviceName,
        cwd: cwd.trim() || undefined,
        model: selected?.id,
      })
    } catch (e) { setError(errorText(e)); setBusy(false) }
  }

  return <Modal open title={zh ? `新建原生会话${initialRole ? `（${ROLE_LABELS[initialRole][0]}）` : ''}` : `New native session${initialRole ? ` (${ROLE_LABELS[initialRole][1]})` : ''}`} closeLabel={zh ? '关闭' : 'Close'}
    onClose={() => { if (!busy) close() }} className="rf-dialog">
    <form className="rf-form" onSubmit={e => { e.preventDefault(); void create() }}>
      {devices.length > 1 && <div className="rf-field"><span>{zh ? '目标设备' : 'Device'}</span>
        <SelectMenu
          ariaLabel={zh ? '目标设备' : 'Device'}
          value={deviceId}
          options={devices.map(d => ({
            value: d.deviceId,
            label: `${d.deviceName}${d.local ? (zh ? '（本机）' : ' (Local)') : ''}`,
          }))}
          onChange={v => { setDeviceId(v); setPermissions(undefined); setChoice(''); setEffort('') }}
        />
      </div>}
      {!!index?.runtimes?.length && <div className="rf-field"><span>{zh ? '智能体平台 (Harness)' : 'Runtime'}</span>
        <SelectMenu
          ariaLabel={zh ? '智能体平台 (Harness)' : 'Runtime'}
          value={runtime}
          options={(['dsh', 'codex', 'antigravity', 'cursor', 'claude', 'chatgpt'] as RuntimeId[]).map(rt => {
            const st = index.runtimes?.find(r => r.runtime === rt && (!deviceId || r.deviceId === deviceId))
            return { value: rt, label: `${RUNTIME_LABELS[rt]}${st ? (st.available ? '' : (zh ? '（未连接）' : ' (offline)')) : ''}` }
          })}
          onChange={v => { setRuntime(v as RuntimeId); setPermissions(undefined); setChoice(''); setEffort('') }}
        />
      </div>}
      <details className="rf-role-hint" open={!spec.canCreate || (runtimeStatus && !runtimeStatus.available)}>
        <summary>{zh ? '连接方式与默认设置' : 'Connection and defaults'}</summary>
        <strong>{spec.protocol}</strong>
        <div>{zh ? spec.zhSummary : spec.enSummary}</div>
        <div>{zh ? spec.zhDefaults : spec.enDefaults}</div>
        {runtimeStatus && !runtimeStatus.available && <div style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{zh ? `当前状态：未连接（${runtimeStatus.detail ?? '不可用'}）` : `Offline: ${runtimeStatus.detail ?? 'unavailable'}`}</div>}
      </details>
      {!spec.canCreate ? (
        <div className="rf-row">
          {onOpenAgents && <Button variant="primary" onClick={() => { close(); onOpenAgents() }}>{zh ? '前往「智能体与连接」登记 ChatGPT 代理' : 'Go to Agents & Runtimes'}</Button>}
          <Button onClick={close}>{zh ? '关闭' : 'Close'}</Button>
        </div>
      ) : <>
        <label>{zh ? '标题（可选）' : 'Title (optional)'}<Input value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label>{zh ? '工作目录（可选）' : 'Working directory (optional)'}
          <DirectoryInput
            value={cwd}
            onChange={setCwd}
            placeholder={defaults}
            zh={zh}
            deviceId={deviceId || index?.localDeviceId}
            devices={index?.devices}
            onDeviceChange={nextDev => { setDeviceId(nextDev); setPermissions(undefined); setChoice(''); setEffort('') }}
          />
        </label>
        <div className="rf-field"><span>{zh ? '模型' : 'Model'}</span>
          <SelectMenu
            ariaLabel={zh ? '模型' : 'Model'}
            value={choice}
            options={[
              { value: '', label: runtime === 'cursor' && modelsStale && !modelError ? (zh ? '读取模型中…' : 'Loading models…') : defaults },
              ...(data?.models ?? []).map((model, i) => ({ value: String(i), label: `${model.name || model.id} · ${model.provider}` })),
            ]}
            onChange={v => { setChoice(v); setEffort('') }}
          />
        </div>
        {runtime === 'cursor' && (modelError || (!modelsStale && !data?.models.length)) &&
          <Button size="sm" onClick={() => setModelRetry(i => i + 1)}>{zh ? '重新读取 Grok Build 模型' : 'Retry Grok Build models'}</Button>}
        {!!selected?.efforts.length && <div className="rf-field"><span>{zh ? '推理强度' : 'Reasoning effort'}</span>
          <SelectMenu
            ariaLabel={zh ? '推理强度' : 'Reasoning effort'}
            value={effort}
            options={[
              { value: '', label: defaults },
              ...selected.efforts.map(value => ({ value, label: value })),
            ]}
            onChange={setEffort}
          />
        </div>}

        <PermissionFields supportsCursorSandbox={runtimeStatus?.capabilities?.supportsCursorSandbox} runtime={runtime} zh={zh} presets={data?.permissionPresets} value={permissions} onChange={setPermissions} />

        {(runtime === 'codex' || runtime === 'claude' || runtime === 'antigravity' || runtime === 'cursor') && (
          <label>{zh ? '附加角色 / 系统指令（可选，直传底层 Harness）' : 'Additional role / system instructions (optional)'}
            <textarea
              rows={2}
              aria-label="session-system-prompt"
              value={systemPrompt}
              placeholder={runtime === 'codex'
                ? (zh ? '作为 developerInstructions 写入 thread/start…' : 'Passed as developerInstructions to thread/start…')
                : runtime === 'claude'
                  ? (zh ? '作为 --append-system-prompt 传入 Claude Code…' : 'Passed as --append-system-prompt…')
                  : (zh ? '首轮发送消息时自动前置注入角色要求…' : 'Prepended on first turn…')}
              onChange={e => setSystemPrompt(e.target.value)}
            />
          </label>
        )}

        <details className="rf-create-spec">
          <summary>{zh ? '创建参数透明确认' : 'Exact creation parameters'}</summary>
          <dl className="rf-create-spec-grid">
            <dt>{zh ? '目标节点 / 平台' : 'Target'}</dt>
            <dd>{`${currentDevice?.deviceName || (zh ? '本机' : 'Local')} · ${RUNTIME_LABELS[runtime]} (${spec.protocol})`}</dd>
            <dt>{zh ? '工作目录' : 'CWD'}</dt>
            <dd>{cwd.trim() || (zh ? '跟随该平台默认目录' : 'Runtime default')}</dd>
            <dt>{zh ? '模型 / 强度' : 'Model'}</dt>
            <dd>{selected ? `${selected.provider}/${selected.id}${effort ? ` · effort=${effort}` : ''}` : (zh ? '跟随该平台默认模型' : 'Runtime default')}</dd>
            {runtime !== 'chatgpt' && <>
              <dt>{zh ? '会话权限' : 'Permissions'}</dt>
              <dd>{permissionLabel(runtime, permissions, zh, data?.permissionPresets)}</dd>
            </>}
            {runtime !== 'dsh' && systemPrompt.trim() && <>
              <dt>{zh ? '附加指令' : 'Instructions'}</dt>
              <dd>{systemPrompt.trim().slice(0, 120)}{systemPrompt.trim().length > 120 ? '…' : ''}</dd>
            </>}
          </dl>
        </details>

        {modelError && <p role="alert">{zh ? '模型列表不可用，可使用默认设置。' : 'Model list unavailable. Defaults are still available.'} {modelError}</p>}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy}>{busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建会话' : 'Create session')}</Button>
      </>}
    </form>
  </Modal>
}

type IterationDraft = Partial<Omit<SpaceIterationConfig, 'completedIterations'>>

function TrackBootstrap({value, change, zh}: {
  value: IterationDraft; change: (value: IterationDraft) => void; zh: boolean
}) {
  const update = (patch: IterationDraft) => change({...value, ...patch})
  return <div className="rf-form">
    <div className="rf-row">
      <strong>{zh ? '本任务线启用自举' : 'Self-bootstrap this track'}</strong>
      <Switch label="bs-enabled" checked={!!value.enabled} onChange={enabled => update({enabled})} />
    </div>
    {value.enabled && <>
      <small>{zh ? '仅此任务线使用隔离 Git Worktree，不影响空间里的其他对话。' : 'Only this track requires an isolated Git worktree.'}</small>
      <div className="rf-row"><span>{zh ? '验收通过后自动派发下一待办' : 'Auto-dispatch after approval'}</span>
        <Switch label="bs-auto-next" checked={!!value.autoDispatchNext} onChange={autoDispatchNext => update({autoDispatchNext})} /></div>
      <div className="rf-row"><span>{zh ? '交付前要求视觉回归' : 'Require visual QA'}</span>
        <Switch label="bs-visual" checked={value.requireVisualQa ?? true} onChange={requireVisualQa => update({requireVisualQa})} /></div>
      <div className="rf-limits-grid">
        <label>{zh ? '隔离预览端口' : 'Preview port'}
          <input type="number" min={1024} max={65535} value={value.previewPort ?? 4319}
            onChange={e => update({previewPort: Number(e.target.value)})} /></label>
        <label>{zh ? '自动迭代上限（0 不限）' : 'Iteration limit (0 unlimited)'}
          <input type="number" min={0} max={100} value={value.maxIterations ?? 5}
            onChange={e => update({maxIterations: Number(e.target.value)})} /></label>
      </div>
      <label>{zh ? '自举安全约束' : 'Safety instructions'}
        <Input value={value.protectedNote ?? ''} onChange={e => update({protectedNote:e.target.value})} /></label>
    </>}
  </div>
}

interface TrackDraft {
  iterationConfig?: IterationDraft
  name: string
  goal: string
  cwd: string
  executor: string
  auditors: Array<{ sessionRef: string; focus: string }>
  criteriaText: string
}

function emptyTrackDraft(index = 1): TrackDraft {
  return { name: `任务线 ${index}`, goal: '', cwd: '', executor: '', auditors: [{ sessionRef: '', focus: '' }], criteriaText: '' }
}

function TrackEditorModal({
  index,
  space,
  track,
  zh,
  close,
  saved,
  reload,
  onOpenAgents,
  post,
}: {
  index: NativeIndex
  space: CollaborationSpace
  track?: SpaceTrack
  zh: boolean
  close: () => void
  saved: () => void
  reload: () => void
  onOpenAgents?: () => void
  post: Post
}) {
  const draftKey = !track ? `fed:new-track:${space.id}` : undefined
  const savedTrack = useRef(draftKey ? readPersistedState<{
    name?: string
    goal?: string
    cwd?: string
    executor?: string
    auditors?: Array<{ sessionRef: string; focus: string }>
    criteriaText?: string
    autoReview?: boolean
    limits?: ReworkLimitsValue
    iterationConfig?: IterationDraft
    injectProtocol?: boolean
  }>(draftKey) : undefined).current
  const [name, setName] = useState(track?.name ?? savedTrack?.name ?? `${zh ? '任务线' : 'Track'} ${(space.tracks?.length ?? 0) + 1}`)
  const [goal, setGoal] = useState(track?.goal && track.goal !== space.goal ? track.goal : (savedTrack?.goal ?? ''))
  const [cwd, setCwd] = useState(track?.cwd ?? savedTrack?.cwd ?? space.cwd ?? '')
  const [executor, setExecutor] = useState(track?.executor.sessionRef ?? savedTrack?.executor ?? '')
  const [auditors, setAuditors] = useState<Array<{ sessionRef: string; focus: string }>>(
    track?.auditors.length
      ? track.auditors.map(a => ({ sessionRef: a.sessionRef, focus: a.focus ?? '' }))
      : (savedTrack?.auditors?.length ? savedTrack.auditors : [{ sessionRef: '', focus: '' }]),
  )
  const [criteriaText, setCriteriaText] = useState(savedTrack?.criteriaText ?? '')
  const [autoReview, setAutoReview] = useState(track?.rules.autoReview ?? savedTrack?.autoReview ?? space.rules.autoReview)
  const [limits, setLimits] = useState<ReworkLimitsValue>(savedTrack?.limits ?? {
    ...reviewSettings(track?.rules ?? space.rules),
    maxReworks: track?.rules.maxReworks ?? space.rules.maxReworks,
    unlimitedReworks: Boolean(track?.rules.unlimitedReworks ?? space.rules.unlimitedReworks),
    maxDurationMinutes: track?.rules.maxDurationMinutes ?? space.rules.maxDurationMinutes ?? 0,
    maxNoProgressRounds: track?.rules.maxNoProgressRounds ?? space.rules.maxNoProgressRounds ?? 0,
    checkpointEveryRounds: track?.rules.checkpointEveryRounds ?? space.rules.checkpointEveryRounds ?? 5,
    checkpointEveryMinutes: track?.rules.checkpointEveryMinutes ?? space.rules.checkpointEveryMinutes ?? 0,
    stopCondition: track?.rules.stopCondition ?? space.rules.stopCondition ?? '',
  })
  const [createdLocally, setCreatedLocally] = useState<NativeSession[]>([])
  const [creatingFor, setCreatingFor] = useState<{ kind: 'executor' | 'auditor'; index?: number } | null>(null)
  const [iterationConfig, setIterationConfig] = useState<IterationDraft>(() => {
    const {completedIterations: _count, ...initial} = track?.iterationConfig ?? {}
    return track ? initial : savedTrack?.iterationConfig ?? {}
  })
  const [injectProtocol, setInjectProtocol] = useState(savedTrack?.injectProtocol ?? false)
  useEffect(() => {
    if (!draftKey) return
    writePersistedState(draftKey, { name, goal, cwd, executor, auditors, criteriaText, autoReview, limits, injectProtocol, iterationConfig })
  }, [draftKey, name, goal, cwd, executor, auditors, criteriaText, autoReview, limits, injectProtocol, iterationConfig])
  const [worktreeBranch, setWorktreeBranch] = useState('')
  const [busyWorktree, setBusyWorktree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const findSessionByRef = (list: NativeSession[], ref: string) =>
    list.find(s => s.id === ref || s.aliases?.includes(ref))
  const isTruncatedPlaceholder = (n?: string) => !n || /^(?:DSH|CODEX|ANTIGRAVITY|CURSOR|CLAUDE|CHATGPT)\s*·\s*(?:session-|agy-)?$/i.test(n.trim())
  const allSessions = (() => {
    const map = new Map<string, NativeSession>()
    for (const s of [...createdLocally, ...index.sessions]) if (!map.has(s.id)) map.set(s.id, s)
    const list = [...map.values()]
    if (track) {
      const members = [
        { sessionRef: track.executor.sessionRef, nativeSessionId: track.executor.nativeSessionId, runtime: track.executor.runtime, deviceId: track.executor.deviceId, deviceName: track.executor.deviceName, name: track.executor.name, model: track.executor.model },
        ...track.auditors.map(a => ({ sessionRef: a.sessionRef, nativeSessionId: a.nativeSessionId, runtime: a.runtime, deviceId: a.deviceId, deviceName: a.deviceName, name: a.name, model: a.model })),
      ]
      for (const m of members) {
        if (!findSessionByRef(list, m.sessionRef)) {
          const synthetic: NativeSession = {
            id: m.sessionRef,
            nativeSessionId: m.nativeSessionId,
            runtime: m.runtime,
            deviceId: m.deviceId,
            deviceName: m.deviceName,
            title: m.name,
            model: m.model,
            running: false,
          }
          map.set(synthetic.id, synthetic)
          list.push(synthetic)
        }
      }
    }
    return list
  })()
  const existingExecutors = new Set(index.bindings.map(b => b.executor))
  const execDeviceId = allSessions.find(s => s.id === executor)?.deviceId ?? index.localDeviceId
  const [worktreeDeviceId, setWorktreeDeviceId] = useState(execDeviceId || index.localDeviceId || '')
  const [worktreeError, setWorktreeError] = useState('')
  const isBootstrap = Boolean(iterationConfig.enabled)
  const hasIsolatedWorktree = Boolean(
    worktreeBranch ||
    /[\\/]\.rharness-worktrees(?:[\\/]|$)/i.test(cwd.trim()),
  )
  useEffect(() => {
    if (!hasIsolatedWorktree) {
      const nextExecDev = allSessions.find(s => s.id === executor)?.deviceId
      if (nextExecDev && nextExecDev !== worktreeDeviceId) {
        setWorktreeDeviceId(nextExecDev)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [executor])
  const onlineDevices = (index.devices ?? []).filter(d => d.online)
  const createWorktreeNow = async () => {
    setBusyWorktree(true); setWorktreeError(''); setError('')
    try {
      const res = await standaloneFetch<{ ok: boolean; worktreePath: string; branch: string; deviceId?: string }>(api + 'space-action', 'POST', {
        spaceId: space.id,
        action: 'create_worktree',
        ...(worktreeDeviceId ? { deviceId: worktreeDeviceId } : {}),
        cwd: (cwd.trim() || space.cwd?.trim()),
        name: name.trim() || 'track',
      }, AbortSignal.timeout(20000))
      setCwd(res.worktreePath)
      setWorktreeBranch(res.branch)
      if (res.deviceId) setWorktreeDeviceId(res.deviceId)
    } catch (e) { setWorktreeError(errorText(e)) }
    finally { setBusyWorktree(false) }
  }

  const handleCreatedInline = (newId: string, meta?: { title: string; runtime: RuntimeId; deviceId?: string; deviceName?: string; cwd?: string; model?: string }) => {
    const synthetic: NativeSession = {
      id: newId, title: meta?.title || newId, runtime: meta?.runtime ?? 'dsh',
      deviceId: meta?.deviceId, deviceName: meta?.deviceName, cwd: meta?.cwd, model: meta?.model, running: false,
    }
    setCreatedLocally(prev => [synthetic, ...prev.filter(x => x.id !== newId)])
    if (creatingFor?.kind === 'executor') setExecutor(newId)
    else if (creatingFor?.kind === 'auditor' && creatingFor.index !== undefined) {
      const idx = creatingFor.index
      setAuditors(list => list.map((a, i) => i === idx ? { ...a, sessionRef: newId } : a))
    }
    setCreatingFor(null)
    reload()
  }

  async function submit() {
    if (busy || !name.trim() || !executor) return
    setBusy(true); setError('')
    try {
      const resolveRefPayload = (ref: string, fallbackName?: string) => {
        const hit = findSessionByRef(allSessions, ref)
        const canonicalId = hit?.id ?? ref
        const title = hit?.title?.trim()
        const resolvedName = title && !isTruncatedPlaceholder(title)
          ? title
          : (fallbackName && !isTruncatedPlaceholder(fallbackName) ? fallbackName : undefined)
        return { sessionRef: canonicalId, ...(resolvedName ? { name: resolvedName } : {}) }
      }
      const cleanAuditors = auditors
        .filter(a => a.sessionRef && a.sessionRef !== executor)
        .map(a => {
          const prevAud = track?.auditors.find(x => x.sessionRef === a.sessionRef)
          const base = resolveRefPayload(a.sessionRef, prevAud?.name)
          return { ...base, ...(a.focus.trim() ? { focus: a.focus.trim() } : {}) }
        })
        .filter((a, i, arr) => arr.findIndex(x => x.sessionRef === a.sessionRef) === i)
      const rules = {
        autoReview: cleanAuditors.length > 0 && autoReview,
        ...reviewSettings(limits),
        maxReworks: limits.maxReworks,
        unlimitedReworks: limits.unlimitedReworks,
        maxDurationMinutes: limits.maxDurationMinutes,
        maxNoProgressRounds: limits.maxNoProgressRounds,
        checkpointEveryRounds: limits.checkpointEveryRounds,
        checkpointEveryMinutes: limits.checkpointEveryMinutes,
        stopCondition: limits.stopCondition.trim(),
      }
      const execPayload = resolveRefPayload(executor, track?.executor.sessionRef === executor ? track.executor.name : undefined)
      const ok = await post('space-action', track ? {
        spaceId: space.id,
        action: 'update_track',
        trackId: track.id,
        ...(worktreeDeviceId ? { deviceId: worktreeDeviceId } : {}),
        name: name.trim(),
        goal: goal.trim() || space.goal,
        cwd: cwd.trim(),
        executor: execPayload,
        auditors: cleanAuditors,
        iterationConfig,
        rules,
      } : {
        spaceId: space.id,
        action: 'add_track',
        ...(worktreeDeviceId ? { deviceId: worktreeDeviceId } : {}),
        name: name.trim(),
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        executor: execPayload,
        auditors: cleanAuditors,
        criteria: criteriaText.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        rules,
        ...(isBootstrap ? {iterationConfig} : {}),
        injectProtocol,
      })
      if (ok) {
        if (draftKey) writePersistedState(draftKey, undefined)
        saved()
      }
      else setBusy(false)
    } catch (e) { setError(errorText(e)); setBusy(false) }
  }

  return <>
    <Modal open title={track ? (zh ? `编辑任务线：${track.name}` : `Edit track: ${track.name}`) : (zh ? '新增并行任务线' : 'Add parallel task track')}
      closeLabel={zh ? '关闭' : 'Close'} onClose={() => { if (!busy) close() }} className="rf-dialog">
      <form className="rf-form" onSubmit={e => { e.preventDefault(); void submit() }}>
        <label>{zh ? '任务线名称' : 'Track name'}<Input required placeholder={zh ? '例如：ECS 核心 / 渲染管线 / 编辑器 UI' : 'e.g. ECS Core'} value={name} onChange={e => setName(e.target.value)} /></label>
        <div className="rf-field">
          <span>{zh ? '子目标（可选，支持引用对话、图片、视频与文件，留空继承空间总目标）' : 'Sub-goal (optional, rich Markdown)'}</span>
          <RichGoalEditor
            ariaLabel={zh ? '子目标' : 'Sub-goal'}
            value={goal}
            onChange={setGoal}
            rows={3}
            placeholder={space.goal}
            zh={zh}
            lang={zh ? 'zh' : 'en'}
            sessions={allSessions}
            devices={index.devices}
            defaultDeviceId={worktreeDeviceId || execDeviceId}
            defaultCwd={cwd || space.cwd}
          />
        </div>
        <TrackBootstrap value={iterationConfig} change={setIterationConfig} zh={zh} />
        {isBootstrap ? (
          <div className="rf-bootstrap-guard">
            <div className="rf-row" style={{ flexWrap: 'wrap' }}>
              <strong>🔒 {zh ? '隔离 Git Worktree（自举模式强制）' : 'Isolated Git Worktree (Mandatory)'}</strong>
              <Tag tone={hasIsolatedWorktree ? 'success' : 'warning'}>
                {hasIsolatedWorktree
                  ? (zh ? '已绑定隔离 Worktree' : 'Isolated')
                  : (zh ? '保存时将自动创建' : 'Auto-create on save')}
              </Tag>
            </div>
            {!hasIsolatedWorktree ? (
              <>
                <small>
                  {zh
                    ? '自举模式禁止任务线直接修改主目录（保护线上 4318 进程）。建议先选好目标设备与主仓库目录并点下方按钮创建隔离 Worktree；若直接保存，系统也会强制自动创建。'
                    : 'Self-bootstrap forbids editing the main repo directly (protects live 4318). Pick the target device and repo directory to create an isolated worktree, or save to auto-create one.'}
                </small>
                {onlineDevices.length > 1 && (
                  <div className="rf-field">
                    <span>{zh ? '目标设备（创建 Worktree 所在机器）' : 'Target device (where repo lives)'}</span>
                    <SelectMenu
                      ariaLabel={zh ? 'Worktree 目标设备' : 'Worktree target device'}
                      value={worktreeDeviceId}
                      options={onlineDevices.map(d => ({
                        value: d.deviceId,
                        label: `🖥 ${d.deviceName}${d.local ? (zh ? '（本机）' : ' (Local)') : ''}`,
                      }))}
                      onChange={nextDev => { setWorktreeDeviceId(nextDev); setWorktreeError('') }}
                    />
                  </div>
                )}
                <DirectoryInput
                  value={cwd}
                  onChange={next => { setCwd(next); setWorktreeError('') }}
                  placeholder={space.cwd || 'D:\\git\\...'}
                  zh={zh}
                  deviceId={worktreeDeviceId || execDeviceId}
                  devices={index.devices}
                  onDeviceChange={nextDev => { setWorktreeDeviceId(nextDev); setWorktreeError('') }}
                />
                <div className="rf-row" style={{ flexWrap: 'wrap' }}>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={busyWorktree || busy || !(cwd.trim() || space.cwd?.trim())}
                    onClick={() => void createWorktreeNow()}
                  >
                    {busyWorktree ? (zh ? '创建 Worktree 中…' : 'Creating worktree…') : (zh ? '🌿 立即创建隔离 Worktree' : '🌿 Create isolated worktree now')}
                  </Button>
                </div>
                {worktreeError && (
                  <div className="rf-banner" role="alert">
                    <span>{worktreeError}</span>
                    <Button type="button" size="sm" onClick={() => setWorktreeError('')}>{zh ? '关闭' : 'Dismiss'}</Button>
                  </div>
                )}
              </>
            ) : (
              <>
                <small><strong>{zh ? '✅ 已绑定隔离 Worktree：' : '✅ Bound worktree: '}</strong><code>{cwd}</code></small>
                <div className="rf-row" style={{ flexWrap: 'wrap' }}>
                  {worktreeBranch && <span className="rf-badge">branch: {worktreeBranch}</span>}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyWorktree || busy || !(space.cwd?.trim() || cwd.trim())}
                    onClick={() => void createWorktreeNow()}
                  >
                    {busyWorktree ? (zh ? '创建 Worktree 中…' : 'Creating worktree…') : (zh ? '🌿 另建新 Worktree' : '🌿 Create another worktree')}
                  </Button>
                </div>
                {worktreeError && (
                  <div className="rf-banner" role="alert">
                    <span>{worktreeError}</span>
                    <Button type="button" size="sm" onClick={() => setWorktreeError('')}>{zh ? '关闭' : 'Dismiss'}</Button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <label>{zh ? '工作目录（可选，默认继承空间目录；并行改代码建议建独立 Worktree）' : 'Working directory (optional)'}
            <DirectoryInput value={cwd} onChange={next => { setCwd(next); setWorktreeError('') }} placeholder={space.cwd || 'D:\\git\\...'} zh={zh} deviceId={worktreeDeviceId || execDeviceId} devices={index.devices} onDeviceChange={nextDev => { setWorktreeDeviceId(nextDev); setWorktreeError('') }} />
            <div className="rf-row" style={{ marginTop: 4 }}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyWorktree || busy || !(cwd.trim() || space.cwd)}
                onClick={() => void createWorktreeNow()}
              >
                {busyWorktree ? (zh ? '创建 Worktree 中…' : 'Creating worktree…') : (zh ? '🌿 一键创建隔离 Git Worktree' : '🌿 Create isolated Git worktree')}
              </Button>
              {worktreeBranch && <span className="rf-badge">branch: {worktreeBranch}</span>}
            </div>
            {worktreeError && (
              <div className="rf-banner" role="alert">
                <span>{worktreeError}</span>
                <Button type="button" size="sm" onClick={() => setWorktreeError('')}>{zh ? '关闭' : 'Dismiss'}</Button>
              </div>
            )}
          </label>
        )}
        <label>{zh ? '执行者会话' : 'Executor session'}
          <div className="rf-select-with-new">
            <SessionPickerField
              ariaLabel="executor-session"
              sessions={allSessions}
              devices={index.devices}
              value={executor}
              onChange={setExecutor}
              placeholder={zh ? '选择执行者会话…' : 'Select executor…'}
              modalTitle={zh ? '选择执行者会话' : 'Choose executor session'}
              zh={zh}
              lang={zh ? 'zh' : 'en'}
              onCreateNew={() => setCreatingFor({ kind: 'executor' })}
            />
            <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'executor' })}>
              {zh ? '＋ 新建' : '+ New'}
            </Button>
          </div>
        </label>
        <div className="rf-form" style={{ gap: 6 }}>
          <div className="rf-row">
            <strong>{zh ? '独立审计员（支持 1 对 1 或 1 对 N，可复用公共审计员）' : 'Auditors (1:1 or 1:N)'}</strong>
            <Button type="button" size="sm" variant="outline" onClick={() => setAuditors(list => [...list, { sessionRef: '', focus: '' }])}>
              {zh ? '＋ 加审计员' : '+ Add auditor'}
            </Button>
          </div>
          {auditors.map((aud, idx) => <div key={idx} className="rf-track-draft">
            <div className="rf-select-with-new">
              <SessionPickerField
                ariaLabel={`auditor-session-${idx}`}
                sessions={allSessions.filter(s => s.id !== executor && (!existingExecutors.has(s.id) || s.id === aud.sessionRef))}
                devices={index.devices}
                value={aud.sessionRef}
                onChange={next => setAuditors(list => list.map((x, i) => i === idx ? { ...x, sessionRef: next } : x))}
                placeholder={zh ? '暂不绑定审计员（点击选择）' : 'None (click to pick)'}
                modalTitle={zh ? `选择审计员 ${idx + 1}` : `Choose auditor ${idx + 1}`}
                allowEmpty
                emptyLabel={zh ? '暂不绑定审计员' : 'None'}
                zh={zh}
                lang={zh ? 'zh' : 'en'}
                onCreateNew={() => setCreatingFor({ kind: 'auditor', index: idx })}
              />
              <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'auditor', index: idx })}>
                {zh ? '＋ 新建' : '+ New'}
              </Button>
              {auditors.length > 1 && <Button type="button" size="sm" onClick={() => setAuditors(list => list.filter((_, i) => i !== idx))}>×</Button>}
            </div>
            <Input
              placeholder={zh ? '审计侧重点（可选，如：功能正确性 / 性能与内存 / 安全合规）' : 'Focus area (optional)'}
              value={aud.focus}
              onChange={e => setAuditors(list => list.map((x, i) => i === idx ? { ...x, focus: e.target.value } : x))}
            />
          </div>)}
        </div>
        {!track && <label>{zh ? '本任务线专属验收标准（每行一条，自动继承空间全局约束）' : 'Track-specific criteria (one per line)'}
          <textarea rows={2} placeholder={zh ? '例如：单测全绿\n无新增编译警告' : 'All unit tests pass'} value={criteriaText} onChange={e => setCriteriaText(e.target.value)} />
        </label>}
        {!track && <div className="rf-row">
          <strong>{zh ? '加入后发送待命协议卡（仅告知角色与红线，待命不自动开工）' : 'Send stand-by protocol card (no auto-start)'}</strong>
          <Switch label="inject-protocol" checked={injectProtocol} onChange={setInjectProtocol} />
        </div>}
        {auditors.some(a => a.sessionRef && a.sessionRef !== executor) && <>
          <div className="rf-row"><strong>{zh ? '自动审计与返工控制' : 'Auto review & rework'}</strong><Switch label="track-auto" checked={autoReview} onChange={setAutoReview} /></div>
          <ReviewSettings value={limits} onChange={setLimits} index={index} zh={zh} excluded={[executor,...auditors.map(a => a.sessionRef)]} />
          {autoReview && <ReworkLimitsEditor value={limits} onChange={setLimits} zh={zh} />}
        </>}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !name.trim() || !executor}>
          {busy
            ? (zh ? '保存中…' : 'Saving…')
            : isBootstrap && !hasIsolatedWorktree
              ? (track
                  ? (zh ? '🌿 自动建 Worktree 并保存' : '🌿 Create worktree & save')
                  : (zh ? '🌿 自动建 Worktree 并加入任务线' : '🌿 Create worktree & add track'))
              : track
                ? (zh ? '保存任务线' : 'Save track')
                : (zh ? '加入任务线' : 'Add track')}
        </Button>
      </form>
    </Modal>
    {creatingFor && (
      <CreateSession
        index={index}
        zh={zh}
        initialCwd={cwd || space.cwd}
        initialDeviceId={worktreeDeviceId || execDeviceId}
        initialRole={creatingFor.kind === 'executor' ? 'executor' : 'auditor'}
        initialTitle={`${space.name} · ${name.trim()} · ${creatingFor.kind === 'executor' ? (zh ? '执行者' : 'Executor') : (zh ? '审计员' : 'Auditor')}`}
        close={() => setCreatingFor(null)}
        created={handleCreatedInline}
        onOpenAgents={onOpenAgents}
      />
    )}
  </>
}

function CreateSpaceModal({ index, zh, close, created, reload, onOpenAgents }: {
  index: NativeIndex
  zh: boolean
  close: () => void
  created: (spaceId: string) => void
  reload: () => void
  onOpenAgents?: () => void
}) {
  const savedSpace = useRef(readPersistedState<{
    name?: string
    goal?: string
    cwd?: string
    tracks?: TrackDraft[]
    extras?: Array<{ sessionRef: string; role: AgentRole }>
    criteriaText?: string
    autoReview?: boolean
    limits?: ReworkLimitsValue
  }>('fed:create-space-draft')).current
  const [name, setName] = useState(savedSpace?.name ?? '')
  const [goal, setGoal] = useState(savedSpace?.goal ?? '')
  const [cwd, setCwd] = useState(savedSpace?.cwd ?? '')
  const [tracks, setTracks] = useState<TrackDraft[]>(savedSpace?.tracks ?? [])
  const [extras, setExtras] = useState<Array<{ sessionRef: string; role: AgentRole }>>(savedSpace?.extras?.filter(p => p.role === 'coordinator').slice(0, 1) ?? [])
  const [createdLocally, setCreatedLocally] = useState<NativeSession[]>([])
  const [creatingFor, setCreatingFor] = useState<
    | { kind: 'track-exec'; trackIdx: number }
    | { kind: 'track-auditor'; trackIdx: number; audIdx: number }
    | { kind: 'extra'; index: number; role: AgentRole }
    | null
  >(null)
  const [criteriaText, setCriteriaText] = useState(savedSpace?.criteriaText ?? '')
  const [autoReview, setAutoReview] = useState(savedSpace?.autoReview ?? true)
  const [limits, setLimits] = useState<ReworkLimitsValue>(savedSpace?.limits ?? {
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    checkpointEveryRounds: 5,
    checkpointEveryMinutes: 0,
    stopCondition: '',
  })
  useEffect(() => {
    writePersistedState('fed:create-space-draft', {
      name, goal, cwd, tracks, extras, criteriaText, autoReview, limits,
    })
  }, [name, goal, cwd, tracks, extras, criteriaText, autoReview, limits])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const allSessions = (() => {
    const map = new Map<string, NativeSession>()
    for (const s of [...createdLocally, ...index.sessions]) if (!map.has(s.id)) map.set(s.id, s)
    return [...map.values()]
  })()
  const existingExecutors = new Set(index.bindings.map(b => b.executor))
  const primaryExecId = tracks.find(t => t.executor)?.executor
  const execDeviceId = allSessions.find(s => s.id === primaryExecId)?.deviceId ?? index.localDeviceId

  const handleCreatedInline = (newId: string, meta?: { title: string; runtime: RuntimeId; deviceId?: string; deviceName?: string; cwd?: string; model?: string }) => {
    const synthetic: NativeSession = {
      id: newId,
      title: meta?.title || newId,
      runtime: meta?.runtime ?? 'dsh',
      deviceId: meta?.deviceId,
      deviceName: meta?.deviceName,
      cwd: meta?.cwd,
      model: meta?.model,
      running: false,
    }
    setCreatedLocally(prev => [synthetic, ...prev.filter(x => x.id !== newId)])
    if (creatingFor?.kind === 'track-exec') {
      const ti = creatingFor.trackIdx
      setTracks(list => list.map((t, i) => i === ti ? { ...t, executor: newId } : t))
    } else if (creatingFor?.kind === 'track-auditor') {
      const { trackIdx, audIdx } = creatingFor
      setTracks(list => list.map((t, i) => i === trackIdx
        ? { ...t, auditors: t.auditors.map((a, j) => j === audIdx ? { ...a, sessionRef: newId } : a) }
        : t))
    } else if (creatingFor?.kind === 'extra') {
      const targetIdx = creatingFor.index
      setExtras(list => list.map((x, i) => i === targetIdx ? { ...x, sessionRef: newId } : x))
    }
    setCreatingFor(null)
    reload()
  }

  async function submit() {
    if (busy || !name.trim()) return
    setBusy(true); setError('')
    try {
      const validTracks = tracks
        .filter(t => t.executor)
        .map((t, idx) => ({
          name: t.name.trim() || `${zh ? '任务线' : 'Track'} ${idx + 1}`,
          ...(t.goal.trim() ? { goal: t.goal.trim() } : {}),
          ...(t.cwd.trim() ? { cwd: t.cwd.trim() } : {}),
          executor: { sessionRef: t.executor },
          ...(t.iterationConfig?.enabled ? { iterationConfig: t.iterationConfig } : {}),
          auditors: t.auditors
            .filter(a => a.sessionRef && a.sessionRef !== t.executor)
            .filter((a, i, arr) => arr.findIndex(x => x.sessionRef === a.sessionRef) === i)
            .map(a => ({ sessionRef: a.sessionRef, ...(a.focus.trim() ? { focus: a.focus.trim() } : {}) })),
          criteria: t.criteriaText.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        }))
      const participants = extras.filter(x => x.sessionRef)
      const criteria = criteriaText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      const res = await standaloneFetch<{ ok: boolean; space: CollaborationSpace }>(api + 'space-create', 'POST', {
        name: name.trim(),
        goal: goal.trim(),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        participants,
        tracks: validTracks,
        criteria,
        rules: {
          autoReview: validTracks.some(t => t.auditors.length) && autoReview,
          maxReworks: limits.maxReworks,
          ...(limits.unlimitedReworks ? { unlimitedReworks: true } : {}),
          ...(limits.maxDurationMinutes > 0 ? { maxDurationMinutes: limits.maxDurationMinutes } : {}),
          ...(limits.maxNoProgressRounds > 0 ? { maxNoProgressRounds: limits.maxNoProgressRounds } : {}),
          checkpointEveryRounds: limits.checkpointEveryRounds,
          ...(limits.checkpointEveryMinutes > 0 ? { checkpointEveryMinutes: limits.checkpointEveryMinutes } : {}),
          ...(limits.stopCondition.trim() ? { stopCondition: limits.stopCondition.trim() } : {}),
          syncRequirements: false,
          ...reviewSettings(limits),
          askOnConflict: limits.askOnConflict ?? true,
        },
      }, AbortSignal.timeout(30000))
      writePersistedState('fed:create-space-draft', undefined)
      created(res.space.id)
    } catch (e) { setError(errorText(e)); setBusy(false) }
  }

  return <>
    <Modal open title={zh ? '新建协作空间（项目 / 分组级）' : 'New collaboration space'} closeLabel={zh ? '关闭' : 'Close'}
      onClose={() => { if (!busy) close() }} className="rf-dialog">
      <form className="rf-form" onSubmit={e => { e.preventDefault(); void submit() }}>
        <label>{zh ? '空间名称（项目或自定义分组）' : 'Space name (project / group)'}<Input required placeholder={zh ? '例如：demoengine / 渲染管线重构' : 'Example: demoengine'} value={name} onChange={e => setName(e.target.value)} /></label>
        <div className="rf-field">
          <span>{zh ? '空间总目标（支持引用对话、图片、视频与文件）' : 'Overall goal (rich Markdown)'}</span>
          <RichGoalEditor
            ariaLabel={zh ? '空间总目标' : 'Overall goal'}
            value={goal}
            onChange={setGoal}
            rows={3}
            placeholder={zh ? '描述该项目或专题的整体目标，下属任务线自动继承' : 'Describe the shared project goal'}
            zh={zh}
            lang={zh ? 'zh' : 'en'}
            sessions={allSessions}
            devices={index.devices}
            defaultDeviceId={execDeviceId}
            defaultCwd={cwd}
          />
        </div>
        <label>{zh ? '默认工作目录（可选）' : 'Default working directory (optional)'}
          <DirectoryInput value={cwd} onChange={setCwd} placeholder="D:\git\..." zh={zh} deviceId={execDeviceId} devices={index.devices} />
        </label>

        <div className="rf-form" style={{ gap: 8 }}>
          <div className="rf-row">
            <strong>{zh ? '并行任务线（可选，创建后在空间内再添加即可）' : 'Parallel task tracks (optional)'}</strong>
            <Button type="button" size="sm" variant="outline" onClick={() => setTracks(list => [...list, emptyTrackDraft(list.length + 1)])}>
              {zh ? '＋ 预添加任务线' : '+ Add track'}
            </Button>
          </div>
          {!tracks.length && <small>{zh ? '默认不预填任务线，创建空间后随时按需添加 N 个 1 对 1 或 M 个 1 对 N 并行任务线。' : 'You can add 1:1 or 1:N tracks right after creating the space.'}</small>}
          {tracks.map((tr, ti) => <div key={ti} className="rf-track-draft">
            <div className="rf-row">
              <Input placeholder={zh ? `任务线 ${ti + 1} 名称（如：ECS 核心）` : `Track ${ti + 1} name`} value={tr.name}
                onChange={e => setTracks(list => list.map((x, i) => i === ti ? { ...x, name: e.target.value } : x))} />
              {tracks.length > 0 && <Button type="button" size="sm" onClick={() => setTracks(list => list.filter((_, i) => i !== ti))}>{zh ? '移除' : 'Remove'}</Button>}
            </div>
            <TrackBootstrap value={tr.iterationConfig ?? {}} zh={zh}
              change={iterationConfig => setTracks(list => list.map((x, i) => i === ti ? {...x, iterationConfig} : x))} />
            <Input placeholder={zh ? '子目标（可选，留空沿用空间总目标）' : 'Sub-goal (optional)'} value={tr.goal}
              onChange={e => setTracks(list => list.map((x, i) => i === ti ? { ...x, goal: e.target.value } : x))} />
            <div className="rf-select-with-new">
              <SessionPickerField
                ariaLabel={`new-space-track-exec-${ti}`}
                sessions={allSessions}
                devices={index.devices}
                value={tr.executor}
                onChange={next => setTracks(list => list.map((x, i) => i === ti ? { ...x, executor: next } : x))}
                placeholder={zh ? '选择执行者会话（留空则忽略本条草稿）' : 'Select executor session'}
                modalTitle={zh ? `选择任务线 ${ti + 1} 执行者` : `Choose Track ${ti + 1} executor`}
                allowEmpty
                zh={zh}
                lang={zh ? 'zh' : 'en'}
                onCreateNew={() => setCreatingFor({ kind: 'track-exec', trackIdx: ti })}
              />
              <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'track-exec', trackIdx: ti })}>
                {zh ? '＋ 新建' : '+ New'}
              </Button>
            </div>
            {tr.auditors.map((aud, ai) => <div key={ai} className="rf-form" style={{ gap: 4 }}>
              <div className="rf-select-with-new">
                <SessionPickerField
                  ariaLabel={`new-space-track-aud-${ti}-${ai}`}
                  sessions={allSessions.filter(s => s.id !== tr.executor && !existingExecutors.has(s.id))}
                  devices={index.devices}
                  value={aud.sessionRef}
                  onChange={next => setTracks(list => list.map((x, i) => i === ti
                    ? { ...x, auditors: x.auditors.map((a, j) => j === ai ? { ...a, sessionRef: next } : a) } : x))}
                  placeholder={zh ? `审计员 ${ai + 1}（可选，可跨线复用）` : `Auditor ${ai + 1} (optional)`}
                  modalTitle={zh ? `选择审计员 ${ai + 1}` : `Choose auditor ${ai + 1}`}
                  allowEmpty
                  zh={zh}
                  lang={zh ? 'zh' : 'en'}
                  onCreateNew={() => setCreatingFor({ kind: 'track-auditor', trackIdx: ti, audIdx: ai })}
                />
                <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'track-auditor', trackIdx: ti, audIdx: ai })}>
                  {zh ? '＋ 新建' : '+ New'}
                </Button>
                {tr.auditors.length > 1 && <Button type="button" size="sm" onClick={() => setTracks(list => list.map((x, i) => i === ti
                  ? { ...x, auditors: x.auditors.filter((_, j) => j !== ai) } : x))}>×</Button>}
              </div>
              {aud.sessionRef && <Input placeholder={zh ? '审计侧重点（可选，如：逻辑与单测 / 架构与性能）' : 'Focus (optional)'} value={aud.focus}
                onChange={e => setTracks(list => list.map((x, i) => i === ti
                  ? { ...x, auditors: x.auditors.map((a, j) => j === ai ? { ...a, focus: e.target.value } : a) } : x))} />}
            </div>)}
            <div className="rf-row">
              <Button type="button" size="sm" variant="ghost" onClick={() => setTracks(list => list.map((x, i) => i === ti
                ? { ...x, auditors: [...x.auditors, { sessionRef: '', focus: '' }] } : x))}>
                {zh ? '＋ 给此任务线再加 1 位审计员（1 对 N）' : '+ Add another auditor (1:N)'}
              </Button>
            </div>
          </div>)}
        </div>

        {extras.map((item, idx) => <div key={idx} className="rf-form" style={{ gap: 4 }}>
          <div className="rf-row">
            <span>{zh ? '总负责人' : 'Project lead'}</span>
            <SessionPickerField
              ariaLabel={`new-space-role-${idx}`}
              sessions={allSessions}
              devices={index.devices}
              value={item.sessionRef}
              onChange={next => setExtras(list => list.map((x, i) => i === idx ? { ...x, sessionRef: next } : x))}
              placeholder={zh ? '选择总负责人对话' : 'Choose project lead'}
              modalTitle={zh ? `选择 ${ROLE_LABELS[item.role][0]} 会话` : `Choose ${ROLE_LABELS[item.role][1]} session`}
              allowEmpty
              zh={zh}
              lang={zh ? 'zh' : 'en'}
              onCreateNew={() => setCreatingFor({ kind: 'extra', index: idx, role: item.role })}
            />
            <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'extra', index: idx, role: item.role })}>
              {zh ? '＋ 新建' : '+ New'}
            </Button>
            <Button type="button" size="sm" onClick={() => setExtras(list => list.filter((_, i) => i !== idx))}>{zh ? '移除' : 'Remove'}</Button>
          </div>
          <small>{ROLE_DESCRIPTIONS[item.role][zh ? 0 : 1]}</small>
        </div>)}
        {!extras.length && <Button type="button" size="sm" variant="outline" onClick={() => setExtras([{ sessionRef: '', role: 'coordinator' }])}>
          {zh ? '＋ 添加总负责人（可选）' : '+ Add project lead (optional)'}
        </Button>}
        <label>{zh ? '空间全局约束 / 共享验收标准（每行一条，所有任务线自动继承）' : 'Global space criteria (inherited by all tracks)'}
          <textarea rows={2} placeholder={zh ? '核对测试全部通过\n不破坏既有公开 ABI / 存档格式' : 'All tests pass\nPreserve existing APIs'} value={criteriaText} onChange={e => setCriteriaText(e.target.value)} />
        </label>
        {tracks.some(t => t.auditors.some(a => a.sessionRef && a.sessionRef !== t.executor)) && <>
          <div className="rf-row"><strong>{zh ? '默认自动审计与返工控制' : 'Default auto review & rework control'}</strong><Switch label="auto" checked={autoReview} onChange={setAutoReview} /></div>
          <ReviewSettings value={{...limits, askOnConflict: limits.askOnConflict ?? true}} onChange={setLimits} index={index} zh={zh} excluded={tracks.flatMap(t => [t.executor, ...t.auditors.map(a => a.sessionRef)])} />
          {autoReview && <ReworkLimitsEditor value={limits} onChange={setLimits} zh={zh} />}
        </>}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
          {busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建协作空间' : 'Create space')}
        </Button>
      </form>
    </Modal>
    {creatingFor && (
      <CreateSession
        index={index}
        zh={zh}
        initialCwd={cwd}
        initialDeviceId={execDeviceId}
        initialRole={creatingFor.kind === 'track-exec' ? 'executor' : creatingFor.kind === 'track-auditor' ? 'auditor' : creatingFor.role}
        initialTitle={name.trim()
          ? `${name.trim()} · ${creatingFor.kind === 'track-exec' ? (tracks[creatingFor.trackIdx]?.name || '执行者') : creatingFor.kind === 'track-auditor' ? `${tracks[creatingFor.trackIdx]?.name || ''} 审计员` : ROLE_LABELS[creatingFor.role][zh ? 0 : 1]}`
          : ''}
        close={() => setCreatingFor(null)}
        created={handleCreatedInline}
        onOpenAgents={onOpenAgents}
      />
    )}
  </>
}

function nativeSessionIdOf(s: { id: string; nativeSessionId?: string }): string {
  if (s.nativeSessionId) return s.nativeSessionId
  const first = s.id.indexOf(':')
  if (first > 0) {
    const second = s.id.indexOf(':', first + 1)
    if (second > first + 1) return s.id.slice(second + 1)
  }
  return s.id
}

function sessionCtxAttrs(
  s: { id: string; title?: string; nativeSessionId?: string; runtime?: RuntimeId; url?: string; cwd?: string; empty?: boolean },
  fallbackUrl?: string,
) {
  const nativeId = nativeSessionIdOf(s)
  const rt = s.runtime ?? 'dsh'
  const deepLink = s.url || (rt === 'codex' ? `codex://threads/${nativeId}` : rt === 'dsh' && fallbackUrl ? `${fallbackUrl}/#rh-session=${encodeURIComponent(nativeId)}` : '')
  const origin = typeof window !== 'undefined' ? window.location.origin + (window.location.pathname.startsWith('/rteam') ? '/rteam' : '') : ''
  const rharnessLink = origin ? `${origin}/#federation?session=${encodeURIComponent(s.id)}` : ''
  return {
    'data-ctx-session-ref': s.id,
    ...(s.title ? { 'data-ctx-session-title': s.title } : {}),
    'data-ctx-native-id': nativeId,
    'data-ctx-runtime': RUNTIME_LABELS[rt],
    ...(s.empty === true ? { 'data-ctx-empty': 'true' } : s.empty === false ? { 'data-ctx-empty': 'false' } : {}),
    ...(deepLink ? { 'data-ctx-deep-link': deepLink } : {}),
    ...(rharnessLink ? { 'data-ctx-rharness-link': rharnessLink } : {}),
    ...(s.cwd ? { 'data-ctx-cwd': s.cwd } : {}),
  }
}

function federationRoute(): PersistedFederationNav {
  const match = /^#(federation|spaces|agents)\/?(?:\?(.*))?$/i.exec(window.location.hash)
  if (!match) return {}
  const params = new URLSearchParams(match[2])
  switch (match[1]!.toLowerCase()) {
    case 'agents': return {section:'agents'}
    case 'spaces': return {section:'spaces', spaceId:params.get('space')?.trim()}
    default: {
      const id = params.get('session')?.trim() ?? ''
      return {section:'chats', id, pane:!id ? 'sessions' : params.get('pane') === 'audit' ? 'audit' : 'chat'}
    }
  }
}

const FED_SCROLL_STORAGE_KEY = 'rharness:federation:scroll-v1'
interface SavedHistoryScroll {
  follow: boolean
  seq?: number
  offset?: number
}
function readSavedScroll(sessionId: string): SavedHistoryScroll | undefined {
  if (typeof window === 'undefined' || !sessionId) return undefined
  try {
    const raw = window.sessionStorage.getItem(FED_SCROLL_STORAGE_KEY)
    if (!raw) return undefined
    const map = JSON.parse(raw) as Record<string, SavedHistoryScroll>
    return map && typeof map === 'object' ? map[sessionId] : undefined
  } catch {
    return undefined
  }
}
function writeSavedScroll(sessionId: string, entry: SavedHistoryScroll): void {
  if (typeof window === 'undefined' || !sessionId) return
  try {
    const raw = window.sessionStorage.getItem(FED_SCROLL_STORAGE_KEY)
    const map = raw ? (JSON.parse(raw) as Record<string, SavedHistoryScroll>) : {}
    const keys = Object.keys(map)
    if (keys.length > 80) {
      for (const k of keys.slice(0, keys.length - 60)) delete map[k]
    }
    map[sessionId] = entry
    window.sessionStorage.setItem(FED_SCROLL_STORAGE_KEY, JSON.stringify(map))
  } catch {}
}

function teleportScrollTop(el: HTMLElement, top: number): void {
  const clamped = Math.max(0, Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight)))
  if (typeof el.scrollTo === 'function') {
    try { el.scrollTo({ top: clamped, behavior: 'instant' as ScrollBehavior }); return } catch {}
  }
  el.scrollTop = clamped
}

function firstVisible(el: HTMLElement, y: number) {
  const rows = el.querySelectorAll<HTMLElement>('article[data-seq]')
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.getBoundingClientRect().bottom <= y) lo = mid + 1
    else hi = mid
  }
  return rows[lo]
}

function captureTopAnchor(el: HTMLElement): SavedHistoryScroll {
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 2
  if (atBottom) return { follow: true }
  const hostRect = el.getBoundingClientRect()
  const art = firstVisible(el, hostRect.top + 4)
  if (art) {
    const seq = Number(art.dataset.seq)
    if (Number.isFinite(seq)) return { follow: false, seq, offset: hostRect.top - art.getBoundingClientRect().top }
  }
  return { follow: false }
}

// Snapshot the reading position only on open. A historical page can end before the conversation does.
function readingSequence(feed: HTMLElement | null) {
  if (!feed || (!feed.hasAttribute('data-has-newer') && feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 2)) {
    return Infinity
  }
  const article = firstVisible(feed, feed.getBoundingClientRect().top + 4)
  if (article) return Number(article.dataset.seq)
  const rows = feed.querySelectorAll<HTMLElement>('article[data-seq]')
  return Number(rows[rows.length - 1]?.dataset.seq ?? Infinity)
}

// An assistant message (including a long answer) belongs to the preceding prompt.
function promptIndex(rows: HistoryPrompt[], seq: number) {
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.seq <= seq) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

function PromptList({ rows, partial, lang, readingSeq, onJump }: {
  rows: HistoryPrompt[]; partial: boolean; lang: Lang; readingSeq: number; onJump: (seq: number) => void
}) {
  const current = promptIndex(rows, readingSeq)
  const [offset, setOffset] = useState(() => Math.max(0, current))
  const list = useRef<HTMLDivElement>(null)
  const height = 40
  const large = rows.length > 200
  const start = large ? Math.min(Math.max(0, offset - 6), rows.length - 24) : 0
  const end = large ? Math.min(rows.length, start + 24) : rows.length
  const positioned = useRef<'recent' | 'full' | null>(null)
  const initialTop = useRef(0)
  const browsed = useRef<{ seq: number; inset: number } | null>(null)
  useLayoutEffect(() => {
    const el = list.current
    if (!el || !rows.length || positioned.current === 'full' || (partial && positioned.current === 'recent')) return
    // When earlier prompts arrive, prefer the reader's manual position over a second automatic jump.
    const anchor = browsed.current
    const manual = anchor ? promptIndex(rows, anchor.seq) : -1
    if (anchor && manual >= 0) el.scrollTop = manual * height + anchor.inset
    else if (readingSeq === Infinity) el.scrollTop = el.scrollHeight
    else if (current >= 0) el.scrollTop = Math.max(0, (current + 0.5) * height + 4 - el.clientHeight / 2)
    initialTop.current = el.scrollTop
    positioned.current = partial ? 'recent' : 'full'
    // Update the virtual window in the same frame, before the browser dispatches scroll.
    if (large) setOffset(el.clientHeight ? Math.floor(el.scrollTop / height) : Math.max(0, current))
  }, [partial, current, large, readingSeq, rows])

  // Preserve the native scroll range without mounting every button or formatting thousands of dates.
  return <div ref={list} className="rf-turn-list" onScroll={event => {
    const top = event.currentTarget.scrollTop
    const index = Math.max(0, Math.floor(top / height))
    if (large) setOffset(index)
    if (partial && rows[index] && top !== initialTop.current) {
      browsed.current = { seq: rows[index].seq, inset: top - index * height }
    }
  }}>
    {start > 0 && <div aria-hidden="true" style={{height:start * height}} />}
    {rows.slice(start, end).map((m, i) => {
      const index = start + i
      const isRh = Boolean(m.requestId && m.text.startsWith('[RH:') && m.text.split('\n', 1)[0]?.includes(m.requestId))
      const body = m.text.split(/(?:^|\n)\[参考资源附件\]\r?\n- /, 1)[0]!.trim()
      const preview = body.replace(/\s+/g, ' ').slice(0, 72) ||
        (m.text.startsWith('[参考资源附件]\n- [') ? (lang === 'zh' ? '[附件]' : '[Attachment]') : (lang === 'zh' ? '[图片]' : '[Image]'))
      return <button key={m.seq} type="button" className="rf-turn-item" title={body.slice(0, 240) || preview}
        data-index={index} aria-current={index === current ? 'location' : undefined} onClick={() => onJump(m.seq)} onKeyDown={event => {
          const next = ({ArrowUp:index - 1, ArrowDown:index + 1, Home:0, End:rows.length - 1} as Record<string, number>)[event.key]
          if (next === undefined || next < 0 || next >= rows.length || !list.current) return
          event.preventDefault()
          if (next < start || next >= end) {
            list.current.scrollTop = next * height
            setOffset(Math.floor(list.current.scrollTop / height))
          }
          requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>('[data-index="' + next + '"]')?.focus())
        }}>
        <strong>{partial ? '·' : '#' + (index + 1)}</strong>
        <span>{isRh ? `[RH] ${preview}` : preview}</span>
        <time>{timestamp(m.at, lang)}</time>
      </button>
    })}
    {end < rows.length && <div aria-hidden="true" style={{height:(rows.length - end) * height}} />}
  </div>
}

function History({
  feed,
  view,
  lang,
  searchOpen,
  searchText,
  setSearchText,
  matchCursor,
  setMatchCursor,
  searchJumpTick,
  setSearchJumpTick,
  closeSearch,
  jumpSignal,
}: {
  feed: React.RefObject<HTMLDivElement>
  view: NativeView
  lang: Lang
  searchOpen: boolean
  searchText: string
  setSearchText: (next: string) => void
  matchCursor: number
  setMatchCursor: (fn: (c: number) => number) => void
  searchJumpTick: number
  setSearchJumpTick: (fn: (t: number) => number) => void
  closeSearch: () => void
  jumpSignal?: { seq: number; tick: number; action?: 'top' | 'latest' }
}) {
  const zh = lang === 'zh'
  const inner = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [initialSaved] = useState(() => readSavedScroll(view.id))
  const startFollowing = !initialSaved || initialSaved.follow || initialSaved.seq === undefined
  const [follow, setFollow] = useState(startFollowing)
  const followRef = useRef(startFollowing)
  const programmaticUntil = useRef(0)
  const reading = useRef<{ node: HTMLElement; offset: number; top: number } | null>(null)
  const rememberReading = () => {
    const el = feed.current
    if (!el || followRef.current) { reading.current = null; return }
    const top = el.getBoundingClientRect().top
    const article = firstVisible(el, top + 4)
    if (!article) { reading.current = null; return }
    // Content above the viewport can change height even within one long reply.
    const node = Array.from(article.querySelectorAll<HTMLElement>('.rf-byline, .dt-md > *, .dt-md li'))
      .find(part => part.getBoundingClientRect().bottom > top + 4) ?? article
    reading.current = { node, offset: node.getBoundingClientRect().top - top, top: el.scrollTop }
  }
  const [flashSeq, setFlashSeq] = useState<number | null>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const runtimeLabel = RUNTIME_LABELS[view.runtime ?? 'dsh']

  const paged = !!view.history
  const latest = { rows: view.messages, older: !!view.hasMore, newer: false }
  const [range, setRange] = useState(latest)
  const mounted = useRef(range)
  mounted.current = range
  const [loading, setLoading] = useState<HistoryRequest['mode']>()
  const [pageError, setPageError] = useState('')
  const pageRequest = useRef<AbortController | null>(null)
  const pendingScroll = useRef<{seq:number; center?:boolean; restore?:number; top?:boolean} | null>(null)
  const fetchPage = async (page: HistoryRequest, abort: AbortController) => {
    const data = await standaloneFetch<Pick<NativeView, 'id' | 'messages' | 'history' | 'hasMore'>>(
      api + 'history', 'POST', {id:view.id, page}, AbortSignal.any([abort.signal, AbortSignal.timeout(35000)]))
    if (data.id !== view.id || !data.history) throw Error(zh ? '会话已变化，请重新打开' : 'Session changed. Reopen it.')
    return data
  }

  const cancelPage = () => {
    pageRequest.current?.abort()
    pageRequest.current = null
    pendingScroll.current = null
    setLoading(undefined)
    setPageError('')
  }
  const readPage = async (page: HistoryRequest, target?: typeof pendingScroll.current) => {
    if (!paged) return
    const extend = page.mode === 'before' || page.mode === 'after'
    if (extend && pageRequest.current) return
    cancelPage()
    const controller = new AbortController()
    pageRequest.current = controller
    setLoading(page.mode)
    pauseFollow()
    try {
      const data = await fetchPage(page, controller)
      if (controller.signal.aborted) return
      const current = mounted.current
      const rows = data.messages
      if (data.history?.incomplete) setPageError(zh ? '原生记录不完整' : 'Native history is incomplete')
      if (extend) {
        rememberReading()
        const seen = new Set(current.rows.map(m => m.seq))
        const add = rows.filter(m => !seen.has(m.seq))
        const before = page.mode === 'before'
        const merged = before ? [...add,...current.rows] : [...current.rows,...add]
        const trim = merged.length > 128
        setRange({
          rows: trim ? (before ? merged.slice(0, 128) : merged.slice(-128)) : merged,
          older: before ? !!data.hasMore && !!add.length : current.older || trim,
          newer: before ? current.newer || trim : !!data.history?.newer && !!add.length,
        })
      } else {
        if (!rows.length) throw Error(zh ? '未找到历史消息' : 'Message unavailable')
        pendingScroll.current = target ?? {seq:rows[0]!.seq, top:true}
        setRange({rows, older:!!data.hasMore, newer:!!data.history?.newer})
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (target?.restore !== undefined) jumpToLatest()
        else setPageError(errorText(error))
      }
    } finally {
      if (pageRequest.current === controller) { pageRequest.current = null; setLoading(undefined) }
    }
  }
  const earlier = () => {
    if (range.older && range.rows.length) void readPage({mode:'before',seq:range.rows[0]!.seq})
  }
  const later = () => {
    if (range.newer && range.rows.length) void readPage({mode:'after',seq:range.rows.at(-1)!.seq})
  }

  useLayoutEffect(() => {
    if (!paged) { setRange(latest); return }
    setRange(current => {
      if (current.newer) return current
      const first = view.messages[0]
      if (!first || !view.hasMore) return latest
      const start = current.rows.findIndex(m => m.seq === first.seq)
      if (start < 0 && current.rows.length && !followRef.current && current.rows.at(-1)!.seq < first.seq) {
        return {...current, newer:true}
      }
      if (start <= 0) return latest
      const merged = [...current.rows.slice(0,start), ...view.messages]
      if (merged.length > 128 && !followRef.current) return {...current, newer:true}
      return {rows:merged.slice(-128), older:current.older || merged.length > 128, newer:false}
    })
  }, [view.messages, view.hasMore, paged])

  useEffect(() => () => {
    pageRequest.current?.abort()
    if (flashTimer.current) clearTimeout(flashTimer.current)
  }, [])

  const trimmedSearch = searchText.trim().toLowerCase()
  const needIndex = paged && !!view.hasMore
  const [hits, setHits] = useState<{query:string; rows:number[]; incomplete?:boolean}>()
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const revision = view.messages.at(-1)?.seq ?? view.cursor
  useEffect(() => {
    setSearchError('')
    if (!needIndex || !trimmedSearch) { setSearching(false); setHits(undefined); return }
    const controller = new AbortController()
    setSearching(true)
    const timer = setTimeout(() => {
      void fetchPage({mode:'matches',query:trimmedSearch},controller).then(data => {
        if (!controller.signal.aborted) setHits({query:trimmedSearch,rows:data.history!.matches ?? [], incomplete:data.history!.incomplete})
      }).catch(error => { if (!controller.signal.aborted) setSearchError(errorText(error)) })
        .finally(() => { if (!controller.signal.aborted) setSearching(false) })
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [trimmedSearch, needIndex, revision, view.id])
  const matchedSeqs = needIndex
    ? hits?.query === trimmedSearch ? hits.rows : []
    : trimmedSearch ? view.messages.filter(m => m.text.toLowerCase().includes(trimmedSearch)).map(m => m.seq) : []
  const matched = new Set(matchedSeqs)
  const activeMatchIdx = matchedSeqs.length ? ((matchCursor % matchedSeqs.length) + matchedSeqs.length) % matchedSeqs.length : -1
  const activeMatchSeq = activeMatchIdx >= 0 ? matchedSeqs[activeMatchIdx] : undefined
  const lastMsg = view.messages.at(-1)
  const lastMsgLen = lastMsg?.text.length ?? 0

  const pinToBottom = () => {
    const el = feed.current
    if (!el) return
    programmaticUntil.current = Date.now() + 90
    teleportScrollTop(el, el.scrollHeight)
  }

  const alignToSeq = (seq: number, offsetFromTop = 0): boolean => {
    const el = feed.current
    if (!el) return false
    const node = el.querySelector<HTMLElement>(`article[data-seq="${seq}"]`)
    if (!node) return false
    const hostRect = el.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const targetTop = el.scrollTop + (nodeRect.top - hostRect.top) + offsetFromTop
    programmaticUntil.current = Date.now() + 90
    teleportScrollTop(el, targetTop)
    return true
  }

  const cancelAutoScrollLocks = () => {
    programmaticUntil.current = 0
  }
  const pauseFollow = () => {
    cancelAutoScrollLocks()
    if (!followRef.current) return
    followRef.current = false
    setFollow(false)
    rememberReading()
  }

  const jumpToLatest = () => {
    cancelPage()
    if (paged) setRange(latest)
    reading.current = null
    followRef.current = true
    setFollow(true)
    setFlashSeq(null)
    writeSavedScroll(view.id, { follow: true })
    if (flashTimer.current) clearTimeout(flashTimer.current)
    // Blur any focused element inside history so Chromium focus-anchoring never snaps back to a middle node
    const activeEl = document.activeElement
    if (activeEl instanceof HTMLElement && feed.current?.contains(activeEl) && activeEl !== feed.current) {
      activeEl.blur()
    }
    pinToBottom()
    requestAnimationFrame(() => {
      if (followRef.current) pinToBottom()
    })
  }

  const jumpToSeq = (seq: number, block: ScrollLogicalPosition = 'start') => {
    reading.current = null
    followRef.current = false
    setFollow(false)
    const el = feed.current
    const node = el?.querySelector<HTMLElement>(`article[data-seq="${seq}"]`)
    if (!node && paged) {
      void readPage({mode:'around',seq}, {seq,center:block === 'center'})
      return
    }
    if (el && node) {
      cancelPage()
      const hostRect = el.getBoundingClientRect()
      const nodeRect = node.getBoundingClientRect()
      const delta = nodeRect.top - hostRect.top
      const offset = block === 'center'
        ? -Math.max(0, Math.round((el.clientHeight - nodeRect.height) / 2))
        : -14
      const targetTop = el.scrollTop + delta + offset
      programmaticUntil.current = Date.now() + 120
      teleportScrollTop(el, targetTop)
      rememberReading()
      writeSavedScroll(view.id, { follow: false, seq, offset })
      setFlashSeq(seq)
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlashSeq(null), 1800)
    }
  }

  const syncSize = () => {
    if (followRef.current) { pinToBottom(); return }
    const el = feed.current
    const saved = reading.current
    // Never cancel scrolling that occurred between the last scroll event and layout.
    if (!el || !saved || !el.contains(saved.node) || Math.abs(el.scrollTop - saved.top) > 1) {
      rememberReading()
      return
    }
    const delta = saved.node.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
    if (Math.abs(delta) >= 1) {
      el.scrollTop += delta
      saved.top = el.scrollTop
      writeSavedScroll(view.id, captureTopAnchor(el))
    }
  }

  useEffect(() => {
    const el = feed.current
    const content = inner.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncSize)
    observer.observe(el)
    if (content) observer.observe(content)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.id])

  // Restore saved middle reading position once on mount if user wasn't at bottom
  useLayoutEffect(() => {
    if (!startFollowing && initialSaved?.seq !== undefined) {
      const ok = alignToSeq(initialSaved.seq, initialSaved.offset ?? 0)
      if (ok) rememberReading()
      else if (paged && view.hasMore) {
        const seq = initialSaved.seq
        void readPage({mode:'around',seq}, {seq,restore:initialSaved.offset ?? 0})
      } else {
        followRef.current = true
        setFollow(true)
        writeSavedScroll(view.id, { follow: true })
        pinToBottom()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useLayoutEffect(() => {
    const pending = pendingScroll.current
    if (pending) {
      pendingScroll.current = null
      if (pending.top && feed.current) {
        teleportScrollTop(feed.current, 0)
        rememberReading()
        writeSavedScroll(view.id, captureTopAnchor(feed.current))
      } else if (pending.restore !== undefined) {
        alignToSeq(pending.seq,pending.restore)
        rememberReading()
      } else jumpToSeq(pending.seq,pending.center ? 'center' : 'start')
    } else if (followRef.current) pinToBottom()
    else syncSize()
  }, [range])

  const handledSearch = useRef(0)
  // Only jump to a search match when the user explicitly edits the search query or clicks next/prev,
  // never on background SSE/poll refreshes after the user clicked "Jump to latest".
  useEffect(() => {
    if (!searchJumpTick || handledSearch.current === searchJumpTick || activeMatchSeq === undefined) return
    handledSearch.current = searchJumpTick
    jumpToSeq(activeMatchSeq, 'center')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchJumpTick,activeMatchSeq])

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (!jumpSignal || jumpSignal.tick === 0) return
    if (jumpSignal.action === 'top') {
      if (paged && range.older) { void readPage({mode:'first'}); return }
      cancelPage()
      reading.current = null
      followRef.current = false
      setFollow(false)
      if (feed.current) {
        programmaticUntil.current = Date.now() + 90
        teleportScrollTop(feed.current, 0)
        rememberReading()
        writeSavedScroll(view.id, captureTopAnchor(feed.current))
      }
    } else if (jumpSignal.action === 'latest') {
      jumpToLatest()
    } else {
      jumpToSeq(jumpSignal.seq)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpSignal?.tick])

  useLayoutEffect(() => {
    if (follow && followRef.current && feed.current) pinToBottom()
    else if (!followRef.current) syncSize()
  }, [view.cursor, view.live, view.liveProgress, view.messages.length, lastMsg?.seq, lastMsgLen, follow])

  return <div className="rf-thread">
    {searchOpen && (
      <div className="rf-history-search-bar">
        <div className="rf-history-search">
          <Icon name="search" size={13} />
          <input
            ref={searchInputRef}
            type="search"
            aria-label={zh ? '搜索对话内容' : 'Search conversation'}
            placeholder={zh ? '搜索当前对话…' : 'Search in chat…'}
            value={searchText}
            onChange={e => {
              const next = e.target.value
              if (loading === 'around') cancelPage()
              setSearchText(next)
              setMatchCursor(() => 0)
              if (next.trim()) setSearchJumpTick(t => t + 1)
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && matchedSeqs.length) {
                e.preventDefault()
                setMatchCursor(c => c + (e.shiftKey ? -1 : 1))
                setSearchJumpTick(t => t + 1)
              } else if (e.key === 'Escape') {
                closeSearch()
              }
            }}
          />
          {trimmedSearch && (
            <>
              <small aria-live="polite">{searchError || (searching ? (zh ? '全文搜索中…' : 'Searching…') : matchedSeqs.length ? `${activeMatchIdx + 1}/${matchedSeqs.length}` : '0/0')}{hits?.incomplete && (zh ? '（记录不完整）' : ' (partial)')}</small>
              <Button size="sm" variant="ghost" disabled={!matchedSeqs.length} title={zh ? '上一条匹配' : 'Previous match'} onClick={() => { setMatchCursor(c => c - 1); setSearchJumpTick(t => t + 1) }}>↑</Button>
              <Button size="sm" variant="ghost" disabled={!matchedSeqs.length} title={zh ? '下一条匹配' : 'Next match'} onClick={() => { setMatchCursor(c => c + 1); setSearchJumpTick(t => t + 1) }}>↓</Button>
            </>
          )}
          <Button size="sm" variant="ghost" title={zh ? '关闭搜索' : 'Close search'} onClick={closeSearch}>×</Button>
        </div>
      </div>
    )}
    {pageError && <small role="alert">{pageError}</small>}
    {loading && loading !== 'before' && loading !== 'after' && <small role="status">{zh ? '定位消息…' : 'Locating message…'}</small>}
    <div className="rf-history" ref={feed} data-has-newer={range.newer || undefined} aria-label={zh ? '会话历史' : 'Message history'} tabIndex={0}
      onWheel={e => { cancelAutoScrollLocks(); if (e.deltaY < 0) { pauseFollow(); if (e.currentTarget.scrollTop < 90) earlier() } }}
      onPointerDown={cancelAutoScrollLocks}
      onTouchStart={cancelAutoScrollLocks}
      onTouchMove={pauseFollow}
      onKeyDown={e => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
          cancelAutoScrollLocks()
          if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) pauseFollow()
        }
      }}
      onLoadCapture={syncSize}
      onLoadedMetadataCapture={syncSize}
      onScroll={({ currentTarget: el }) => {
        if (Date.now() < programmaticUntil.current) return
        const snap = captureTopAnchor(el)
        if (range.newer && snap.follow) { snap.follow = false; later() }
        if (!snap.follow && el.scrollTop < 80 && !followRef.current) earlier()
        followRef.current = snap.follow
        setFollow(snap.follow)
        rememberReading()
        writeSavedScroll(view.id, snap)
      }}>
      <div className="rf-history-inner" ref={inner}>
        {paged && range.older && <button type="button" className="rf-history-page" disabled={!!loading} onClick={earlier}>
          {loading === 'before' ? (zh ? '正在读取…' : 'Loading…') : (zh ? '加载更早的消息' : 'Load earlier messages')}
        </button>}
        {!paged && view.hasMore && <p>{zh ? '仅显示近期消息，完整历史请在官方客户端查看。' : 'Recent messages only. Open the native client for full history.'}</p>}
        {!view.messages.length && !view.running && !view.live && <div className="rf-empty"><Icon name="message" size={24} />
          {(view.runtime === 'antigravity' || view.runtime === 'claude' || view.runtime === 'cursor')
            ? (zh
                ? `草稿已持久化保存 · 发送第一条消息后将由 ${runtimeLabel} 正式创建原生会话`
                : `Draft saved · Send the first message to create the native ${runtimeLabel} session`)
            : (zh ? '发送第一条消息，开始会话。' : 'Send a message to start this session.')}</div>}
        {range.rows.map(m => {
          const isHit = trimmedSearch ? matched.has(m.seq) : false
          const matchState = m.seq === activeMatchSeq ? 'active' : isHit ? 'hit' : undefined
          return <article key={m.nativeItemId || m.seq} data-seq={m.seq} data-role={m.role} data-match={matchState} data-flash={flashSeq === m.seq ? 'true' : undefined} data-ctx-message-text={m.text}>
            <div className="rf-byline"><strong>{m.role === 'user' ? (m.requestId && m.text.startsWith('[RH:') && m.text.split('\n', 1)[0]?.includes(m.requestId) ? 'RHarness' : zh ? '你' : 'You') : runtimeLabel}</strong><time>{timestamp(m.at, lang)}</time></div>
            <SessionActivity text={m.progress} zh={zh} />
            <Markdown text={m.text} images={m.images} idPrefix={`rf-${m.seq}`} basePath={view.cwd} sourceNode={view.deviceName} />
          </article>
        })}
        {range.newer && <button type="button" className="rf-history-page" disabled={!!loading} onClick={later}>
          {loading === 'after' ? (zh ? '正在读取…' : 'Loading…') : (zh ? '加载后续消息' : 'Load newer messages')}
        </button>}
        {!range.newer && (view.running || view.live) && <article className="rf-live" data-ctx-message-text={view.live}>
          <div className="rf-byline"><strong>{runtimeLabel}</strong><StateDot state="ongoing" />{view.live ? (zh ? '回复中' : 'Responding') : (zh ? '执行中' : 'Working')}</div>
          <SessionActivity text={view.liveProgress} zh={zh} live />
          {view.live && <Markdown text={view.live} idPrefix="rf-live" basePath={view.cwd} sourceNode={view.deviceName} />}
        </article>}
      </div>
    </div>
    {!follow && <Button size="sm" className="rf-latest" variant="outline" icon={<Icon name="chevron-down" />} onClick={jumpToLatest}>
      {zh ? '回到最新' : 'Jump to latest'}</Button>}
  </div>
}

type Post = (endpoint: string, body: object) => Promise<boolean>

function ReviewBasis({ basis, zh }: { basis?: AuditState['reviewBasis']; zh:boolean }) {
  if (!basis) return null
  return <small>{basis === 'native' ? (zh ? '原生工具取证' : 'Native tool evidence') : (zh ? '仅核对材料' : 'Report only')} · </small>
}

function ReviewIssues({ binding, zh }: { binding: AuditState; zh: boolean }) {
  if (!binding.openIssues?.length) return null
  return <details>
    <summary>{zh ? '待复核问题' : 'Open review issues'} ({binding.openIssues.length})</summary>
    <ol className="rf-log">{binding.openIssues.map(item => <li key={item.id}>
      <time>{new Date(item.at).toLocaleString()}</time><div>
        <strong>{item.subject ?? (zh ? '问题' : 'Issue')} · {item.kind === 'unverified' ? (zh ? '待实测' : 'Not run')
          : item.kind === 'failure' ? (zh ? '未通过' : 'Failed') : (zh ? '待复核' : 'Review needed')}</strong>
        <div>{item.text}</div><code>{item.id}</code>
      </div>
    </li>)}</ol>
  </details>
}

function Decision({ binding, includeAuditor = false, zh, disabled, post }: {
  binding: AuditState; includeAuditor?: boolean; zh: boolean; disabled: boolean; post: Post
}) {
  const [text, setText] = useTextDraft(`fed:decision:${binding.executor}:${binding.auditor}`)
  return <div className="rf-decision rf-form">
    <Markdown text={binding.question!} idPrefix={`rf-question-${binding.auditor.slice(-6)}`} />
    <textarea rows={3} aria-label={zh ? '你的决定' : 'Your decision'} value={text} onChange={e => setText(e.target.value)} />
    <Button variant="primary" disabled={disabled || !text.trim()} onClick={async () => {
      if (await post('action', {
        executor: binding.executor,
        ...(includeAuditor ? { auditor: binding.auditor } : {}),
        action: 'answer',
        text: text.trim(),
      })) setText('')
    }}>
      {zh ? '提交决定' : 'Send decision'}</Button>
  </div>
}

function matchesSession(s: NativeSession, ref: string) {
  return s.id === ref || !!s.aliases?.includes(ref)
}

function findLinkedSpace(index: NativeIndex, refs: Set<string>): CollaborationSpace | undefined {
  return index.spaces?.find(s =>
    s.participants.some(p => refs.has(p.sessionRef)) ||
    (s.tracks ?? []).some(t => refs.has(t.executor.sessionRef) || t.auditors.some(a => refs.has(a.sessionRef))),
  )
}

function AuditPanel({ id, index, lang, disabled, idle, open, openSpace, openAgents, reload, post }: {
  id: string; index: NativeIndex; lang: Lang; disabled: boolean; idle: boolean; open: (id: string) => void; openSpace: (spaceId: string) => void; openAgents?: () => void; reload?: () => void; post: Post
}) {
  const zh = lang === 'zh'
  const auditDraftKey = `fed:audit-form:${id}`
  const savedAudit = useRef(readPersistedState<{
    auditor?: string
    prompt?: string
    focus?: string
    auto?: boolean
    limits?: ReworkLimitsValue
  }>(auditDraftKey)).current
  const [auditor, setAuditor] = useState(savedAudit?.auditor ?? '')
  const [prompt, setPrompt] = useState(savedAudit?.prompt ?? '')
  const [focus, setFocus] = useState(savedAudit?.focus ?? '')
  const [creatingAuditor, setCreatingAuditor] = useState(false)
  const [createdAuditors, setCreatedAuditors] = useState<NativeSession[]>([])
  const [auto, setAuto] = useState(savedAudit?.auto ?? false)
  const [limits, setLimits] = useState<ReworkLimitsValue>(savedAudit?.limits ?? {
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    checkpointEveryRounds: 5,
    checkpointEveryMinutes: 0,
    stopCondition: '',
  })
  const [confirmAuditor, setConfirmAuditor] = useState<AuditState | null>(null)
  const [editing, setEditing] = useState('')
  const [addingExtra, setAddingExtra] = useState(false)
  useEffect(() => {
    if (editing) return
    writePersistedState(auditDraftKey, { auditor, prompt, focus, auto, limits })
  }, [auditDraftKey, editing, auditor, prompt, focus, auto, limits])

  const currentSession = index.sessions.find(s => matchesSession(s, id))
  const refs = new Set([id, currentSession?.id ?? id, ...(currentSession?.aliases ?? [])])
  const execBindings = index.bindings.filter(b => refs.has(b.executor))
  const auditBindings = index.bindings.filter(b => refs.has(b.auditor))
  const executorRef = execBindings[0]?.executor ?? id
  const linkedSpace = findLinkedSpace(index, refs)
  const editingBinding = editing ? execBindings.find(b => b.auditor === editing) : undefined

  const showForm = (!execBindings.length && !auditBindings.length) || Boolean(editingBinding) || addingExtra

  if (showForm) {
    const existingExecutors = new Set(index.bindings.map(b => b.executor))
    const alreadyBoundAuditors = new Set(execBindings.map(b => b.auditor))
    const mergedSessions = (() => {
      const m = new Map<string, NativeSession>()
      for (const s of [...createdAuditors, ...index.sessions]) if (!m.has(s.id)) m.set(s.id, s)
      return [...m.values()]
    })()
    const options = mergedSessions.filter(s => ![s.id, ...(s.aliases ?? [])].some(ref =>
      refs.has(ref) || existingExecutors.has(ref) || alreadyBoundAuditors.has(ref)))
    const target = editingBinding?.auditor ?? options.find(s => s.id === auditor)?.id
    const autoLabel = zh ? '自动审计与返工' : 'Automatic review & rework'
    return <>
      <form className="rf-form" onSubmit={async e => {
        e.preventDefault()
        const payload: AuditConfig = {
          ...reviewSettings(limits),
          executor: editingBinding?.executor ?? executorRef,
          auditor: target!,
          prompt: prompt.trim(),
          ...(focus.trim() ? { focus: focus.trim() } : {}),
          auto,
          maxReworks: auto ? limits.maxReworks : 0,
          ...(auto && limits.unlimitedReworks ? { unlimitedReworks: true } : {}),
          ...(auto && limits.maxDurationMinutes > 0 ? { maxDurationMinutes: limits.maxDurationMinutes } : {}),
          ...(auto && limits.maxNoProgressRounds > 0 ? { maxNoProgressRounds: limits.maxNoProgressRounds } : {}),
          ...(auto && limits.checkpointEveryRounds > 0 ? { checkpointEveryRounds: limits.checkpointEveryRounds } : {}),
          ...(auto && limits.checkpointEveryMinutes > 0 ? { checkpointEveryMinutes: limits.checkpointEveryMinutes } : {}),
          ...(auto && limits.stopCondition.trim() ? { stopCondition: limits.stopCondition.trim() } : {}),
        }
        if (target && !disabled && await post('bind', payload)) {
          writePersistedState(auditDraftKey, undefined)
          setEditing('')
          setAddingExtra(false)
          setAuditor('')
          setPrompt('')
          setFocus('')
        }
      }}>
        {linkedSpace && <div className="rf-peer">
          <small>{zh ? '所属协作空间' : 'Space'}</small>
          <strong>{linkedSpace.name}</strong>
          <Button size="sm" variant="outline" onClick={() => openSpace(linkedSpace.id)}>{zh ? '打开协作空间' : 'Open space'}</Button>
        </div>}
        {editingBinding ? <p>{zh ? '保存后将作废上次审计结论。' : 'Saving will invalidate the previous review.'}</p> : <>
          <p>{addingExtra
            ? (zh ? '追加独立审计员（1 对 N），交付时将并行送审，也可复用其他任务的公共审计员。' : 'Add another independent auditor (1:N).')
            : (zh ? '当前会话负责执行。可跨平台、跨设备绑定 1 位或多位独立审计员（1 对 1 / 1 对 N）。' : 'This session does the work. Bind one or more independent auditors (1:1 or 1:N).')}</p>
          <label>{zh ? '审计员' : 'Auditor'}
            <div className="rf-select-with-new">
              <SessionPickerField
                ariaLabel="auditor-session"
                sessions={options}
                devices={index.devices}
                value={target ?? ''}
                onChange={setAuditor}
                placeholder={zh ? '选择审计员会话…' : 'Choose a session…'}
                modalTitle={zh ? '选择独立审计员会话' : 'Choose auditor session'}
                zh={zh}
                lang={lang}
                disabled={disabled}
                onCreateNew={() => setCreatingAuditor(true)}
              />
              <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setCreatingAuditor(true)}>
                {zh ? '＋ 新建' : '+ New'}
              </Button>
            </div>
          </label>
          {!options.length && <p>{zh ? '暂无其他可选审计员会话，可点击右侧「＋ 新建」直接创建。' : 'No other available session. Click "+ New" to create one.'}</p>}
        </>}
        {(addingExtra || execBindings.length > 0 || focus) && (
          <label>{zh ? '审计侧重点（可选，1 对 N 时区分职责）' : 'Auditor focus (optional)'}
            <Input placeholder={zh ? '例如：代码正确性与测试 / 性能与架构安全' : 'e.g. Correctness & tests / Performance'} value={focus} onChange={e => setFocus(e.target.value)} />
          </label>
        )}
        <label>{zh ? '补充审核要求' : 'Extra review criteria'}<textarea rows={4} placeholder={zh ? '例如：核对测试结果与回滚步骤' : 'Example: check tests and rollback steps'}
          value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
        <p>{zh ? '送审会把本轮用户原文（含中途引导）、交付答复和审核要求发往所选会话及其模型服务。' : 'Review shares this turn’s user messages, delivery and criteria with the selected session and its model provider.'}</p>
        <div className="rf-row"><strong>{autoLabel}</strong><Switch label={autoLabel} checked={auto} onChange={setAuto} /></div>
        <p>{auto ? (zh ? '普通任务用 [RH:DELIVER] 交付。自主目标运行时按进展、风险和失败信号巡检，目标结束后终审。' : 'Use [RH:DELIVER] for regular tasks. Goals are checked on progress, risk or failures and reviewed on completion.')
          : (zh ? '仅手动提交验收，不自动返工。' : 'Submit for review manually. No automatic rework.')}</p>
        <ReviewSettings value={limits} onChange={setLimits} index={index} zh={zh} excluded={[executorRef, target ?? '', ...alreadyBoundAuditors]} />
        {auto && <ReworkLimitsEditor value={limits} onChange={setLimits} zh={zh} />}
        <Button variant="primary" type="submit" disabled={!target || disabled}>{editingBinding ? (zh ? '保存设置' : 'Save changes') : (zh ? '绑定审计员' : 'Bind auditor')}</Button>
        {(editingBinding || addingExtra) && <Button onClick={() => { setEditing(''); setAddingExtra(false) }}>{zh ? '取消' : 'Cancel'}</Button>}
      </form>
      {creatingAuditor && (
        <CreateSession
          index={index}
          zh={zh}
          initialCwd={currentSession?.cwd}
          initialDeviceId={currentSession?.deviceId}
          initialRole="auditor"
          initialTitle={currentSession ? `${nameOf(currentSession)} · ${zh ? '审计员' : 'Auditor'}` : ''}
          close={() => setCreatingAuditor(false)}
          onOpenAgents={openAgents}
          created={(newId, meta) => {
            setCreatedAuditors(prev => [{
              id: newId,
              title: meta?.title || newId,
              runtime: meta?.runtime ?? 'dsh',
              deviceId: meta?.deviceId,
              deviceName: meta?.deviceName,
              cwd: meta?.cwd,
              model: meta?.model,
              running: false,
            }, ...prev.filter(x => x.id !== newId)])
            setAuditor(newId)
            setCreatingAuditor(false)
            reload?.()
          }}
        />
      )}
    </>
  }

  const labelFor = (ref: string) => {
    const match = index.sessions.find(s => matchesSession(s, ref))
    return match ? nameOf(match) : ref
  }
  const confirmUnbind = confirmAuditor && <Modal open title={zh ? '解除审计员绑定？' : 'Unbind this auditor?'}
    closeLabel={zh ? '关闭' : 'Close'} className="rf-dialog" onClose={() => setConfirmAuditor(null)}
    footer={<><Button onClick={() => setConfirmAuditor(null)}>{zh ? '取消' : 'Cancel'}</Button>
      <Button variant="primary" disabled={disabled} onClick={async () => {
        const { executor, auditor } = confirmAuditor
        if (await post('action', { executor, auditor, action:'unbind' })) setConfirmAuditor(null)
      }}>{zh ? '确认解除' : 'Confirm unbind'}</Button></>}>
    <p>{zh ? `「${labelFor(confirmAuditor.auditor)}」将不再审计「${labelFor(confirmAuditor.executor)}」。两条对话和其他审计关系都会保留。`
      : `${labelFor(confirmAuditor.auditor)} will stop reviewing ${labelFor(confirmAuditor.executor)}. Both chats and other reviews are kept.`}</p>
  </Modal>

  // Current session is an auditor reviewing 1 or M executors
  if (auditBindings.length && !execBindings.length) {
    return <div className="rf-form">
      {confirmUnbind}
      {linkedSpace && <div className="rf-peer">
        <small>{zh ? '所属协作空间' : 'Space'}</small>
        <strong>{linkedSpace.name}</strong>
        <Button size="sm" variant="outline" onClick={() => openSpace(linkedSpace.id)}>{zh ? '打开协作空间' : 'Open space'}</Button>
      </div>}
      {auditBindings.length > 1 && <small>{zh ? `当前作为共享审计员，共负责 ${auditBindings.length} 位执行者` : `Auditing ${auditBindings.length} executors`}</small>}
      {auditBindings.map(b => {
        const peer = index.sessions.find(s => matchesSession(s, b.executor))
        const status = phases[b.phase]
        const multiForExec = index.bindings.filter(x => x.executor === b.executor).length > 1
        return <div key={`${b.executor}:${b.auditor}`} className={auditBindings.length > 1 ? 'rf-audit-card' : 'rf-form'}>
          <div className="rf-row"><Tag tone={status[2]}>{status[zh ? 0 : 1]}</Tag><small>{zh ? `返工 ${b.round} 次` : `${b.round} reworks`}</small></div>
          <div className="rf-peer">
            <small>{zh ? '执行者' : 'Executor'}{b.focus ? ` · ${b.focus}` : ''}</small>
            <strong>{peer ? nameOf(peer) : b.executor}</strong>
            <Button size="sm" variant="outline" icon={<Icon name="chevron-left" />} onClick={() => open(b.executor)}>
              {zh ? '返回执行会话' : 'Back to executor'}</Button>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setConfirmAuditor(b)}>{zh ? '解除绑定' : 'Unbind'}</Button>
          </div>
          {b.phase === 'asked' && b.question && <Decision key={`${b.auditor}:${b.round}:${b.question}`} binding={b} includeAuditor={multiForExec} zh={zh} disabled={disabled} post={post} />}
          <p>{b.auto ? (zh ? `自动审计 · ${formatReworkLimits(b, zh)}` : `Automatic review · ${formatReworkLimits(b, zh)}`)
            : (zh ? '手动提交 · 不自动返工' : 'Manual review · no automatic rework')}</p>
          {b.prompt && <details><summary>{zh ? '审核要求' : 'Review criteria'}</summary><p>{b.prompt}</p></details>}
          {b.evidence && <details><summary>{zh ? '独立取证记录' : 'Independent evidence'}</summary><p>{b.evidence}</p></details>}
          <ReviewIssues binding={b} zh={zh} />
          <strong className="rf-log-head">{zh ? '审计记录' : 'Review history'}</strong>
          {b.log.length ? <ol className="rf-log">{[...b.log].reverse().map((item, i) => <li key={`${item.at}-${i}`}>
            <time>{timestamp(item.at, lang)}</time><div><ReviewBasis basis={item.basis} zh={zh} />{item.text}</div></li>)}</ol> : <p>{zh ? '尚无记录' : 'No reviews yet'}</p>}
        </div>
      })}
    </div>
  }

  // Current session is an executor with 1 (1:1) or N (1:N) auditors
  const isMulti = execBindings.length > 1
  return <div className="rf-form">
    {linkedSpace && <div className="rf-peer">
      <small>{zh ? '所属协作空间' : 'Space'}</small>
      <strong>{linkedSpace.name}</strong>
      <Button size="sm" variant="outline" onClick={() => openSpace(linkedSpace.id)}>{zh ? '打开协作空间' : 'Open space'}</Button>
    </div>}
    {isMulti && <div className="rf-row">
      <small>{zh ? `1 对 ${execBindings.length} 独立审计` : `1:${execBindings.length} review`}</small>
      <Button size="sm" variant="primary" disabled={disabled || !idle} onClick={() => void post('action', { executor: executorRef, action: 'submit' })}>
        {zh ? '全部提交验收' : 'Submit all'}
      </Button>
    </div>}
    {execBindings.map(b => {
      const peer = index.sessions.find(s => matchesSession(s, b.auditor))
      const status = phases[b.phase]
      const act = (action: 'submit' | 'pause' | 'resume' | 'unbind', allowRunning?: boolean) =>
        post('action', { executor: b.executor, ...(isMulti ? { auditor: b.auditor } : {}), action, ...(allowRunning ? { allowRunning: true } : {}) })
      return <div key={`${b.executor}:${b.auditor}`} className={isMulti ? 'rf-audit-card' : 'rf-form'}>
        <div className="rf-row">
          <Tag tone={status[2]}>{status[zh ? 0 : 1]}</Tag>
          {b.focus && <span className="rf-badge">{b.focus}</span>}
          <small>{zh ? `返工 ${b.round} 次` : `${b.round} reworks`}</small>
        </div>
        <div className="rf-peer">
          <small>{zh ? '审计员' : 'Auditor'}</small><strong>{peer ? nameOf(peer) : b.auditor}</strong>
          <Button size="sm" variant="outline" icon={<Icon name="message" />} onClick={() => open(b.reviewingWith ?? b.auditor)}>
            {zh ? '与审计员交流' : 'Chat with auditor'}</Button>
        </div>
        {b.phase === 'asked' && b.question && <Decision key={`${b.auditor}:${b.round}:${b.question}`} binding={b} includeAuditor={isMulti} zh={zh} disabled={disabled} post={post} />}
        <p>{b.auto ? (zh ? `自动审计 · ${formatReworkLimits(b, zh)}` : `Automatic review · ${formatReworkLimits(b, zh)}`)
          : (zh ? '手动提交 · 不自动返工' : 'Manual review · no automatic rework')}</p>
        {b.auto && <p>{zh ? '交付末尾单独一行 [RH:DELIVER] 触发自动审计；运行中也可点「阶段抽检」即时介入。' : 'Final [RH:DELIVER] triggers auto review; click Checkpoint Review while running.'}</p>}
        {b.prompt && <details><summary>{zh ? '审核要求' : 'Review criteria'}</summary><p>{b.prompt}</p></details>}
        {b.reviewingWith && b.reviewingWith === b.backupAuditor && <p>{zh ? '本轮由候补审计员接管' : 'Backup reviewing this version'}</p>}
        {b.evidence && <details><summary>{zh ? '独立取证记录' : 'Independent evidence'}</summary><p>{b.evidence}</p></details>}
        <div className="rf-chips">
          <Button variant="primary" disabled={disabled || !idle || ['paused', 'reviewing', 'asked'].includes(b.phase)} onClick={() => void act('submit')}>
            {zh ? '提交验收' : 'Submit for review'}</Button>
          {!idle && !['paused', 'reviewing', 'asked'].includes(b.phase) && (
            <Button variant="outline" disabled={disabled} title={zh ? '执行者运行中：抓取最新阶段汇报交由审计员抽检，发现问题立即 Steer 引导' : 'Checkpoint review while running'} onClick={() => void act('submit', true)}>
              {zh ? '🔍 阶段抽检' : '🔍 Checkpoint'}</Button>
          )}
        </div>
        <div className="rf-audit-subactions">
          <Button variant="ghost" size="sm" disabled={disabled} icon={<Icon name="settings" />} onClick={() => {
            setPrompt(b.prompt)
            setFocus(b.focus ?? '')
            setAuto(b.auto)
            setLimits({
              ...reviewSettings(b),
              maxReworks: b.maxReworks,
              unlimitedReworks: Boolean(b.unlimitedReworks),
              maxDurationMinutes: b.maxDurationMinutes ?? 0,
              maxNoProgressRounds: b.maxNoProgressRounds ?? 0,
              checkpointEveryRounds: b.checkpointEveryRounds ?? 0,
              checkpointEveryMinutes: b.checkpointEveryMinutes ?? 0,
              stopCondition: b.stopCondition ?? '',
            })
            setEditing(b.auditor)
          }}>{zh ? '修改审计设置' : 'Edit review settings'}</Button>
          <Button variant="ghost" size="sm" disabled={disabled} icon={<Icon name={b.phase === 'paused' ? 'play' : 'pause'} />} onClick={() => void act(b.phase === 'paused' ? 'resume' : 'pause')}>
            {b.phase === 'paused' ? (zh ? '恢复审计' : 'Resume review') : (zh ? '暂停审计' : 'Pause review')}</Button>
          <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirmAuditor(b)}>{zh ? '解除绑定' : 'Unbind'}</Button>
        </div>
        <ReviewIssues binding={b} zh={zh} />
        <strong className="rf-log-head">{zh ? '审计记录' : 'Review history'}</strong>
        {b.log.length ? <ol className="rf-log">{[...b.log].reverse().map((item, i) => <li key={`${item.at}-${i}`}>
          <time>{timestamp(item.at, lang)}</time><div><ReviewBasis basis={item.basis} zh={zh} />{item.text}</div></li>)}</ol> : <p>{zh ? '尚无记录' : 'No reviews yet'}</p>}
      </div>
    })}
    <Button size="sm" variant="outline" disabled={disabled} onClick={() => {
      setAuditor('')
      setPrompt('')
      setFocus('')
      setAuto(true)
      setAddingExtra(true)
    }}>{zh ? '＋ 追加审计员（1 对 N）' : '+ Add auditor (1:N)'}</Button>
    {confirmUnbind}
  </div>
}

function Pair({ url, zh, done }: { url: string; zh: boolean; done: () => void }) {
  const [code, setCode] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  return <form className="rf-form rf-pair" onSubmit={async e => {
    e.preventDefault(); if (busy) return
    setBusy(true); setError('')
    try { await standaloneFetch(api + 'pair', 'POST', { code: code.trim() }); setCode(''); done() }
    catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }}>
    <h2><Icon name="shield" />{zh ? '配对本机 DSH' : 'Pair local DSH'}</h2>
    <p>{zh ? '配对后可在此浏览器查看、回复和停止 DSH 主会话。配对有效期最长 24 小时，重启 RHarness 后需重新配对。' : 'Pair this browser to read, message and stop native sessions for up to 24 hours or until RHarness restarts.'}</p>
    <a target="_blank" rel="noopener noreferrer" href={url + '/api/rharness/code'}>{zh ? '从已登录的 DSH 获取一次性配对码 ↗' : 'Get a one-time code from DSH ↗'}</a>
    <label>{zh ? '配对码（两分钟内有效）' : 'Code (valid for two minutes)'}<Input autoComplete="off" value={code} placeholder="0123456789abcdef" onChange={e => setCode(e.target.value)} /></label>
    <Button type="submit" disabled={busy || !/^[a-f\d]{16}$/i.test(code.trim())} variant="primary">{zh ? '配对并查看会话' : 'Pair and view sessions'}</Button>
    {error && <p role="alert">{error}</p>}
  </form>
}

interface TrackMergeInfo {
  isGitRepo: boolean
  isSeparateWorktree: boolean
  trackCwd: string
  mainRepoDir: string
  trackBranch: string
  mainBranch: string
  aheadCount: number
  commits: string[]
  trackDirtyCount: number
  mainDirtyCount: number
  canMerge: boolean
  blockReason?: string
}

interface TrackMergeResult {
  ok: boolean
  merged: boolean
  pushed: boolean
  published: boolean
  cleanedUp: boolean
  trackBranch: string
  mainBranch: string
  headCommit?: string
  buildId?: string
  steps: Array<{ id: string; label: string; ok: boolean; detail?: string }>
  error?: string
  markdown: string
}

function MergePublishModal({
  space,
  track,
  zh,
  close,
  done,
}: {
  space: CollaborationSpace
  track: SpaceTrack
  zh: boolean
  close: () => void
  done: () => void
}) {
  const [info, setInfo] = useState<TrackMergeInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [runCheck, setRunCheck] = useState(true)
  const [pushOrigin, setPushOrigin] = useState(true)
  const [publishCluster, setPublishCluster] = useState(true)
  const [cleanupWorktree, setCleanupWorktree] = useState(false)
  const [result, setResult] = useState<TrackMergeResult | null>(null)
  const [error, setError] = useState('')

  const inspect = async () => {
    setLoading(true); setError('')
    try {
      const res = await standaloneFetch<{ ok: boolean; info: TrackMergeInfo }>(api + 'space-action', 'POST', {
        spaceId: space.id,
        action: 'inspect_track_merge',
        trackId: track.id,
      }, AbortSignal.timeout(15000))
      setInfo(res.info)
    } catch (e) { setError(errorText(e)) }
    finally { setLoading(false) }
  }

  useEffect(() => { void inspect() }, [space.id, track.id])

  const execute = async () => {
    if (running || !info?.canMerge) return
    setRunning(true); setError(''); setResult(null)
    try {
      const res = await standaloneFetch<{ ok: boolean; result: TrackMergeResult }>(api + 'space-action', 'POST', {
        spaceId: space.id,
        action: 'merge_and_publish',
        trackId: track.id,
        runCheck,
        pushOrigin,
        publishCluster,
        cleanupWorktree,
      }, AbortSignal.timeout(360000))
      setResult(res.result)
      done()
    } catch (e) { setError(errorText(e)) }
    finally { setRunning(false) }
  }

  return (
    <Modal
      open
      title={zh ? `合入 main 并发布：${track.name}` : `Merge & publish: ${track.name}`}
      closeLabel={zh ? '关闭' : 'Close'}
      onClose={() => { if (!running) close() }}
      className="rf-dialog"
    >
      <div className="rf-form">
        {loading && <p>{zh ? '正在检查任务线 Worktree 分支与主仓库状态…' : 'Inspecting worktree and main repo…'}</p>}
        {error && <div className="rf-banner" role="alert">{error}</div>}
        {info && !loading && (
          <>
            <div className="rf-create-spec">
              <div className="rf-row">
                <strong>{zh ? '合入预检详情' : 'Merge pre-flight summary'}</strong>
                <Tag tone={info.canMerge ? 'success' : 'warning'}>{info.canMerge ? (zh ? '可安全合入' : 'Ready') : (zh ? '暂不可合入' : 'Blocked')}</Tag>
              </div>
              <dl className="rf-create-spec-grid">
                <dt>{zh ? '源分支' : 'Source'}</dt><dd>{info.trackBranch || '（游离 HEAD）'}</dd>
                <dt>{zh ? '目标分支' : 'Target'}</dt><dd>{info.mainBranch}（{info.mainRepoDir}）</dd>
                <dt>{zh ? '领先提交' : 'Ahead'}</dt><dd>{info.aheadCount} {zh ? '个提交' : 'commit(s)'}</dd>
                <dt>{zh ? '工作区状态' : 'Cleanliness'}</dt>
                <dd>{zh ? `任务线未提交 ${info.trackDirtyCount} 项 · 主仓库未提交 ${info.mainDirtyCount} 项` : `track dirty=${info.trackDirtyCount}, main dirty=${info.mainDirtyCount}`}</dd>
                <dt>{zh ? '最近 4319 视觉回归' : 'Latest 4319 QA'}</dt>
                <dd>{track.lastVisualQa ? (track.lastVisualQa.ok ? (zh ? '✅ 已通过' : '✅ Passed') : (zh ? '❌ 未通过（建议先修复）' : '❌ Failed')) : (zh ? '尚未运行（建议先点「🧪 预览」检查）' : 'Not run yet')}</dd>
              </dl>
              {info.commits.length > 0 && (
                <details open>
                  <summary>{zh ? `将合入的提交 (${info.commits.length})` : `Commits to merge (${info.commits.length})`}</summary>
                  <pre className="rf-code" style={{ marginTop: 6, maxHeight: 140 }}>{info.commits.join('\n')}</pre>
                </details>
              )}
              {info.blockReason && <p role="alert">{info.blockReason}</p>}
            </div>

            {!result && (
              <div className="rf-limits-box">
                <div className="rf-row"><strong>{zh ? '合入后执行全量校验与构建（pnpm check）' : 'Run pnpm check after merge'}</strong><Switch label="merge-check" checked={runCheck} onChange={setRunCheck} /></div>
                <div className="rf-row"><strong>{zh ? `推送至远端 origin/${info.mainBranch}` : `Push to origin/${info.mainBranch}`}</strong><Switch label="merge-push" checked={pushOrigin} onChange={setPushOrigin} /></div>
                <div className="rf-row"><strong>{zh ? '发布签名更新包至集群与本机 4318' : 'Publish signed cluster update (4318 & peers)'}</strong><Switch label="merge-publish" checked={publishCluster} onChange={setPublishCluster} /></div>
                {info.isSeparateWorktree && (
                  <div className="rf-row"><strong>{zh ? '合入成功后自动清理该隔离 Worktree 与分支' : 'Remove isolated worktree & branch after merge'}</strong><Switch label="merge-cleanup" checked={cleanupWorktree} onChange={setCleanupWorktree} /></div>
                )}
              </div>
            )}
          </>
        )}

        {result && (
          <div className="rf-qa-box" data-ok={result.ok ? 'true' : 'false'}>
            <strong>{result.ok ? (zh ? '🚀 合入与发布完成' : '🚀 Merge & publish completed') : (zh ? '⚠️ 执行中断' : '⚠️ Interrupted')}</strong>
            <ul className="rf-criteria">
              {result.steps.map(s => (
                <li key={s.id} data-status={s.ok ? 'met' : 'pending'}>
                  <span>{s.ok ? '✓' : '✗'} {s.label}{s.detail ? `（${s.detail}）` : ''}</span>
                </li>
              ))}
            </ul>
            {result.error && <p role="alert">{result.error}</p>}
          </div>
        )}

        <div className="rf-row">
          <Button onClick={close} disabled={running}>{result ? (zh ? '关闭' : 'Close') : (zh ? '取消' : 'Cancel')}</Button>
          <div className="rf-actions">
            {!result && <Button size="sm" variant="outline" disabled={loading || running} onClick={() => void inspect()}>{zh ? '重新预检' : 'Re-check'}</Button>}
            {!result && (
              <Button variant="primary" disabled={loading || running || !info?.canMerge} onClick={() => void execute()}>
                {running ? (zh ? '正在合入并验证（可能需要 1~2 分钟）…' : 'Merging & verifying…') : (zh ? '🚀 确认合入并发布' : '🚀 Confirm merge & publish')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}

function SpacesWorkspace({ composerKeys, index, lang, sidebar, group, newMember, activeSpaceId, setActiveSpaceId, sidebarOpen, setSidebarOpen, sessionsOpen, setSessionsOpen, openChat, openAgents, backToList, reload, post }: {
  backToList: () => void
  composerKeys: ReturnType<typeof useComposerKeys>
  sidebar: (onChoose: () => void) => React.ReactNode
  group: (draft: GroupDraft) => void
  newMember: (id: string) => void
  index: NativeIndex
  lang: Lang
  activeSpaceId: string
  setActiveSpaceId: (id: string) => void
  sidebarOpen: boolean
  setSidebarOpen: (next: boolean) => void
  sessionsOpen: boolean
  setSessionsOpen: (next: boolean) => void
  openChat: (sessionRef: string) => void
  openAgents: () => void
  reload: () => void
  post: Post
}) {
  const zh = lang === 'zh'
  const spaces = index.spaces ?? []
  const space = spaces.find(s => s.id === activeSpaceId) ?? spaces[0]
  const spaceKey = space?.id ?? '__none__'
  const [spacePane, setSpacePane] = useState<Pane>(space ? 'chat' : 'sessions')
  const [addingTrack, setAddingTrack] = useState(false)
  const [editingTrack, setEditingTrack] = useState<SpaceTrack | null>(null)
  const [mergingTrack, setMergingTrack] = useState<SpaceTrack | null>(null)
  const [release, setRelease] = useState<{spaceId:string; track:SpaceTrack; auditor?:SpaceTrack['auditors'][number]} | null>(null)
  const [pair, setPair] = useState<{spaceId:string; track:SpaceTrack; asAuditor:boolean; peer?:string} | null>(null)
  const [relayText, setRelayText] = useTextDraft(`fed:space-relay:${spaceKey}`)
  const [relayRefs, setRelayRefs] = usePersistedState<string[]>(`fed:space-refs:${spaceKey}`, [])
  const [relayAttachments, setRelayAttachments] = usePersistedState<ResourceAttachment[]>(`fed:space-attachments-v1:${spaceKey}`, [])
  const [spaceResPickerOpen, setSpaceResPickerOpen] = useState(false)
  const [spaceUploading, setSpaceUploading] = useState(false)
  const [newCriterion, setNewCriterion] = useTextDraft(`fed:space-criterion:${spaceKey}`)
  const [trackCriteriaInputs, setTrackCriteriaInputs] = usePersistedState<Record<string, string>>(`fed:space-track-crit:${spaceKey}`, {})
  const [trackAnswers, setTrackAnswers] = usePersistedState<Record<string, string>>(`fed:space-track-ans:${spaceKey}`, {})
  const [answerText, setAnswerText] = useTextDraft(`fed:space-ans:${spaceKey}`)
  const [busy, setBusy] = useState(false)
  const [runningQa, setRunningQa] = useState(false)
  const [qaNotice, setQaNotice] = useState('')
  const [showBacklog, setShowBacklog] = useState(false)
  const [backlogTitle, setBacklogTitle] = useTextDraft(`fed:space-backlog-title:${spaceKey}`)
  const [backlogDetail, setBacklogDetail] = useTextDraft(`fed:space-backlog-detail:${spaceKey}`)
  const [backlogPriority, setBacklogPriority] = usePersistedState<'high' | 'normal' | 'low'>(`fed:space-backlog-prio:${spaceKey}`, 'normal')
  const [backlogTrackId, setBacklogTrackId] = usePersistedState<string>(`fed:space-backlog-track:${spaceKey}`, '')
  const [editingRules, setEditingRules] = useState(false)
  const [drawerTab, setDrawerTab] = usePersistedState<'rules' | 'roles'>(`fed:space-drawer:${spaceKey}`, 'rules')
  const [spaceAuto, setSpaceAuto] = useState(true)
  const [spaceLimits, setSpaceLimits] = useState<ReworkLimitsValue>({
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    checkpointEveryRounds: 5,
    checkpointEveryMinutes: 0,
    stopCondition: '',
  })

  useEffect(() => {
    setEditingRules(false)
    setShowBacklog(false)
    setQaNotice('')
    setSpacePane(space ? 'chat' : 'sessions')
  }, [space?.id])

  const spaceMention = useMentionComposer({
    sessions: index.sessions,
    text: relayText,
    setText: setRelayText,
    attachedRefs: relayRefs,
    setAttachedRefs: setRelayRefs,
  })

  const runPreviewQa = async (trackId?: string) => {
    if (!space || runningQa) return
    setRunningQa(true)
    setQaNotice('')
    try {
      const res = await standaloneFetch<{ ok: boolean; report: { ok: boolean; stagingUrl: string; checks: Array<{ passed: boolean }>; screenshots: Array<{ label: string }> } }>(
        api + 'space-action',
        'POST',
        { spaceId: space.id, action: 'verify_preview', ...(trackId ? { trackId } : {}) },
        AbortSignal.timeout(90000),
      )
      const passed = res.report.checks.filter(c => c.passed).length
      setQaNotice(zh
        ? `${res.report.ok ? '✅ 视觉回归通过' : '❌ 视觉回归发现问题'}（${passed}/${res.report.checks.length} 项通过，截图 ${res.report.screenshots.length} 张，预览 ${res.report.stagingUrl || '未启动'}）`
        : `${res.report.ok ? 'Visual QA passed' : 'Visual QA failed'} (${passed}/${res.report.checks.length})`)
      reload()
    } catch (e) {
      setQaNotice(errorText(e))
    } finally {
      setRunningQa(false)
    }
  }

  const openRulesEditor = () => {
    if (!space) return
    setSpaceAuto(space.rules.autoReview)
    setSpaceLimits({
      ...reviewSettings(space.rules),
      maxReworks: space.rules.maxReworks,
      unlimitedReworks: Boolean(space.rules.unlimitedReworks),
      maxDurationMinutes: space.rules.maxDurationMinutes ?? 0,
      maxNoProgressRounds: space.rules.maxNoProgressRounds ?? 0,
      checkpointEveryRounds: space.rules.checkpointEveryRounds ?? 0,
      checkpointEveryMinutes: space.rules.checkpointEveryMinutes ?? 0,
      stopCondition: space.rules.stopCondition ?? '',
    })
    setEditingRules(true)
  }

  const runAction = async (body: object) => {
    setBusy(true)
    try { return await post('space-action', body) }
    finally { setBusy(false) }
  }

  const bindingByPair = new Map<string, AuditState>()
  const pairing = pair && pair.spaceId === space?.id ? pair : null
  const candidates = pairing ? index.sessions.filter(s => {
    const is = (ref:string) => s.id===ref || s.aliases?.includes(ref)
    return !is(pairing.track.executor.sessionRef) && !s.empty &&
      !(space?.leadRef && !pairing.asAuditor && is(space.leadRef)) &&
      !index.bindings.some(b=>is(b.executor) || (pairing.asAuditor && is(b.auditor))) &&
      !space?.tracks?.some(t=>!t.native && (is(t.executor.sessionRef) || (pairing.asAuditor && t.auditors.some(a=>is(a.sessionRef)))))
  }) : []
  for (const b of index.bindings) bindingByPair.set(`${b.executor}\0${b.auditor}`, b)

  const tracks = space?.tracks ?? []
  const sharedRoles = (space?.participants ?? []).filter(p => p.role !== 'executor' && p.role !== 'auditor')
  const roleActions = (tr:SpaceTrack) => !space || !tr.native || tr.auditors.length ? [] : [
    {label:zh?'作为执行者 · 添加审计员':'Execute · Add auditor',disabled:busy,
      onClick:()=>setPair({spaceId:space.id,track:tr,asAuditor:false})},
    {label:zh?'作为审计员 · 添加执行者':'Audit · Add executor',disabled:busy || space.leadRef===tr.executor.sessionRef,
      onClick:()=>setPair({spaceId:space.id,track:tr,asAuditor:true})},
  ]
  const managed = tracks.filter(t => !t.native)
  const simple = !!space && !space.participants.length && tracks.every(t => t.native)
  const lead = tracks.find(t => t.executor.sessionRef === space?.leadRef)?.executor ?? sharedRoles.find(p => p.role === 'coordinator')
  const uniqueMemberRefs = new Set<string>()
  for (const p of space?.participants ?? []) uniqueMemberRefs.add(p.sessionRef)
  for (const t of tracks) {
    uniqueMemberRefs.add(t.executor.sessionRef)
    for (const a of t.auditors) uniqueMemberRefs.add(a.sessionRef)
  }
  const executorCount = tracks.filter(t => t.executor.sessionRef !== space?.leadRef).length
  const hasExecutors = executorCount > 0 || (space?.participants ?? []).some(p => p.role === 'executor')
  const defaultRelayTarget = simple && tracks.length !== 1 ? '' :
    tracks.length === 1
      ? tracks[0]!.executor.sessionRef
      : tracks.length > 1 || hasExecutors
        ? 'executor'
        : sharedRoles.length > 0
          ? sharedRoles[0]!.sessionRef
          : 'all'
  const [relayTarget, setRelayTarget] = usePersistedState<string>(`fed:space-target-v2:${spaceKey}`, defaultRelayTarget)
  const [spaceRefPickerOpen, setSpaceRefPickerOpen] = useState(false)
  const resolveLiveSession = (ref: string) =>
    index.sessions.find(s => s.id === ref || s.aliases?.includes(ref))
  const liveMemberName = (ref: string, fallbackName: string) => {
    const live = resolveLiveSession(ref)
    const liveTitle = live?.title?.trim()
    const isPlaceholder = /^(?:DSH|CODEX|ANTIGRAVITY|CURSOR|CLAUDE|CHATGPT)\s*·\s*(?:session-|agy-)?$/i.test(fallbackName.trim())
    if (liveTitle && (isPlaceholder || !fallbackName.trim())) return liveTitle
    return fallbackName || liveTitle || ref
  }
  const relayTargetOptions: SelectMenuOption[] = space ? [
    ...(simple ? [{ value: '', label: zh ? '选择接收对话' : 'Choose recipient' }] : []),
    ...((simple ? executorCount > 1 : tracks.length > 1 || (hasExecutors && tracks.length === 0)) ? [{
      value: 'executor',
      label: zh ? '@仅全部执行者（不含审计员）' : '@Executors only (no auditors)',
    }] : []),
    ...tracks.map(t => ({
      value: t.executor.sessionRef,
      label: t.native ? `@${t.name}${space.leadRef === t.executor.sessionRef ? (zh ? ' · 总负责人' : ' · Lead') : ''}` :
        `@${t.name} · ${zh ? '执行' : 'Exec'} ${liveMemberName(t.executor.sessionRef, t.executor.name)}`,
    })),
    ...sharedRoles.map(p => ({
      value: p.sessionRef,
      label: `@${ROLE_LABELS[p.role][zh ? 0 : 1]} · ${liveMemberName(p.sessionRef, p.name)}`,
    })),
    ...tracks.flatMap(t =>
      t.auditors.map(a => ({ value: a.sessionRef, label: `@${t.name} · ${zh ? '审计' : 'Audit'} ${liveMemberName(a.sessionRef, a.name)}` })),
    ),
    ...(!simple && tracks.length === 1 ? [{
      value: 'executor',
      label: zh ? '@仅全部执行者（不含审计员）' : '@Executors only (no auditors)',
    }] : []),
    ...tracks.filter(t => !t.native || t.auditors.length).map(t => ({
      value: `track:${t.id}`,
      label: t.native ? (zh ? `@${t.name}（含审计员）` : `@${t.name} with auditors`) :
        (zh ? `@任务线：${t.name}（执行+审计）` : `@Track: ${t.name}`),
    })),
    {
      value: 'all',
      label: zh
        ? `@全空间所有成员（共 ${uniqueMemberRefs.size} 人，含执行与审计）`
        : `@All members (${uniqueMemberRefs.size}, incl. auditors)`,
    },
  ].filter((opt, idx, arr) => arr.findIndex(x => x.value === opt.value) === idx) : []
  const effectiveRelayTarget = relayTargetOptions.some(o => o.value === relayTarget) ? relayTarget : defaultRelayTarget
  const showBootstrapBox = Boolean(
    space && (
      showBacklog ||
      space.lastVisualQa ||
      (space.backlog?.length ?? 0) > 0 ||
      qaNotice
    ),
  )
  const spaceStats = (() => {
    const approved = tracks.filter(t => t.phase === 'approved').length
    const asked = tracks.filter(t => t.phase === 'asked').length
    const active = tracks.filter(t => t.phase === 'reviewing' || t.phase === 'reworking').length
    return { approved, asked, active }
  })()

  return <div className="rf-grid" data-pane={spacePane} data-sessions-open={sessionsOpen ? 'true' : 'false'} data-audit-open={sidebarOpen ? 'true' : 'false'}>
    {sidebar(() => setSpacePane('chat'))}

    <section className="rf-chat">
      {!space ? <div className="rf-empty">
        <Icon name="team" size={32} />
        <h2>{zh ? '协作空间' : 'Spaces'}</h2>
        <p>{zh ? '把相关的原生对话放在一起。随时打开其中一个对话继续工作。' : 'Group related native chats and pick up where you left off.'}</p>
        <Button variant="primary" icon={<Icon name="plus" />} onClick={() => group({ refs: [] })}>{zh ? '新建协作空间' : 'New space'}</Button>
      </div> : <>
        <header className="rf-row" data-ctx-space-id={space.id}>
          <Button size="sm" variant="ghost" className="rf-back-btn" aria-label={zh ? '返回列表' : 'Back to list'} icon={<Icon name="chevron-left" size={16} />} onClick={backToList} />
          <Button size="sm" variant="ghost" className="rf-sessions-toggle" aria-label={zh ? '展开或收起会话列表' : 'Toggle session list'} aria-expanded={sessionsOpen} icon={<Icon name="panel" size={17} />} onClick={() => setSessionsOpen(!sessionsOpen)} />
          <div className="rf-heading">
            <h2>{space.name}</h2>
            <small>{[
              space.cwd,
              simple ? (zh ? `${tracks.length} 个对话` : `${tracks.length} chats`) : `${tracks.length} ${zh ? '条任务线' : 'tracks'}`,
              !simple && tracks.length ? `${spaceStats.approved}/${tracks.length} ${zh ? '已通过' : 'approved'}` : undefined,
              spaceStats.asked ? `${spaceStats.asked} ${zh ? '待拍板' : 'need decision'}` : undefined,
              spaceStats.active ? `${spaceStats.active} ${zh ? '审改中' : 'active'}` : undefined,
            ].filter(Boolean).join(' · ')}</small>
          </div>
          {!simple && <Tag tone={phases[space.phase][2]}>{phases[space.phase][zh ? 0 : 1]}</Tag>}
          <div className="rf-actions">
            <Button size="sm" variant="primary" icon={<Icon name="plus" />} disabled={busy}
              onClick={() => simple ? group({ refs: [], target: space.id }) : setAddingTrack(true)}>
              {simple ? (zh ? '添加对话' : 'Add chats') : (zh ? '新增任务线' : 'Add track')}
            </Button>
            <ActionMenu
              label={zh ? '空间操作' : 'Space actions'}
              items={[
                { label: zh ? '空间设置' : 'Space settings', onClick: () => group({ refs: [], edit: space }) },
                { label: zh ? '新建对话' : 'New chat', onClick: () => newMember(space.id) },
                ...(!simple ? [{ label: zh ? '添加已有对话' : 'Add existing chats', onClick: () => group({ refs: [], target: space.id }) }] : []),
                ...(lead ? [{ label: zh ? '请总负责人查看进展与已通过的交付' : 'Ask lead to review progress and approved deliveries', disabled: busy,
                  onClick: () => void runAction({ spaceId: space.id, action: 'consult_role', sessionRef: lead.sessionRef }) }] : []),
                ...(simple ? [{ label: zh ? '高级 · 新增任务线' : 'Advanced · Add track', onClick: () => setAddingTrack(true) }] : [{
                  label: tracks.length > 1 ? (zh ? '全部提交验收' : 'Review all tracks') : (zh ? '提交验收' : 'Submit review'),
                  disabled: busy || space.phase === 'paused',
                  onClick: () => void runAction({ spaceId: space.id, action: 'submit' }),
                },
                { label: zh ? '迭代待办' : 'Iteration backlog', onClick: () => setShowBacklog(true) },
                ]),
                ...(!simple ? [{
                  sep: true,
                  label: space.phase === 'paused' ? (zh ? '恢复自动审计' : 'Resume auto-review') : (zh ? '暂停自动审计' : 'Pause auto-review'),
                  disabled: busy,
                  onClick: () => void runAction({ spaceId: space.id, action: space.phase === 'paused' ? 'resume' : 'pause' }),
                }] : []),
                {
                  label: zh ? '删除空间' : 'Delete space',
                  danger: true,
                  disabled: busy,
                  onClick: () => {
                    if (window.confirm(zh ? '删除空间和空间动态？原生对话及审计关系会保留。' : 'Delete space and activity? Chats and audit bindings will be kept.')) {
                      void runAction({ spaceId: space.id, action: 'delete' }).then(ok => { if (ok) setActiveSpaceId('') })
                    }
                  },
                },
              ]}
            />
            <Button size="sm" variant="ghost" aria-expanded={sidebarOpen} onClick={() => { setSidebarOpen(!sidebarOpen); setSpacePane(sidebarOpen ? 'chat' : 'audit') }}>
              {sidebarOpen ? (zh ? '收起 ▸' : 'Hide ▸') : (zh ? '侧栏' : 'Details')}
            </Button>
          </div>
        </header>

        {sharedRoles.length > 0 && <div className="rf-participant-inline">
          <small style={{ alignSelf: 'center', marginRight: 4 }}>{zh ? '空间公共角色：' : 'Shared roles:'}</small>
          {sharedRoles.map(p => {
            const consultLabel = ROLE_CONSULT_LABELS[p.role]
            return <div key={p.sessionRef} className="rf-participant-pill" {...sessionCtxAttrs({ id: p.sessionRef, title: p.name, nativeSessionId: p.nativeSessionId, runtime: p.runtime, url: p.nativeUrl, empty: false })}>
              <Button size="sm" variant="ghost" onClick={() => openChat(p.sessionRef)}>
                {ROLE_LABELS[p.role][zh ? 0 : 1]} · {p.name} ({RUNTIME_LABELS[p.runtime]})
              </Button>
              {consultLabel && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  title={ROLE_DESCRIPTIONS[p.role][zh ? 0 : 1]}
                  onClick={() => void runAction({ spaceId: space.id, action: 'consult_role', sessionRef: p.sessionRef })}
                >
                  ⚡ {consultLabel[zh ? 0 : 1]}
                </Button>
              )}
            </div>
          })}
        </div>}

        <div className="rf-space-body">
          {!tracks.length && space.phase === 'asked' && space.question && <div className="rf-decision rf-form">
            <strong>{zh ? '审计员需要你的决策' : 'Decision needed'}</strong>
            <Markdown text={space.question} idPrefix={`sp-q-${space.id}`} />
            <textarea rows={2} value={answerText} onChange={e => setAnswerText(e.target.value)} placeholder={zh ? '输入明确决定，提交后将继续验收' : 'Enter your decision'} />
            <Button variant="primary" disabled={busy || !answerText.trim()} onClick={async () => {
              if (await runAction({ spaceId: space.id, action: 'answer', text: answerText.trim() })) setAnswerText('')
            }}>{zh ? '提交决定' : 'Send decision'}</Button>
          </div>}

          {showBootstrapBox && <div className="rf-bootstrap-box">

            {qaNotice && <div className="rf-banner" role="status">{qaNotice}<Button size="sm" onClick={() => setQaNotice('')}>{zh ? '关闭' : 'Dismiss'}</Button></div>}


            {space.lastVisualQa && (
              <details className="rf-qa-box" data-ok={space.lastVisualQa.ok ? 'true' : 'false'} open={!space.lastVisualQa.ok}>
                <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                  {space.lastVisualQa.ok ? '✅' : '❌'} {zh ? `最近隔离预览视觉回归报告（${timestamp(space.lastVisualQa.at, lang)} · ${space.lastVisualQa.checks.filter(c => c.passed).length}/${space.lastVisualQa.checks.length} 通过 · ${space.lastVisualQa.screenshots.length} 张截图）` : 'Latest Visual QA report'}
                </summary>
                <Markdown text={space.lastVisualQa.markdown} idPrefix={`qa-${space.lastVisualQa.runId}`} basePath={space.lastVisualQa.cwd} />
              </details>
            )}

            <details open={showBacklog || Boolean(space.backlog?.length)}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                {zh ? `迭代待办队列 (${(space.backlog ?? []).filter(b => b.status === 'queued' || b.status === 'in_progress').length} 待推进 / ${(space.backlog ?? []).length} 总计)` : `Iteration backlog (${space.backlog?.length ?? 0})`}
              </summary>
              <div className="rf-form" style={{ marginTop: 8, gap: 8 }}>
                {!!space.backlog?.length && <ul className="rf-backlog-list">
                  {space.backlog.map(item => <li key={item.id} className="rf-backlog-item" data-status={item.status}>
                    <div style={{ flex: 1, display: 'grid', gap: 2 }}>
                      <div className="rf-chips">
                        <span className="rf-badge">{item.priority === 'high' ? (zh ? '高优' : 'High') : item.priority === 'low' ? (zh ? '低优' : 'Low') : (zh ? '常规' : 'Normal')}</span>
                        <Tag tone={item.status === 'done' ? 'success' : item.status === 'in_progress' ? 'info' : 'neutral'}>
                          {item.status === 'done' ? (zh ? '已完成' : 'Done') : item.status === 'in_progress' ? (zh ? '进行中' : 'Active') : item.status === 'skipped' ? (zh ? '已跳过' : 'Skipped') : (zh ? '排队中' : 'Queued')}
                        </Tag>
                        <strong>{item.title}</strong>
                      </div>
                      {item.detail && <small>{item.detail}</small>}
                    </div>
                    <div className="rf-actions">
                      {item.status === 'queued' && managed.length > 0 && (
                        !item.trackId && managed.length > 1 ? <SelectMenu ariaLabel={zh ? '派发给任务线' : 'Dispatch to track'} value=""
                          options={[{value:'',label:zh ? '派发给…' : 'Run on…'}, ...managed.map(t => ({value:t.id,label:t.name}))]}
                          onChange={trackId => { if (trackId && !busy) void runAction({ spaceId:space.id, action:'dispatch_next', backlogId:item.id, trackId }) }} />
                        : <Button size="sm" variant="outline" disabled={busy} onClick={() => void runAction({
                          spaceId: space.id, action: 'dispatch_next', backlogId: item.id, trackId: item.trackId ?? managed[0]?.id,
                        })}>▶ {zh ? '派发' : 'Run'}</Button>
                      )}
                      {item.status !== 'done' && (
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({
                          spaceId: space.id, action: 'update_backlog', backlogId: item.id, backlogStatus: 'done',
                        })}>✓</Button>
                      )}
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({
                        spaceId: space.id, action: 'remove_backlog', backlogId: item.id,
                      })}>×</Button>
                    </div>
                  </li>)}
                </ul>}
                <div className="rf-row" style={{ flexWrap: 'wrap' }}>
                  <Input placeholder={zh ? '新增自举迭代待办标题（如：优化移动端任务线卡片排版）' : 'Add iteration backlog item…'} value={backlogTitle} onChange={e => setBacklogTitle(e.target.value)} />
                  <SelectMenu
                    ariaLabel="backlog-priority"
                    value={backlogPriority}
                    options={[
                      { value: 'high', label: zh ? '高优' : 'High' },
                      { value: 'normal', label: zh ? '常规' : 'Normal' },
                      { value: 'low', label: zh ? '低优' : 'Low' },
                    ]}
                    onChange={v => setBacklogPriority(v as 'high' | 'normal' | 'low')}
                  />
                  {managed.length > 0 && (
                    <SelectMenu
                      ariaLabel="backlog-track"
                      value={backlogTrackId}
                      options={[
                        { value: '', label: zh ? '任意空闲任务线' : 'Any track' },
                        ...managed.map(t => ({ value: t.id, label: t.name })),
                      ]}
                      onChange={setBacklogTrackId}
                    />
                  )}
                  <Button size="sm" variant="primary" disabled={busy || !backlogTitle.trim()} onClick={async () => {
                    const ok = await runAction({
                      spaceId: space.id,
                      action: 'add_backlog',
                      title: backlogTitle.trim(),
                      ...(backlogDetail.trim() ? { detail: backlogDetail.trim() } : {}),
                      priority: backlogPriority,
                      ...(backlogTrackId ? { trackId: backlogTrackId } : {}),
                    })
                    if (ok) { setBacklogTitle(''); setBacklogDetail('') }
                  }}>{zh ? '＋ 加入队列' : '+ Enqueue'}</Button>
                </div>
                {backlogTitle.trim() && (
                  <Input placeholder={zh ? '补充说明或验收重点（可选）' : 'Details (optional)'} value={backlogDetail} onChange={e => setBacklogDetail(e.target.value)} />
                )}
              </div>
            </details>
          </div>}

          {simple && space.goal && <Markdown text={space.goal} idPrefix={`group-goal-${space.id}`} basePath={space.cwd} />}
          <div className="rf-tracks-head">
            <h3>{simple ? (zh ? '组内对话' : 'Chats') : (zh ? `并行任务线总览 (${tracks.length})` : `Parallel task tracks (${tracks.length})`)}</h3>
            {simple && <Button size="sm" variant="ghost" onClick={() => newMember(space.id)}>{zh ? '＋ 新建对话' : '+ New chat'}</Button>}
          </div>

          {!tracks.length ? (
            <div className="rf-card rf-form" style={{ textAlign: 'center', padding: 20 }}>
              <p>{simple ? (zh ? '添加已有对话，或在这里新建一个。' : 'Add existing chats or start a new one.') : (zh ? '暂无任务线' : 'No tracks yet')}</p>
              <div>
                <Button size="sm" variant="primary" icon={<Icon name="plus" />} onClick={() => simple ? group({ refs: [], target: space.id }) : setAddingTrack(true)}>
                  {simple ? (zh ? '添加对话' : 'Add chats') : (zh ? '新增任务线' : 'Add track')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="rf-tracks-grid">
              {tracks.map(tr => {
                const tPhase = phases[tr.phase]
                if (tr.native) {
                  const ref = tr.executor.sessionRef
                  const session = resolveLiveSession(ref)
                  const isLead = space.leadRef === ref
                  return <div key={tr.id} className="rf-track-card rf-native-card" data-phase={tr.phase}>
                    <div className="rf-row">
                      <button type="button" className="rf-session" {...sessionCtxAttrs(session ?? { id: ref, title: tr.name, runtime: tr.executor.runtime })}
                        onClick={() => openChat(session?.id ?? ref)}>
                        <StateDot state={session?.running ? 'ongoing' : 'idle'} />
                        <span>{session?.title || tr.name}</span>
                        <small>{[isLead ? (zh ? '总负责人' : 'Lead') : '', RUNTIME_LABELS[tr.executor.runtime], tr.executor.deviceName, session?.model].filter(Boolean).join(' · ')}</small>
                      </button>
                      <ActionMenu label={zh ? '对话操作' : 'Chat actions'} items={[
                        ...roleActions(tr),
                        { label: isLead ? (zh ? '取消总负责人' : 'Clear lead') : (zh ? '设为总负责人' : 'Make project lead'),
                          disabled: busy || sharedRoles.some(p => p.role === 'coordinator'),
                          onClick: () => void runAction({ spaceId: space.id, action: 'set_lead', ...(!isLead ? { sessionRef: ref } : {}) }) },
                        ...tr.auditors.map(auditor => ({
                          label: zh ? `解除审计 · ${liveMemberName(auditor.sessionRef, auditor.name)}` : `Unbind · ${liveMemberName(auditor.sessionRef, auditor.name)}`,
                          disabled: busy, onClick: () => setRelease({ spaceId: space.id, track: tr, auditor }),
                        })),
                        ...(tr.auditors.length ? [{ label: zh ? '拆散任务线' : 'Split track', disabled: busy,
                          onClick: () => setRelease({ spaceId: space.id, track: tr }) }] : []),
                        { label: zh ? '移出空间' : 'Remove from space', disabled: busy,
                          onClick: () => void runAction({ spaceId: space.id, action: 'remove_track', trackId: tr.id }) },
                      ]} />
                    </div>
                    {!!tr.auditors.length && <div className="rf-chips">
                      <Tag tone={tPhase[2]}>{tPhase[zh ? 0 : 1]}</Tag>
                      {tr.auditors.map(a => <Button key={a.sessionRef} size="sm" variant="ghost"
                        onClick={() => openChat(resolveLiveSession(a.sessionRef)?.id ?? a.sessionRef)}>
                        <Icon name="shield" size={13} /> {resolveLiveSession(a.sessionRef)?.title || a.name}
                      </Button>)}
                    </div>}
                    {tr.question && <small>{tr.question}</small>}
                  </div>
                }
                const critInput = trackCriteriaInputs[tr.id] ?? ''
                const ansInput = trackAnswers[tr.id] ?? ''
                return <div key={tr.id} className="rf-track-card" data-phase={tr.phase}>
                  <div className="rf-row">
                    <div className="rf-heading" style={{ minWidth: 0 }}>
                      <h3 title={tr.name}>{tr.name}</h3>
                      <small>{[
                        tr.auditors.length > 1 ? `1 对 ${tr.auditors.length}` : tr.auditors.length === 1 ? '1 对 1' : (zh ? '仅执行' : 'No auditor'),
                        `${zh ? '返工' : 'Reworks'} ${tr.round}`,
                        tr.rules.autoReview ? formatReworkLimits(tr.rules, zh) : (zh ? '手动验收' : 'Manual'),
                      ].join(' · ')}</small>
                    </div>
                    {tr.iterationConfig?.enabled && <span className="rf-badge" data-bootstrap="true">
                      {zh ? '自举' : 'Self'} {tr.iterationConfig.previewPort ?? 4319} · {tr.iterationConfig.completedIterations}/{tr.iterationConfig.maxIterations || '∞'}
                    </span>}
                    <Tag tone={tPhase[2]}>{tPhase[zh ? 0 : 1]}</Tag>
                  </div>
                  {tr.lastVisualQa && <details className="rf-qa-box" data-ok={tr.lastVisualQa.ok ? 'true' : 'false'}>
                    <summary>{tr.lastVisualQa.ok ? '✅' : '❌'} {zh ? '本任务线视觉回归' : 'Track visual QA'} · {timestamp(tr.lastVisualQa.at, lang)}</summary>
                    <Markdown text={tr.lastVisualQa.markdown} idPrefix={'qa-' + tr.lastVisualQa.runId} basePath={tr.lastVisualQa.cwd} />
                  </details>}
                  {tr.goal && tr.goal !== space.goal && (
                    <div className="rf-goal-md">
                      <Markdown text={tr.goal} idPrefix={`tr-goal-${tr.id}`} basePath={tr.cwd || space.cwd} sourceNode={tr.executor.deviceName} />
                    </div>
                  )}
                  {tr.cwd && tr.cwd !== space.cwd && <small title={tr.cwd}>{/[\\/]\.rharness-worktrees[\\/]/i.test(tr.cwd) ? '🌿 ' : '📁 '}{tr.cwd}</small>}

                  {(() => {
                    const execName = liveMemberName(tr.executor.sessionRef, tr.executor.name)
                    return <div className="rf-track-role-row" {...sessionCtxAttrs({ id: tr.executor.sessionRef, title: execName, nativeSessionId: tr.executor.nativeSessionId, runtime: tr.executor.runtime, url: tr.executor.nativeUrl, empty: false })}>
                      <div className="rf-track-role-info">
                        <span className="rf-badge">{zh ? '执行' : 'Exec'}</span>
                        <span className="rf-badge" data-rt={tr.executor.runtime}>{RUNTIME_LABELS[tr.executor.runtime]}</span>
                        <strong title={execName}>{execName}</strong>
                        <small>{tr.executor.deviceName}</small>
                      </div>
                      <Button size="sm" variant="outline" onClick={() => openChat(tr.executor.sessionRef)}>{zh ? '对话' : 'Chat'}</Button>
                    </div>
                  })()}

                  <div className="rf-track-auditors">
                    {!tr.auditors.length && <small>{zh ? '未绑定审计员（可在编辑任务线中添加 1 位或多位审计员）' : 'No auditor bound'}</small>}
                    {tr.auditors.map(aud => {
                      const liveB = bindingByPair.get(`${tr.executor.sessionRef}\0${aud.sessionRef}`)
                      const aPhase = liveB ? phases[liveB.phase] : undefined
                      const audName = liveMemberName(aud.sessionRef, aud.name)
                      return <div key={aud.sessionRef} className="rf-track-role-row" {...sessionCtxAttrs({ id: aud.sessionRef, title: audName, nativeSessionId: aud.nativeSessionId, runtime: aud.runtime, url: aud.nativeUrl, empty: false })}>
                        <div className="rf-track-role-info">
                          <span className="rf-badge">{zh ? '审计' : 'Audit'}</span>
                          <span className="rf-badge" data-rt={aud.runtime}>{RUNTIME_LABELS[aud.runtime]}</span>
                          <strong title={audName}>{audName}</strong>
                          {aud.focus && <span className="rf-badge">{aud.focus}</span>}
                          {aPhase && <Tag tone={aPhase[2]}>{aPhase[zh ? 0 : 1]}</Tag>}
                        </div>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRelease({ spaceId: space.id, track: tr, auditor: aud })}>{zh ? '解除审计' : 'Unbind'}</Button>
                        <Button size="sm" variant="outline" onClick={() => openChat(aud.sessionRef)}>{zh ? '对话' : 'Chat'}</Button>
                      </div>
                    })}
                  </div>

                  {tr.phase === 'asked' && tr.question && <div className="rf-decision rf-form">
                    <strong>{zh ? '本任务线待你拍板' : 'Decision needed for this track'}</strong>
                    <Markdown text={tr.question} idPrefix={`tr-q-${tr.id}`} />
                    <textarea rows={2} value={ansInput} onChange={e => setTrackAnswers(prev => ({ ...prev, [tr.id]: e.target.value }))} placeholder={zh ? '输入明确决定后继续验收' : 'Enter decision'} />
                    <Button size="sm" variant="primary" disabled={busy || !ansInput.trim()} onClick={async () => {
                      if (await runAction({ spaceId: space.id, action: 'answer', trackId: tr.id, ...(tr.questionAuditor ? { auditor: tr.questionAuditor } : {}), text: ansInput.trim() })) {
                        setTrackAnswers(prev => ({ ...prev, [tr.id]: '' }))
                      }
                    }}>{zh ? '提交决定' : 'Send decision'}</Button>
                  </div>}

                  <details open={tr.criteria.length > 0}>
                    <summary style={{ fontSize: 12, cursor: 'pointer', color: 'var(--accent)' }}>
                      {zh ? `任务线专属标准 (${tr.criteria.length})` : `Track criteria (${tr.criteria.length})`}
                    </summary>
                    <div className="rf-form" style={{ marginTop: 6, gap: 6 }}>
                      {tr.criteria.length > 0 && <ul className="rf-criteria">
                        {tr.criteria.map(c => <li key={c.id} data-status={c.status}>
                          <button type="button" onClick={() => {
                            const next = c.status === 'pending' ? 'met' : c.status === 'met' ? 'waived' : 'pending'
                            void runAction({ spaceId: space.id, action: 'update_track_criterion', trackId: tr.id, criterionId: c.id, status: next })
                          }}>{c.status === 'met' ? '✓' : c.status === 'waived' ? '⊘' : '○'}</button>
                          <div style={{ flex: 1 }}><span>{c.text}</span></div>
                          <button type="button" onClick={() => void runAction({ spaceId: space.id, action: 'remove_track_criterion', trackId: tr.id, criterionId: c.id })}>×</button>
                        </li>)}
                      </ul>}
                      <div className="rf-row">
                        <Input placeholder={zh ? '追加本线标准…' : 'Add track criterion…'} value={critInput}
                          onChange={e => setTrackCriteriaInputs(prev => ({ ...prev, [tr.id]: e.target.value }))} />
                        <Button size="sm" disabled={busy || !critInput.trim()} onClick={async () => {
                          if (await runAction({ spaceId: space.id, action: 'add_track_criterion', trackId: tr.id, text: critInput.trim() })) {
                            setTrackCriteriaInputs(prev => ({ ...prev, [tr.id]: '' }))
                          }
                        }}>{zh ? '加' : 'Add'}</Button>
                      </div>
                    </div>
                  </details>

                  <div className="rf-row" style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
                    <div className="rf-chips">
                      {(() => {
                        const execRunning = Boolean(resolveLiveSession(tr.executor.sessionRef)?.running)
                        return (
                          <Button
                            size="sm"
                            variant={tr.phase === 'approved' ? 'outline' : 'primary'}
                            disabled={busy || tr.phase === 'paused'}
                            title={execRunning
                              ? (zh ? '执行者运行中：抓取最新阶段汇报交由审计员抽检，发现问题立即 Steer 引导' : 'Checkpoint review while running')
                              : undefined}
                            onClick={() => void runAction({ spaceId: space.id, action: 'submit', trackId: tr.id })}
                          >
                            {execRunning ? (zh ? '🔍 阶段抽检' : '🔍 Checkpoint') : (zh ? '提交验收' : 'Submit')}
                          </Button>
                        )
                      })()}
                      <Button size="sm" variant={tr.phase === 'approved' ? 'primary' : 'outline'} disabled={busy} title={zh ? '预检并把该任务线 Worktree 分支安全合入 main、跑校验并发布到集群 4318' : 'Merge worktree branch to main & publish'}
                        onClick={() => setMergingTrack(tr)}>
                        🚀 {zh ? '合入并发布' : 'Merge & Publish'}
                      </Button>
                    </div>
                    <ActionMenu
                      label={zh ? '任务线操作' : 'Track actions'}
                      items={[
                        { label: space.leadRef === tr.executor.sessionRef ? (zh ? '取消总负责人' : 'Clear lead') : (zh ? '设为总负责人' : 'Make project lead'),
                          disabled: busy || sharedRoles.some(p => p.role === 'coordinator'),
                          onClick: () => void runAction({ spaceId: space.id, action: 'set_lead', ...(space.leadRef !== tr.executor.sessionRef ? { sessionRef: tr.executor.sessionRef } : {}) }) },
                        {
                          label: tr.phase === 'paused' ? (zh ? '恢复自动审计' : 'Resume auto-review') : (zh ? '暂停自动审计' : 'Pause auto-review'),
                          disabled: busy,
                          onClick: () => void runAction({ spaceId: space.id, action: tr.phase === 'paused' ? 'resume' : 'pause', trackId: tr.id }),
                        },
                        {
                          label: zh ? '⏹ 停止执行者' : '⏹ Stop executor',
                          disabled: busy,
                          onClick: () => void runAction({ spaceId: space.id, action: 'stop_executor', trackId: tr.id }),
                        },
                        {
                          label: (zh ? '运行预览回归 · ' : 'Preview QA · ') + (tr.iterationConfig?.previewPort ?? 4319),
                          disabled: busy || runningQa,
                          onClick: () => void runPreviewQa(tr.id),
                        },
                        {
                          label: zh ? '发送角色协议卡' : 'Send protocol card',
                          disabled: busy,
                          onClick: () => void runAction({ spaceId: space.id, action: 'inject_protocol', trackId: tr.id }),
                        },
                        ...(sharedRoles[0] ? [{
                          label: zh ? `请 ${sharedRoles[0].name} 诊断` : `Consult ${sharedRoles[0].name}`,
                          disabled: busy,
                          onClick: () => void runAction({ spaceId: space.id, action: 'consult_role', sessionRef: sharedRoles[0]!.sessionRef, trackId: tr.id }),
                        }] : []),
                        {
                          sep: true,
                          label: zh ? '编辑任务线' : 'Edit track',
                          disabled: busy,
                          onClick: () => setEditingTrack(tr),
                        },
                        {
                          label: zh ? '拆散任务线' : 'Split track',
                          disabled: busy,
                          onClick: () => setRelease({ spaceId: space.id, track: tr }),
                        },
                      ]}
                    />
                  </div>
                </div>
              })}
            </div>
          )}

          <div className="rf-events-box">
            <strong>{zh ? `协作动态 (${space.events.length})` : `Collaboration timeline (${space.events.length})`}</strong>
            <ol className="rf-log">
              {[...space.events].reverse().slice(0, 40).map(ev => <li key={ev.id}>
                <div className="rf-byline">
                  <strong>{ev.actor}</strong>
                  {ev.sourceRuntime && <span className="rf-badge" data-rt={ev.sourceRuntime}>{RUNTIME_LABELS[ev.sourceRuntime]}</span>}
                  <time>{timestamp(ev.at, lang)}</time>
                </div>
                {ev.kind === 'visual_qa' || ev.actor === '合入发布' || ev.kind === 'message_relayed' || /\[[^\]]+\]\([^)]+\)/.test(ev.text)
                  ? <div className="rf-goal-md"><Markdown text={ev.text} idPrefix={`ev-qa-${ev.id}`} basePath={space.cwd} /></div>
                  : <div>{ev.text}</div>}
              </li>)}
            </ol>
          </div>
        </div>

        <form ref={spaceMention.wrapRef} className="rf-compose" data-update-busy={busy || spaceUploading} onSubmit={async e => {
          e.preventDefault()
          if (!effectiveRelayTarget || (!relayText.trim() && !relayAttachments.length) || busy) return
          const payload = {
            spaceId: space.id,
            action: 'relay',
            target: effectiveRelayTarget,
            text: relayText.trim(),
            ...(relayRefs.length ? { references: relayRefs } : {}),
            ...(relayAttachments.length ? { attachments: relayAttachments.map(({ path, name, kind, deviceId, deviceName }) => ({ path, name, kind, ...(deviceId ? { deviceId } : {}), ...(deviceName ? { deviceName } : {}) })) } : {}),
          }
          if (await runAction(payload)) {
            setRelayText('')
            setRelayRefs([])
            setRelayAttachments([])
            spaceMention.closeAll()
          }
        }}>
          {spaceMention.open && (
            <MentionPopover
              sessions={spaceMention.candidates}
              attachedRefs={relayRefs}
              query={spaceMention.query}
              showSearch={spaceMention.buttonOpen}
              onQueryChange={spaceMention.setButtonQuery}
              activeIdx={spaceMention.activeIdx}
              setActiveIdx={spaceMention.setActiveIdx}
              onPick={spaceMention.pick}
              onInsertPath={spaceMention.insertPath}
              onOpenPicker={() => { spaceMention.closeAll(); setSpaceRefPickerOpen(true) }}
              onOpenResourcePicker={() => { spaceMention.closeAll(); setSpaceResPickerOpen(true) }}
              lang={lang}
              zh={zh}
            />
          )}
          <ReferenceChips
            refs={relayRefs}
            onInsertPath={spaceMention.insertPath}
            sessions={index.sessions}
            onRemove={ref => setRelayRefs(prev => prev.filter(r => r !== ref))}
            zh={zh}
          />
          <AttachmentChips
            attachments={relayAttachments}
            onRemove={path => setRelayAttachments(prev => prev.filter(a => a.path !== path))}
            zh={zh}
          />
          <textarea
            data-trace-input="space"
            ref={spaceMention.textareaRef}
            rows={1}
            placeholder={zh ? '发送协作消息，输入 @ 引用对话' : 'Send a message, type @ to reference a chat'}
            value={relayText}
            onChange={e => { setRelayText(e.target.value); spaceMention.syncInline(e.target.value, e.target.selectionStart) }}
            onClick={e => spaceMention.syncInline(e.currentTarget.value, e.currentTarget.selectionStart)}
            onPaste={async e => {
              const files = Array.from(e.clipboardData?.files ?? [])
              if (!files.length) return
              e.preventDefault()
              setSpaceUploading(true)
              try {
                const targetDev = tracks[0]?.executor.deviceId ?? index.localDeviceId
                const uploaded: ResourceAttachment[] = []
                for (const f of files) uploaded.push(await uploadResourceFile(f, { deviceId: targetDev }))
                setRelayAttachments(prev => [...prev, ...uploaded.filter(u => !prev.some(p => p.path === u.path))].slice(0, 12))
              } catch (err) {
                setQaNotice(errorText(err))
              } finally {
                setSpaceUploading(false)
              }
            }}
            onDragOver={e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault() }}
            onDrop={async e => {
              const files = Array.from(e.dataTransfer?.files ?? [])
              if (!files.length) return
              e.preventDefault()
              setSpaceUploading(true)
              try {
                const targetDev = tracks[0]?.executor.deviceId ?? index.localDeviceId
                const uploaded: ResourceAttachment[] = []
                for (const f of files) uploaded.push(await uploadResourceFile(f, { deviceId: targetDev }))
                setRelayAttachments(prev => [...prev, ...uploaded.filter(u => !prev.some(p => p.path === u.path))].slice(0, 12))
              } catch (err) {
                setQaNotice(errorText(err))
              } finally {
                setSpaceUploading(false)
              }
            }}
            onKeyUp={e => {
              if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
                spaceMention.syncInline(e.currentTarget.value, e.currentTarget.selectionStart)
              }
            }}
            onKeyDown={e => composerKeys.handle(e, spaceMention.handleKeyDown, setRelayText)}
          />
          <div className="rf-row">
            <SelectMenu
              ariaLabel="target"
              className="rf-space-target"
              direction="up"
              value={effectiveRelayTarget}
              options={relayTargetOptions}
              onChange={setRelayTarget}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="rf-mention-btn"
              aria-expanded={spaceRefPickerOpen}
              aria-label={zh ? '引用其他对话' : 'Reference conversation'}
              title={zh ? '引用对话或仅插入路径' : 'Reference a chat or insert just its path'}
              onClick={() => { spaceMention.closeAll(); setSpaceRefPickerOpen(v => !v) }}
            >
              <Icon name="mention" size={17} /><span>{zh ? '引用' : 'Reference'}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="rf-mention-btn"
              aria-expanded={spaceResPickerOpen}
              aria-label={zh ? '添加图片/视频/文件资源' : 'Attach media or files'}
              title={zh ? '从任意节点浏览缩略图或上传本机/手机图片视频' : 'Browse node files or upload from device'}
              disabled={spaceUploading}
              onClick={() => { spaceMention.closeAll(); setSpaceResPickerOpen(v => !v) }}
            >
              <Icon name="attachment" size={17} /><span>{spaceUploading ? (zh ? '上传中…' : 'Uploading…') : (zh ? '附件' : 'Files')}</span>
            </Button>
            {composerKeys.control}
            <div className="rf-actions">
              <Button type="submit" variant="primary" disabled={busy || !effectiveRelayTarget || spaceUploading || (!relayText.trim() && !relayAttachments.length)} aria-label={zh ? '发送协作消息' : 'Send'} icon={<Icon name="send" />}><span>{zh ? '发送协作消息' : 'Send'}</span></Button>
            </div>
          </div>
        </form>
      </>}
    </section>

    <aside className="rf-audit">
      <div className="rf-audit-head">
        <Button size="sm" variant="ghost" className="rf-back-btn" aria-label={zh ? '返回对话' : 'Back to chat'} icon={<Icon name="chevron-left" size={16} />} onClick={() => { setSidebarOpen(false); setSpacePane('chat') }} />
        <h2><Icon name="shield" />{zh ? '空间详情' : 'Space details'}</h2>
        <Button size="sm" variant="ghost" className="rf-audit-close" aria-label={zh ? '关闭侧栏' : 'Close panel'} icon={<Icon name="close" size={14} />} onClick={() => { setSidebarOpen(false); setSpacePane('chat') }} />
      </div>
      {!space ? <p>{zh ? '请选择空间' : 'Select a space'}</p> : <div className="rf-form">
        <SegmentedControl<'rules' | 'roles'>
          label={zh ? '空间侧栏面板' : 'Space drawer section'}
          value={drawerTab}
          onChange={setDrawerTab}
          options={[
            { value: 'rules', label: zh ? '约束与规则' : 'Rules' },
            { value: 'roles', label: zh ? '成员' : 'Members' },
          ]}
        />
        {drawerTab === 'rules' ? <>
          <div className="rf-card">
            <div className="rf-row">
              <small>{zh ? '空间总目标' : 'Space goal'}</small>
              <Button size="sm" onClick={() => group({ refs: [], edit: space })}>{zh ? '空间设置' : 'Space settings'}</Button>
            </div>
            <div className="rf-goal-md" style={{ marginTop: 4 }}>
              <Markdown text={space.goal} idPrefix={`sp-goal-${space.id}`} basePath={space.cwd} />
            </div>
          </div>
          <div>
            <strong style={{ fontSize: 13 }}>{zh ? '共享验收标准' : 'Shared criteria'}</strong>
            <ul className="rf-criteria" style={{ marginTop: 8 }}>
              {space.criteria.map(c => <li key={c.id} data-status={c.status}>
                <button type="button" title={zh ? '切换状态' : 'Cycle status'} onClick={() => {
                  const next = c.status === 'pending' ? 'met' : c.status === 'met' ? 'waived' : 'pending'
                  void runAction({ spaceId: space.id, action: 'update_criterion', criterionId: c.id, status: next })
                }}>{c.status === 'met' ? '✓' : c.status === 'waived' ? '⊘' : '○'}</button>
                <div style={{ flex: 1 }}>
                  <span>{c.text}</span>
                  <div><small>{c.source}</small></div>
                </div>
                <button type="button" onClick={() => void runAction({ spaceId: space.id, action: 'remove_criterion', criterionId: c.id })}>×</button>
              </li>)}
            </ul>
            <div className="rf-row" style={{ marginTop: 8 }}>
              <Input placeholder={zh ? '新增全局约束…' : 'Add global criterion…'} value={newCriterion} onChange={e => setNewCriterion(e.target.value)} />
              <Button size="sm" disabled={busy || !newCriterion.trim()} onClick={async () => {
                if (await runAction({ spaceId: space.id, action: 'add_criterion', text: newCriterion.trim() })) setNewCriterion('')
              }}>{zh ? '添加' : 'Add'}</Button>
            </div>
          </div>
          {simple ? <small>{zh ? '各对话沿用原有审计规则。打开原生对话即可调整。' : 'Manage audit rules in each native chat.'}</small> : <div className="rf-card">
            <div className="rf-row">
              <small>{zh ? '默认返工与熔断规则' : 'Default rework & stop rules'}</small>
              {!editingRules && <Button size="sm" variant="outline" onClick={openRulesEditor}>{zh ? '编辑规则' : 'Edit'}</Button>}
            </div>
            {!editingRules ? (
              <p style={{ color: 'var(--ink)', marginTop: 4 }}>
                {space.rules.autoReview ? `${zh ? '自动审计' : 'Auto review'} · ${formatReworkLimits(space.rules, zh)}` : (zh ? '仅手动验收' : 'Manual review')}
                {space.rules.stopCondition ? `（${space.rules.stopCondition}）` : ''}
              </p>
            ) : (
              <div className="rf-form" style={{ marginTop: 8 }}>
                <div className="rf-row"><strong>{zh ? '自动审计' : 'Auto review'}</strong><Switch label="auto" checked={spaceAuto} onChange={setSpaceAuto} /></div>
                <ReviewSettings value={spaceLimits} onChange={setSpaceLimits} index={index} zh={zh} excluded={space.participants.map(p => p.sessionRef)} />
                {spaceAuto && <ReworkLimitsEditor value={spaceLimits} onChange={setSpaceLimits} zh={zh} />}
                <div className="rf-row">
                  <Button size="sm" variant="primary" disabled={busy} onClick={async () => {
                    const ok = await runAction({
                      spaceId: space.id,
                      action: 'update_rules',
                      rules: {
                        autoReview: spaceAuto,
                        ...reviewSettings(spaceLimits),
                        maxReworks: spaceLimits.maxReworks,
                        unlimitedReworks: spaceLimits.unlimitedReworks,
                        maxDurationMinutes: spaceLimits.maxDurationMinutes,
                        maxNoProgressRounds: spaceLimits.maxNoProgressRounds,
                        checkpointEveryRounds: spaceLimits.checkpointEveryRounds,
                        checkpointEveryMinutes: spaceLimits.checkpointEveryMinutes,
                        stopCondition: spaceLimits.stopCondition.trim(),
                      },
                    })
                    if (ok) setEditingRules(false)
                  }}>{zh ? '保存规则' : 'Save'}</Button>
                  <Button size="sm" onClick={() => setEditingRules(false)}>{zh ? '取消' : 'Cancel'}</Button>
                </div>
              </div>
            )}
          </div>}
        </> : <>
          {tracks.map(t => <div key={t.id} className="rf-row">
            <Button size="sm" variant="ghost" onClick={() => openChat(t.executor.sessionRef)}>{t.name}</Button>
            {!!roleActions(t).length && <ActionMenu label={zh?'配置审计':'Configure review'} items={roleActions(t)} />}
            <Button size="sm" disabled={busy || sharedRoles.some(p => p.role === 'coordinator')} onClick={() => void runAction({
              spaceId: space.id, action: 'set_lead', ...(space.leadRef !== t.executor.sessionRef ? { sessionRef: t.executor.sessionRef } : {}),
            })}>{space.leadRef === t.executor.sessionRef ? (zh ? '取消总负责人' : 'Clear lead') : (zh ? '设为总负责人' : 'Make lead')}</Button>
          </div>)}
          {sharedRoles.map(p => {
            const consultLabel = ROLE_CONSULT_LABELS[p.role]
            return <div key={p.sessionRef} className="rf-participant" {...sessionCtxAttrs({ id: p.sessionRef, title: p.name, nativeSessionId: p.nativeSessionId, runtime: p.runtime, url: p.nativeUrl, empty: false })}>
              <div className="rf-participant-meta">
                <strong>{p.name}</strong>
                <div className="rf-chips">
                  <span className="rf-badge" data-rt={p.runtime}>{RUNTIME_LABELS[p.runtime]}</span>
                  <span className="rf-badge">{ROLE_LABELS[p.role][zh ? 0 : 1]}</span>
                  <small>{p.deviceName}</small>
                </div>
              </div>
              <div className="rf-actions">
                {consultLabel && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void runAction({ spaceId: space.id, action: 'consult_role', sessionRef: p.sessionRef })}>
                    {consultLabel[zh ? 0 : 1]}
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => openChat(p.sessionRef)}>{zh ? '对话' : 'Chat'}</Button>
                <Button size="sm" onClick={() => void runAction({ spaceId: space.id, action: 'remove_participant', sessionRef: p.sessionRef })}>×</Button>
              </div>
            </div>
          })}
          <Button size="sm" onClick={() => group({ refs: [], target: space.id })}>{zh ? '添加对话' : 'Add chats'}</Button>
        </>}
      </div>}
    </aside>

    <SessionPickerModal
      mode="multi"
      open={spaceRefPickerOpen}
      onClose={() => setSpaceRefPickerOpen(false)}
      sessions={index.sessions}
      devices={index.devices}
      values={relayRefs}
      maxSelect={MAX_ATTACHED_REFS}
      title={zh ? '引用对话或插入路径' : 'Reference chats or insert a path'}
      zh={zh}
      lang={lang}
      onConfirm={setRelayRefs}
      onInsertPath={spaceMention.insertPath}
    />
    <ResourcePickerModal
      open={spaceResPickerOpen}
      onClose={() => setSpaceResPickerOpen(false)}
      zh={zh}
      lang={lang}
      devices={index.devices}
      initialDeviceId={tracks[0]?.executor.deviceId ?? index.localDeviceId}
      initialPath={space?.cwd}
      selected={relayAttachments}
      multiple
      onConfirm={setRelayAttachments}
    />
    {pairing && !pairing.peer && <SessionPickerModal mode="single" open value="" sessions={candidates}
      devices={index.devices} lang={lang} zh={zh}
      title={pairing.asAuditor ? (zh?'选择执行者':'Choose executor') : (zh?'选择审计员':'Choose auditor')}
      onSelect={peer=>setPair({...pairing,peer})} onClose={()=>setPair(prev=>prev?.peer ? prev : null)} />}
    {pairing?.peer && <Modal open className="rf-dialog" title={zh?'建立审计任务线？':'Create review track?'} closeLabel={zh?'关闭':'Close'}
      onClose={()=>setPair(null)} footer={<>
        <Button disabled={busy} onClick={()=>setPair(null)}>{zh?'取消':'Cancel'}</Button>
        <Button variant="primary" disabled={busy || !candidates.some(s=>s.id===pairing.peer)} onClick={async ()=>{
          const refs=[pairing.track.executor.sessionRef,pairing.peer!]
          if (await runAction({spaceId:pairing.spaceId,trackId:pairing.track.id,action:'pair_sessions',
            sessionRefs:pairing.asAuditor ? refs.reverse() : refs})) setPair(null)
        }}>{zh?'建立并启用审计':'Enable review'}</Button>
      </>}>
      <p>{zh?'执行者 · ':'Executor · '}{pairing.asAuditor ? liveMemberName(pairing.peer,pairing.peer) : liveMemberName(pairing.track.executor.sessionRef,pairing.track.name)}</p>
      <p>{zh?'审计员 · ':'Auditor · '}{pairing.asAuditor ? liveMemberName(pairing.track.executor.sessionRef,pairing.track.name) : liveMemberName(pairing.peer,pairing.peer)}</p>
      <p>{zh?'两条对话都会留在这个组。审计会将任务要求和交付内容发送给审计员及其模型服务。'
        :'Both chats will belong to this group. Review shares requirements and deliveries with the auditor and its model provider.'}</p>
    </Modal>}
    {release && release.spaceId === space?.id && <Modal open className="rf-dialog"
      title={release.auditor ? (zh ? '解除审计？' : 'Unbind auditor?') : (zh ? '拆散任务线？' : 'Split track?')}
      closeLabel={zh ? '关闭' : 'Close'} onClose={() => setRelease(null)}
      footer={<><Button disabled={busy} onClick={() => setRelease(null)}>{zh ? '取消' : 'Cancel'}</Button>
        <Button variant="primary" disabled={busy} onClick={async () => {
          const {spaceId, track, auditor} = release
          const sessionRefs = [track.executor.sessionRef, ...(auditor ? [auditor] : track.auditors).map(a => a.sessionRef)]
          if (await runAction({ spaceId, trackId: track.id, sessionRefs, ...(auditor
            ? {action:'detach_auditor', auditor:auditor.sessionRef} : {action:'dissolve_track'}) })) setRelease(null)
        }}>{release.auditor ? (zh ? '确认解除' : 'Unbind') : (zh ? '确认拆散' : 'Split')}</Button></>}>
      <strong>{release.track.name}</strong>
      <p>{release.auditor
        ? (zh ? `「${liveMemberName(release.auditor.sessionRef, release.auditor.name)}」将不再审计这条任务线，其他审计关系不变。`
          : `${release.auditor.name} will stop reviewing this track. Other reviews are unaffected.`)
        : (zh ? '结束这条线的审计和自动迭代。执行者与审计员会作为普通对话在组内并排显示，仍参与其他任务线的成员保留原有关系。'
          : 'End reviews and automatic iterations. Chats stay side by side in the group. Other active tracks are preserved.')}</p>
      <p>{zh ? '保留原生对话、聊天记录及工作目录。正在运行的对话会继续。'
        : 'Chats, history and working directories are kept. Running turns continue.'}</p>
    </Modal>}
    {addingTrack && space && <TrackEditorModal index={index} space={space} zh={zh} close={() => setAddingTrack(false)} saved={() => { setAddingTrack(false); reload() }} reload={reload} onOpenAgents={openAgents} post={post} />}
    {editingTrack && space && <TrackEditorModal index={index} space={space} track={editingTrack} zh={zh} close={() => setEditingTrack(null)} saved={() => { setEditingTrack(null); reload() }} reload={reload} onOpenAgents={openAgents} post={post} />}
    {mergingTrack && space && <MergePublishModal space={space} track={mergingTrack} zh={zh} close={() => setMergingTrack(null)} done={reload} />}
  </div>
}

function AgentsAndRuntimesView({ index, lang, openChat, reload, post }: {
  index: NativeIndex
  lang: Lang
  openChat: (sessionRef: string) => void
  reload: () => void
  post: Post
}) {
  const zh = lang === 'zh'
  const [agentName, setAgentName] = useTextDraft('fed:agent-name')
  const [agentRole, setAgentRole] = usePersistedState<AgentRole>('fed:agent-role-v2', 'auditor')
  const [agentRef, setAgentRef] = usePersistedState<string>('fed:agent-ref', '')
  const [agentNotes, setAgentNotes] = useTextDraft('fed:agent-notes')
  const [mcpToken, setMcpToken] = useState('')
  const [cgptToken, setCgptToken] = useState('')
  const [cgptName, setCgptName] = useTextDraft('fed:cgpt-name')
  const [cgptAgentId, setCgptAgentId] = useTextDraft('fed:cgpt-agent-id')
  const [cgptKey, setCgptKey] = useTextDraft('fed:cgpt-key')
  const [notice, setNotice] = useState('')

  const revealMcp = async () => {
    try {
      const res = await standaloneFetch<{ url: string; token: string }>(api + 'mcp-config', 'GET')
      setMcpToken(res.token)
      setNotice(zh ? '已显示当前节点 MCP Bearer Token，请勿外泄。' : 'Revealed node MCP Bearer Token.')
    } catch (e) { setNotice(errorText(e)) }
  }

  const rotateMcp = async () => {
    try {
      const res = await standaloneFetch<{ token: string }>(api + 'mcp-rotate', 'POST', {})
      setMcpToken(res.token)
      setNotice(zh ? '已轮换 MCP Token，请同步更新外部 Agent 配置。' : 'Rotated MCP Token.')
      reload()
    } catch (e) { setNotice(errorText(e)) }
  }

  const mcpUrl = index.mcp?.url ?? 'http://127.0.0.1:4318/orchestrator/standalone/mcp'
  const mcpSnippet = JSON.stringify({
    mcpServers: {
      rharness: {
        url: mcpUrl,
        headers: { Authorization: `Bearer ${mcpToken || '<CLICK_REVEAL_TOKEN>'}` },
      },
    },
  }, null, 2)

  const bridges = (index.runtimes ?? []).filter(rt=>rt.desktopBridge && rt.desktopBridge.state !== 'unsupported')
  const labels = {
    missing: zh?'未安装':'Not installed', disabled:zh?'未启用':'Disabled', connected:zh?'桌面已连接':'Connected',
    waiting:zh?'等待客户端':'Waiting for app', conflict:zh?'配置冲突':'Conflict',
    offline:zh?'服务未运行':'Stopped', unsupported:zh?'不支持':'Unsupported',
  }
  return <div className="rf-agents-page">
    {notice && <div className="rf-banner" role="status">{notice}<Button size="sm" onClick={() => setNotice('')}>{zh ? '关闭' : 'Dismiss'}</Button></div>}

    {!!bridges.length && <section className="rf-section">
      <div className="rf-row">
        <h2>{zh?'桌面桥接':'Desktop bridges'}</h2>
        <Button size="sm" icon={<Icon name="refresh" />} onClick={reload}>{zh?'刷新状态':'Refresh'}</Button>
      </div>
      <div className="rf-bridge-list">{bridges.map(rt=>{
        const b=rt.desktopBridge!
        const codex=rt.runtime==='codex'
        const stale=!!rt.indexState
        const setup=b.state==='missing' || b.state==='disabled'
        const help=stale ? (zh?'节点离线或状态过期，请刷新后确认。':'Cached status. Check the device and refresh.')
          : b.state==='connected' && !rt.available ? (zh?'桌面已连接，平台会话列表不可用。请检查登录和 CLI。':'Desktop connected, but session listing is unavailable. Check sign-in and CLI.')
          : setup ? (zh?'在该电脑的项目目录授权启用。':'Enable in the project folder on this computer.')
          : b.state==='waiting' ? codex
            ? (zh?'桥接正在监听。任务结束后完全退出并重新打开 Codex。':'Listening. Fully quit and reopen Codex when idle.')
            : (zh?'请用同一用户在 Grok Build 窗口显示未归档对话。':'Show an unarchived Grok Build chat under the same user.')
          : b.state!=='connected' ? (zh?'请检查用户登录任务及桥接配置，勿覆盖已有连接。':'Check the logon task and settings. Preserve existing connections.')
          : codex ? (zh?'打开正在运行的原对话，核对本轮的插话和停止权限。':'Open a running chat to verify turn controls.')
          : (zh?'已匹配 '+b.visible+' 条可见对话':'Matched '+b.visible+' visible chats')
        return <div className="rf-bridge-item" key={rt.deviceId+rt.runtime}>
          <div className="rf-row"><strong>{codex?'Codex':'Grok Build'}</strong>
            <Tag tone={!stale && b.state==='connected'?'success':'neutral'}>{stale?(zh?'待刷新':'Stale'):labels[b.state]}</Tag>
          </div>
          <small>{rt.deviceName}</small><p>{help}</p>
          {!stale && setup && <code>node scripts/rteam.mjs setup --enable={codex?'codex':'grok'}</code>}
          {!stale && b.state==='connected' && !codex && <small>{[
            [zh?'发送':'Send',b.send], [zh?'插话':'Steer',b.steer], [zh?'停止':'Stop',b.cancel],
          ].map(([name,ok])=>name+(ok?' ✓':' —')).join(' · ')}</small>}
        </div>
      })}</div>
    </section>}
    <section className="rf-section">
      <div className="rf-row">
        <div>
          <h2><Icon name="session" />{zh ? '平台接入' : 'Native runtimes'}</h2>
          <p>{zh ? '下表为平台适配器的能力。原对话的可用操作取决于当前窗口和运行状态。' : 'Adapter capabilities. Desktop controls depend on the current window and turn.'}</p>
        </div>
        <Button size="sm" icon={<Icon name="refresh" />} onClick={reload}>{zh ? '重新探测' : 'Refresh'}</Button>
      </div>
      <div className="rf-table-wrap">
        <table className="rf-matrix">
          <thead>
            <tr>
              <th>{zh ? '设备' : 'Device'}</th>
              <th>{zh ? '平台' : 'Runtime'}</th>
              <th>{zh ? '状态' : 'Status'}</th>
              <th>{zh ? '会话数' : 'Chats'}</th>
              <th>{zh ? '历史' : 'History'}</th>
              <th>{zh ? '实时' : 'Live'}</th>
              <th>{zh ? '发送' : 'Send'}</th>
              <th>{zh ? '中途引导' : 'Steer'}</th>
              <th>{zh ? '停止' : 'Stop'}</th>
              <th>{zh ? '官方打开' : 'Native'}</th>
              <th>{zh ? '并发控制' : 'Co-op'}</th>
              <th>{zh ? '说明' : 'Detail'}</th>
            </tr>
          </thead>
          <tbody>
            {(index.runtimes ?? []).map(rt => <tr key={`${rt.deviceId}:${rt.runtime}`}>
              <td>{rt.deviceName}</td>
              <td><span className="rf-badge" data-rt={rt.runtime}>{rt.label}</span></td>
              <td><Tag tone={rt.available ? 'success' : 'neutral'}>{rt.available ? (zh ? '已连接' : 'Online') : (zh ? '未连接' : 'Offline')}</Tag></td>
              <td>{rt.indexState && !rt.sessionCount ? '—' : rt.sessionCount}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.history ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.streaming ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.send ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.steer ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.cancel ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.nativeOpen ? '✓' : '—'}</td>
              <td>{rt.available && !rt.indexState && rt.capabilities.concurrentControl ? '✓' : '—'}</td>
              <td><small>{rt.detail || '—'}</small></td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </section>

    <section className="rf-section">
      <h2><Icon name="user" />{zh ? '持久智能体身份' : 'Persistent Agent Identities'}</h2>
      <p>{zh ? '可以为常用对话设置固定名称和默认职责。直接分组无需登记。' : 'Optionally name frequently used chats. No registration is needed to group chats.'}</p>
      <div className="rf-agent-cards">
        {(index.agents ?? []).map(ag => <div key={ag.id} className="rf-card rf-form" {...sessionCtxAttrs({ id: ag.sessionRef, title: ag.name, nativeSessionId: ag.nativeSessionId, runtime: ag.runtime, url: ag.nativeUrl, cwd: ag.cwd, empty: false })}>
          <div className="rf-row">
            <strong>{ag.name}</strong>
            <span className="rf-badge" data-rt={ag.runtime}>{RUNTIME_LABELS[ag.runtime]}</span>
          </div>
          <small>{[ROLE_LABELS[ag.role][zh ? 0 : 1], ag.deviceName, ag.model].filter(Boolean).join(' · ')}</small>
          {ag.cwd && <small>{ag.cwd}</small>}
          {ag.notes && <p>{ag.notes}</p>}
          <div className="rf-row">
            <Button size="sm" variant="outline" onClick={() => openChat(ag.sessionRef)}>{zh ? '查看对话' : 'Open chat'}</Button>
            {ag.nativeUrl && /^https?:\/\//i.test(ag.nativeUrl) && <a href={ag.nativeUrl} target="_blank" rel="noopener noreferrer">{zh ? '官方打开 ↗' : 'Native ↗'}</a>}
            <Button size="sm" onClick={() => void post('agent-delete', { id: ag.id })}>{zh ? '移除' : 'Delete'}</Button>
          </div>
        </div>)}
      </div>
      <form className="rf-form" onSubmit={async e => {
        e.preventDefault()
        if (!agentName.trim() || !agentRef) return
        if (await post('agent-upsert', { name: agentName.trim(), role: agentRole, sessionRef: agentRef, notes: agentNotes.trim() || undefined })) {
          setAgentName(''); setAgentRef(''); setAgentNotes('')
        }
      }}>
        <div className="rf-row" style={{ flexWrap: 'wrap' }}>
          <Input placeholder={zh ? '智能体名称（如：技术总监）' : 'Agent name'} value={agentName} onChange={e => setAgentName(e.target.value)} />
          <SelectMenu
            ariaLabel={zh ? '智能体角色' : 'Agent role'}
            value={agentRole}
            options={(['executor', 'auditor', 'coordinator'] as AgentRole[]).map(r => ({ value: r, label: ROLE_LABELS[r][zh ? 0 : 1] }))}
            onChange={v => setAgentRole(v as AgentRole)}
          />
          <SessionPickerField
            ariaLabel="agent-bind-session"
            sessions={index.sessions}
            devices={index.devices}
            value={agentRef}
            onChange={setAgentRef}
            placeholder={zh ? '绑定原生会话…' : 'Bind native session…'}
            modalTitle={zh ? '选择要绑定的原生会话' : 'Select native session to bind'}
            allowEmpty
            zh={zh}
            lang={lang}
          />
          <Button type="submit" variant="primary" disabled={!agentName.trim() || !agentRef}>{zh ? '登记身份' : 'Save agent'}</Button>
        </div>
        <Input placeholder={zh ? '备注或职责说明（可选）' : 'Notes (optional)'} value={agentNotes} onChange={e => setAgentNotes(e.target.value)} />
      </form>
    </section>

    <section className="rf-section">
      <div className="rf-row">
        <div>
          <h2><Icon name="settings" />{zh ? 'RHarness MCP Server（Agent 双向主动协作）' : 'RHarness MCP Server'}</h2>
          <p>{zh ? '连接后，原生 Agent 可以发现组内成员、定向沟通、查询进展和提交验收。历史读取需在各空间的设置中单独开启。' : 'Discover members, send direct messages, check progress and submit reviews. Chat history requires opt-in per space.'}</p>
        </div>
        <div className="rf-actions">
          <Button size="sm" variant="outline" onClick={() => void revealMcp()}>{zh ? '显示 Token' : 'Reveal token'}</Button>
          <Button size="sm" onClick={() => void rotateMcp()}>{zh ? '轮换 Token' : 'Rotate token'}</Button>
        </div>
      </div>
      <div className="rf-chips">
        {['rh_get_task', 'rh_get_requirements', 'rh_get_participants', 'rh_read_session', 'rh_get_progress', 'rh_send_message', 'rh_read_messages', 'rh_request_help', 'rh_ask_user', 'rh_submit_delivery', 'rh_get_evidence', 'rh_update_criteria', 'rh_request_rework', 'rh_submit_verdict', 'rh_verify_preview', 'rh_manage_backlog']
          .map(tool => <span key={tool} className="rf-badge">{tool}</span>)}
      </div>
      <pre className="rf-code">{mcpSnippet}</pre>
      <small>{zh ? 'Stdio 桥接命令（适用于 Antigravity / Claude / Codex）：' : 'Stdio bridge command:'} <code>node lib/cli.js mcp --url {mcpUrl.replace('/orchestrator/standalone/mcp', '')}</code></small>
    </section>

    <section className="rf-section">
      <h2><Icon name="message" />{zh ? 'ChatGPT Workspace Agents（官方接口）' : 'ChatGPT Workspace Agents'}</h2>
      <p>{zh ? '接入官方 Workspace Agents API（POST /v1/workspace_agents/{id}/trigger），触发后保留官方 conversation_url 供一键直达；不以普通 API 冒充个人网页聊天。' : 'Connect official ChatGPT Workspace Agents API. Never fakes personal web chats with raw API completions.'}</p>
      <div className="rf-row" style={{ flexWrap: 'wrap' }}>
        <Input type="password" placeholder={zh ? 'Workspace API Token（或设置 RHARNESS_CHATGPT_WORKSPACE_TOKEN）' : 'Workspace API Token'} value={cgptToken} onChange={e => setCgptToken(e.target.value)} />
        <Button size="sm" variant="outline" onClick={async () => {
          if (await post('chatgpt', { action: 'configure', apiToken: cgptToken })) { setCgptToken(''); setNotice(zh ? '已保存 ChatGPT Workspace Token' : 'Saved token') }
        }}>{zh ? '保存 Token' : 'Save token'}</Button>
        <Tag tone={index.chatgpt?.configured ? 'success' : 'neutral'}>{index.chatgpt?.configured ? (zh ? '已配置 Token' : 'Configured') : (zh ? '未配置 Token' : 'No token')}</Tag>
      </div>
      <div className="rf-row" style={{ flexWrap: 'wrap' }}>
        <Input placeholder={zh ? '代理名称（如：ChatGPT 审计总监）' : 'Agent name'} value={cgptName} onChange={e => setCgptName(e.target.value)} />
        <Input placeholder="Workspace Agent ID" value={cgptAgentId} onChange={e => setCgptAgentId(e.target.value)} />
        <Input placeholder={zh ? 'conversation_key（可选）' : 'conversation_key (optional)'} value={cgptKey} onChange={e => setCgptKey(e.target.value)} />
        <Button size="sm" variant="primary" disabled={!cgptName.trim() || !cgptAgentId.trim()} onClick={async () => {
          if (await post('chatgpt', { action: 'register', name: cgptName.trim(), workspaceAgentId: cgptAgentId.trim(), conversationKey: cgptKey.trim() || undefined })) {
            setCgptName(''); setCgptAgentId(''); setCgptKey('')
          }
        }}>{zh ? '关联代理' : 'Add agent'}</Button>
      </div>
      {!!index.chatgpt?.agents.length && <div className="rf-agent-cards">
        {index.chatgpt.agents.map(a => <div key={a.id} className="rf-card rf-row">
          <div>
            <strong>{a.name}</strong>
            <div><small>{a.workspaceAgentId} · {a.conversationKey}</small></div>
          </div>
          <div className="rf-actions">
            {a.conversationUrl && <a href={a.conversationUrl} target="_blank" rel="noopener noreferrer">{zh ? 'ChatGPT ↗' : 'Open ↗'}</a>}
            <Button size="sm" onClick={() => void post('chatgpt', { action: 'remove', id: a.id })}>{zh ? '移除' : 'Remove'}</Button>
          </div>
        </div>)}
      </div>}
    </section>
  </div>
}

export type FederationMemory = { promptCache?: PromptCache; id?: string; paused?: boolean; drafts?: Map<string, string>; section?: Section; spaceId?: string }
export function FederationView({ lang, memory, onClientSettings, navHost }: { lang: Lang; navHost?: HTMLElement | null; memory?: FederationMemory; onClientSettings?: () => void }) {
  const zh = lang === 'zh'
  const persisted = useRef<PersistedFederationNav>(readPersistedNav()).current
  const [route] = useState(federationRoute)
  const [section, setSection] = useState<Section>(route.section ?? memory?.section ?? persisted.section ?? 'chats')
  // A bare #federation is an explicit list route. Its empty id must win over
  // another tab's saved selection and over the previously opened chat.
  const [id, setId] = useState(route.id ?? memory?.id ?? (persisted.pane === 'sessions' ? '' : persisted.id ?? ''))
  const [spaceId, setSpaceId] = useState(route.spaceId || memory?.spaceId || persisted.spaceId || '')
  const composerKeys = useComposerKeys(zh)
  const [searchScope, setSearchScope] = useState<'metadata' | 'project' | 'content'>(persisted.searchScope ?? 'metadata')
  const [contentHits, setContentHits] = useState<Map<string, string>>()
  const [searchBusy, setSearchBusy] = useState(false)
  const [skipped, setSkipped] = useState(0)
  const searchRequest = useRef<AbortController | null>(null)
  const [query, setQuery] = useState(persisted.query ?? '')
  const [showFilters, setShowFilters] = useState(false)
  const [showIndexStatus, setShowIndexStatus] = useState(false)
  const [sortBy, setSortBy] = usePersistedState<SessionSort>('fed:session-sort', 'default')
  const sortOptions = sessionSortOptions(zh, true)
  const sort = sortOptions.find(item => item.value === sortBy) ?? sortOptions[0]!
  const [deviceFilter, setDeviceFilter] = useState(persisted.deviceFilter ?? '')
  const [runtimeFilter, setRuntimeFilter] = useState(persisted.runtimeFilter ?? '')
  const [auditOpen, setAuditOpen] = useState(route.pane === 'audit' || (persisted.auditOpen ?? false))
  const [spaceSidebarOpen, setSpaceSidebarOpen] = useState(persisted.spaceSidebarOpen ?? false)
  const [sessionsOpen, setSessionsOpen] = useState(!id || (persisted.sessionsOpen ?? true))
  const [pane, setPane] = useState<Pane>(!id ? 'sessions' : (route.pane ?? persisted.pane) === 'audit' ? 'audit' : 'chat')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [matchCursor, setMatchCursor] = useState(0)
  const [searchJumpTick, setSearchJumpTick] = useState(0)
  const historyFeed = useRef<HTMLDivElement>(null)
  const [navSeq, setNavSeq] = useState<number | null>(null)
  const navOpen = navSeq !== null
  const [promptCache] = useState(() => memory?.promptCache ?? new PromptCache())
  const [resourceSession, setResourceSession] = useState('')
  const [jumpSignal, setJumpSignal] = useState<{ seq: number; tick: number; action?: 'top' | 'latest' }>({ seq: 0, tick: 0 })
  const navRef = useRef<HTMLDivElement>(null)
  const [creating, setCreating] = useState(false)
  const [groupDraft, setGroupDraft] = useState<GroupDraft>()
  const [advancedSpace, setAdvancedSpace] = useState(false)
  const [createIn, setCreateIn] = useState('')
  const [selection, setSelection] = useState<string[] | null>(null)
  useEffect(() => {
    const onGroup = (e: Event) => {
      const { sessionRef } = (e as CustomEvent<{ sessionRef: string }>).detail
      if (!sessionRef) return
      setGroupDraft({ refs: selection?.includes(sessionRef) ? selection : [sessionRef] })
    }
    window.addEventListener('rharness:group-session', onGroup)
    return () => window.removeEventListener('rharness:group-session', onGroup)
  }, [selection])
  const [chatRefPickerOpen, setChatRefPickerOpen] = useState(false)
  const [chatResPickerOpen, setChatResPickerOpen] = useState(false)
  const [chatUploading, setChatUploading] = useState(false)
  const [sessionControlBusy, setSessionControlBusy] = useState(false)
  const [confirmDisableTeam, setConfirmDisableTeam] = useState(false)
  const [renaming, setRenaming] = useState<{ sessionRef: string; title: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [refresh, setRefresh] = useState(0), [paused, setPaused] = useState(memory?.paused ?? false)
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  const [drafts, setDrafts] = useState<Map<string, string>>(() => {
    if (memory?.drafts && memory.drafts.size > 0) return memory.drafts
    const saved = readPersistedState<Record<string, string>>('fed:chat-drafts-v1')
    return saved && typeof saved === 'object' ? new Map(Object.entries(saved)) : new Map<string, string>()
  })
  const [chatRefsById, setChatRefsById] = usePersistedState<Record<string, string[]>>('fed:chat-refs-v1', {})
  const [chatAttachmentsById, setChatAttachmentsById] = usePersistedState<Record<string, ResourceAttachment[]>>('fed:chat-attachments-v1', {})
  const [chatModesById, setChatModesById] = usePersistedState<Record<string, Mode>>('fed:chat-modes-v1', {})
  useEffect(() => {
    if (memory) Object.assign(memory, { promptCache, id, paused, drafts, section, spaceId })
    writePersistedNav({ section, id, spaceId, pane, query: searchScope === 'content' ? '' : query, searchScope, deviceFilter, runtimeFilter, auditOpen, spaceSidebarOpen, sessionsOpen })
    const nonEmpty: Array<[string, string]> = []
    for (const [k, v] of drafts.entries()) {
      if (v) nonEmpty.push([k, v])
    }
    const trimmed = nonEmpty.slice(-50)
    writePersistedState('fed:chat-drafts-v1', trimmed.length ? Object.fromEntries(trimmed) : undefined)
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      const nextHash = section === 'agents'
        ? '#agents'
        : section === 'spaces'
          ? (spaceId ? `#spaces?space=${encodeURIComponent(spaceId)}` : '#spaces')
          : (id && pane !== 'sessions' ? `#federation?session=${encodeURIComponent(id)}${pane === 'audit' ? '&pane=audit' : ''}` : '#federation')
      if (window.location.hash !== nextHash) {
        try { window.history.replaceState(window.history.state, '', nextHash) } catch {}
      }
    }
  }, [memory, id, paused, drafts, section, spaceId, pane, query, searchScope, deviceFilter, runtimeFilter, auditOpen, spaceSidebarOpen, sessionsOpen])
  useEffect(() => {
    if (!navOpen) return
    const dismiss = (e: PointerEvent) => {
      if (!navRef.current?.contains(e.target as Node)) setNavSeq(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavSeq(null)
    }
    document.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [navOpen])
  const deleteEmptyRef = useRef<(targetRef: string) => Promise<void>>(async () => {})
  useEffect(() => {
    const onDeleteEmptyEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionRef?: string }>).detail
      if (!detail?.sessionRef) return
      void deleteEmptyRef.current(detail.sessionRef)
    }
    window.addEventListener('rharness:delete-empty-session', onDeleteEmptyEvent)
    return () => window.removeEventListener('rharness:delete-empty-session', onDeleteEmptyEvent)
  }, [])
  useEffect(() => {
    const onRenameEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionRef?: string; title?: string }>).detail
      if (!detail?.sessionRef) return
      setRenaming({ sessionRef: detail.sessionRef, title: detail.title ?? '' })
      setRenameDraft(detail.title ?? '')
    }
    window.addEventListener('rharness:rename-session', onRenameEvent)
    return () => window.removeEventListener('rharness:rename-session', onRenameEvent)
  }, [])
  const backToList = () => {
    setSection('chats'); setId(''); setPane('sessions'); setSessionsOpen(true)
    setAuditOpen(false); setSearchOpen(false); setNavSeq(null); setFailure('')
  }
  useBackAction(navOpen || searchOpen, 40, () => navOpen ? setNavSeq(null) : setSearchOpen(false))
  useBackAction(section === 'chats' && pane !== 'sessions' && (pane === 'audit' || auditOpen), 30, () => {
    setAuditOpen(false)
    setPane('chat')
  })
  useBackAction(section !== 'chats' || pane !== 'sessions', 20, backToList)
  useEffect(() => {
    const onHash = () => {
      const next = federationRoute()
      if (!next.section) return
      if (next.pane === 'sessions') return backToList()
      setSection(next.section); setFailure('')
      if (next.spaceId) setSpaceId(next.spaceId)
      if (next.id) {
        setId(next.id); setPane(next.pane ?? 'chat')
        if (next.pane === 'audit') setAuditOpen(true)
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const mode: Mode = chatModesById[id] ?? 'steer'
  const setMode = (next: Mode) => {
    if (!id) return
    setChatModesById(prev => ({ ...prev, [id]: next }))
  }

  const { data: index, error: indexError, stale: indexStale } = useSnapshot<NativeIndex>('index', refresh, paused)
  const { data: view, error: viewError, stale: viewStale } = useSnapshot<NativeView>(section === 'chats' && id && !index?.pairing ? `view?id=${encodeURIComponent(id)}` : '', refresh, paused)

  const navMeta = usePromptDirectory(promptCache, view, navOpen, viewStale, zh)
  useEffect(() => { if (index?.pairing) promptCache.clear() }, [index?.pairing, promptCache])
  const sessions = useMemo(() => {
    const map = new Map<string, NativeSession>()
    for (const s of index?.sessions ?? []) if (!map.has(s.id)) map.set(s.id, s)
    return [...map.values()]
  }, [index?.sessions])
  const tree = useMemo(() => buildSessionGroups(index?.spaces ?? [], sessions), [index?.spaces, sessions])
  const draft = drafts.get(id) ?? ''
  const chatRefs = chatRefsById[id] ?? []
  const setChatRefs = (next: string[]) => {
    setChatRefsById(prev => {
      const copy = { ...prev }
      if (next.length) copy[id] = next
      else delete copy[id]
      return copy
    })
  }
  const chatAttachments = chatAttachmentsById[id] ?? []
  const setChatAttachments = (next: ResourceAttachment[]) => {
    setChatAttachmentsById(prev => {
      const copy = { ...prev }
      if (next.length) copy[id] = next
      else delete copy[id]
      return copy
    })
  }
  useEffect(() => {
    setContentHits(undefined); setSearchBusy(false); setSkipped(0)
    return () => { searchRequest.current?.abort(); searchRequest.current = null }
  }, [query, searchScope, deviceFilter, runtimeFilter, paused])
  const inScope = (s: NativeSession) => (!deviceFilter || s.deviceId === deviceFilter) &&
    (!runtimeFilter || (s.runtime ?? 'dsh') === runtimeFilter)
  const term = query.trim().toLowerCase()
  const projectNames = new Map<string, string[]>()
  if (term && searchScope !== 'content') {
    for (const {space, rows} of tree.groups) {
      for (const row of rows) for (const s of [row.session, ...row.auditors]) {
        projectNames.set(s.id, [...(projectNames.get(s.id) ?? []), space.name, space.cwd ?? ''])
      }
    }
  }
  const matches = (s: NativeSession) => {
    if (!inScope(s)) return false
    if (!term) return true
    if (searchScope === 'content') return !!contentHits?.has(s.id)
    const fields = [s.cwd, ...(projectNames.get(s.id) ?? [])]
    if (searchScope === 'metadata') fields.push(s.title, s.id, s.model, s.deviceName, s.runtime)
    return fields.some(field => field?.toLowerCase().replaceAll('\\', '/').includes(term.replaceAll('\\', '/')))
  }
  const searchContent = async () => {
    if (!term || paused || searchBusy || searchScope !== 'content') return
    searchRequest.current?.abort()
    const request = new AbortController()
    searchRequest.current = request
    setSearchBusy(true); setContentHits(new Map()); setSkipped(0)
    const groups = new Map<string, string[]>()
    for (const session of sessions.filter(inScope)) {
      const key = session.deviceId ?? ''
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(session.id)
    }
    await Promise.all([...groups.values()].map(async group => {
      for (let i = 0; i < group.length && !request.signal.aborted; i += 512) {
        const ids = group.slice(i, i + 512)
        try {
          const result = await standaloneFetch<{ hits: {id: string; snippet: string}[]; skipped: number }>(
            api + 'search', 'POST', {ids, query: query.trim()}, AbortSignal.any([request.signal, AbortSignal.timeout(35_000)]))
          if (request.signal.aborted) return
          const entries = result.hits.filter(hit => ids.includes(hit.id)).map(hit => [hit.id, hit.snippet] as const)
          setContentHits(prev => new Map([...(prev ?? []), ...entries]))
          setSkipped(n => n + result.skipped)
        } catch {
          if (!request.signal.aborted) setSkipped(n => n + ids.length)
        }
      }
    }))
    if (!request.signal.aborted) setSearchBusy(false)
  }
  const visible = sessions.filter(matches)
  const filtering = Boolean(term || deviceFilter || runtimeFilter)
  const incomplete = index?.runtimes?.filter(r => r.indexState && r.indexState !== 'loading' &&
    (!deviceFilter || r.deviceId === deviceFilter) && (!runtimeFilter || r.runtime === runtimeFilter)) ?? []
  const indexNotice = paused ? (zh ? '部分列表未更新，已暂停同步' : 'Sync paused for some lists')
    : (zh ? '部分列表未更新，正在重试' : 'Some lists are out of date. Retrying')
  const active = view ?? sessions.find(s => s.id === id)
  const activeRuntime = (active?.runtime ?? 'dsh') as RuntimeId
  const activeDeviceId = active?.deviceId ?? index?.localDeviceId ?? ''
  const hasModelMeta = Boolean(active?.model || view?.provider || active?.capabilities?.create)
  const modelsQuery = section === 'chats' && id && !index?.pairing && activeRuntime !== 'chatgpt' && !active?.grokDesktop && (hasModelMeta || activeRuntime === 'cursor')
    ? `models?${new URLSearchParams({ ...(activeDeviceId ? { deviceId: activeDeviceId } : {}), runtime: activeRuntime }).toString()}`
    : ''
  const [modelRetry, setModelRetry] = useState(0)
  const { data: runtimeModels, error: modelsError, stale: modelsStale } = useSnapshot<Models>(modelsQuery, modelRetry, paused)
  const availableModels = runtimeModels?.models ?? []
  const currentModelEntry = availableModels.find(m =>
    m.id === active?.model && (!view?.provider || m.provider === view.provider),
  ) ?? availableModels.find(m => m.id === active?.model) ?? (activeRuntime === 'cursor'
    ? availableModels.find(m => m.id.toLowerCase() === active?.model?.toLowerCase() || m.name === active?.model)
    : undefined)
  const currentModelKey = currentModelEntry
    ? `${currentModelEntry.provider}\0${currentModelEntry.id}`
    : (active?.model ? `${view?.provider ?? ''}\0${active.model}` : '')
  const modelOptions: SelectMenuOption[] = (() => {
    const opts: SelectMenuOption[] = []
    const multiProvider = new Set(availableModels.map(m => m.provider)).size > 1
    if (!active?.model && availableModels.length) opts.push({value: '', label: zh ? '平台未返回模型' : 'Model unavailable'})
    if (active?.model && !currentModelEntry) {
      opts.push({ value: currentModelKey, label: active.model })
    }
    if (activeRuntime === 'cursor' && !availableModels.length) {
      const loading = modelsStale && !modelsError
      opts.push({ value: 'retry', label: loading ? (zh ? '读取模型中…' : 'Loading models…') : (zh ? '重新读取模型' : 'Retry models') })
    }
    for (const m of availableModels) {
      opts.push({
        value: `${m.provider}\0${m.id}`,
        label: multiProvider ? `${m.name || m.id} (${m.provider})` : (m.name || m.id),
      })
    }
    return opts
  })()
  const currentEffort = view?.effort || currentModelEntry?.defaultEffort || ''
  const efforts = [...new Set([...(currentModelEntry?.efforts ?? []), ...(currentEffort ? [currentEffort] : [])])]
  const effortOptions: SelectMenuOption[] = efforts.length
    ? [
        { value: '', label: currentModelEntry?.defaultEffort ? (zh ? '跟随模型 · ' : 'Model · ') + currentModelEntry.defaultEffort
          : (zh ? '平台未返回推理等级' : 'Effort unavailable') },
        ...efforts.map(eff => ({ value: eff, label: eff })),
      ]
    : []
  const runSessionControl = async (endpoint: string, body: object) => {
    if (!id || sessionControlBusy) return false
    setSessionControlBusy(true); setFailure('')
    try {
      await standaloneFetch(api + endpoint, 'POST', body, AbortSignal.timeout(30000))
      reload()
      return true
    } catch (e) { setFailure(errorText(e)); return false }
    finally { setSessionControlBusy(false) }
  }
  const url = active?.url || (active?.runtime === 'dsh' || !active?.runtime ? index?.url : undefined)
  const error = indexError || viewError
  const disabled = busy || paused || !!error || !view || viewStale || indexStale
  const reload = () => setRefresh(n => n + 1)
  const open = (next: string) => {
    setId(next); setSection('chats'); setPane('chat'); setFailure('')
    setResourceSession('')
    setJumpSignal({seq:0,tick:0}); setSearchJumpTick(0)
    setSearchOpen(false); setSearchText(''); setMatchCursor(0); setNavSeq(null)
  }
  const openSpace = (nextSpaceId: string) => { setSpaceId(nextSpaceId); setSection('spaces'); setFailure('') }
  const setDraft = (text: string) => setDrafts(old => {
    const next = new Map(old)
    if (text) next.set(id, text)
    else next.delete(id)
    return next
  })
  const openRename = (sessionRef: string, currentTitle: string) => {
    setRenaming({ sessionRef, title: currentTitle })
    setRenameDraft(currentTitle)
  }
  const submitRename = async (nextTitle: string) => {
    if (!renaming || renameBusy) return
    setRenameBusy(true); setFailure('')
    try {
      await standaloneFetch(api + 'rename', 'POST', { id: renaming.sessionRef, title: nextTitle.trim() }, AbortSignal.timeout(30000))
      setRenaming(null)
      setRenameDraft('')
      reload()
    } catch (e) { setFailure(errorText(e)) }
    finally { setRenameBusy(false) }
  }
  const isActiveEmpty = Boolean(view && view.id === id && !view.running && view.messages.length === 0 && !view.live.trim())
  const deleteEmptySession = async (targetRef: string) => {
    if (!targetRef || busy) return
    setBusy(true); setFailure('')
    try {
      await standaloneFetch(api + 'delete-empty', 'POST', { id: targetRef }, AbortSignal.timeout(30000))
      setDrafts(old => {
        if (!old.has(targetRef)) return old
        const next = new Map(old)
        next.delete(targetRef)
        return next
      })
      setChatRefsById(prev => {
        if (!(targetRef in prev)) return prev
        const next = { ...prev }
        delete next[targetRef]
        return next
      })
      setChatModesById(prev => {
        if (!(targetRef in prev)) return prev
        const next = { ...prev }
        delete next[targetRef]
        return next
      })
      if (targetRef === id) {
        setId('')
        setPane('sessions')
        setSearchOpen(false)
        setSearchText('')
        setNavSeq(null)
      }
      reload()
    } catch (e) { setFailure(errorText(e)) }
    finally { setBusy(false) }
  }
  deleteEmptyRef.current = deleteEmptySession
  const goalEditor = view && (view.id === id || view.aliases?.includes(id)) &&
    (view.goalEditSupported || view.capabilities?.send !== false) &&
    <SessionGoalEditor key={'goal:' + id} goal={view.goal} native={!!view.goalEditSupported} zh={zh}
      busy={sessionControlBusy} disabled={disabled} failure={failure}
      apply={edit => runSessionControl('set-goal', { id, edit })}
      compose={text => setDraft([draft, text].filter(Boolean).join('\n\n'))} />
  const chatMention = useMentionComposer({
    sessions,
    excludeId: id,
    text: draft,
    setText: setDraft,
    attachedRefs: chatRefs,
    setAttachedRefs: setChatRefs,
  })

  // Retry only an explicit pre-send writer conflict, never an ambiguous timeout.
  const [writerWait, setWriterWait] = useState<{requestId:string; key:string; until:number; idleOnly?:boolean} | null>(null)
  const isWriterConflict = (msg: string) => msg.includes('Codex 原对话正由其他客户端占用') || msg.includes('Codex 暂未释放原对话的写入权')
  const writerBlocked = activeRuntime === 'codex' && isWriterConflict(failure)
  const draftKey = JSON.stringify([id, draft, chatRefs, chatAttachments, mode])
  const nativeAttempt = useRef<{ key: string; requestId: string } | null>(null)
  const [nativeSettingsKey, setNativeSettingsKey] = useState('')
  const [accepted, setAccepted] = useState<{session: string; id: string; requestId: string; preview: string}>()
  const queued = view?.codexQueue ?? []
  // Bridge the short gap between a confirmed API receipt and the next native snapshot.
  const awaitingSnapshot = accepted?.session === id && (viewStale || !view?.codexQueue) &&
    !queued.some(item => item.id === accepted.id) && !view?.messages.some(m => m.requestId === accepted.requestId)
  const displayedQueue = awaitingSnapshot ? [...queued, {id: accepted.id, preview: accepted.preview, canWithdraw: false}] : queued
  useEffect(() => {
    if (!accepted) return
    if (accepted.session !== id || (view && !viewStale && view.codexQueue)) {
      setAccepted(undefined)
      return
    }
    const timer = setTimeout(() => setAccepted(undefined), 12000)
    return () => clearTimeout(timer)
  }, [accepted, id, viewStale, view?.codexQueue])
  const waiting = writerWait && writerWait.key === draftKey && section === 'chats'
  useEffect(() => {
    if (!writerWait) return
    if (!waiting || paused || Date.now() >= writerWait.until || (writerWait.idleOnly && view?.running)) {
      setWriterWait(null)
      return
    }
    if (disabled) return
    const timer = setTimeout(() => void send(writerWait.requestId), 5000)
    return () => clearTimeout(timer)
  }, [writerWait, waiting, paused, disabled, view?.running])

  const forkCodex = async () => {
    if (busy || !writerBlocked) return
    setWriterWait(null)
    setBusy(true)
    try {
      const next = await standaloneFetch<{id:string}>(api + 'codex-fork', 'POST', {id}, AbortSignal.timeout(30000))
      if (!next.id || next.id === id) throw new Error('Codex 未返回新的分支')
      setDrafts(prev => new Map(prev).set(next.id, draft))
      setChatRefsById(prev => ({...prev, [next.id]:chatRefs}))
      setChatAttachmentsById(prev => ({...prev, [next.id]:chatAttachments}))
      open(next.id)
      reload()
    } catch (err) { setFailure(errorText(err)) }
    finally { setBusy(false) }
  }

  const post: Post = async (endpoint, body) => {
    if (busy || paused) return false
    if (['send', 'cancel', 'bind', 'action'].includes(endpoint) && disabled) return false
    setBusy(true); setFailure('')
    try {
      await standaloneFetch(api + endpoint, 'POST', body, AbortSignal.timeout(30000))
      reload()
      return true
    } catch (e) { setFailure(errorText(e)); return false }
    finally { setBusy(false) }
  }

  useEffect(() => {
    const capture = () => {
      if (trace.level === 'off') return
      const last = view?.messages.at(-1)
      trace.record('session', {
        section, pane, session: id, device: activeDeviceId, runtime: activeRuntime, model: active?.model,
        mode, running: active?.running, busy, waiting: !!waiting, stale: viewStale || indexStale,
        reason: failure ? 'action-failed' : error ? 'read-failed' : undefined,
        pending: view?.pending?.length, queued: view?.codexQueue?.length, approval: view?.approvalRequests?.length,
        turnId: view?.codexSharedTurnId, goal: view?.goal?.phase, messages: view?.messages.length,
        cursor: view?.cursor, seq: last?.seq, role: last?.role, final: last?.final, length: last?.text.length,
        live: view?.live?.length, references: chatRefs.length, attachments: chatAttachments.length,
      })
    }
    capture()
    window.addEventListener('diagnostics-start', capture)
    return () => window.removeEventListener('diagnostics-start', capture)
  }, [section, pane, id, activeDeviceId, activeRuntime, active?.model, active?.running, mode, busy, waiting,
    viewStale, indexStale, failure, error, view, chatRefs.length, chatAttachments.length])

  useEffect(() => {
    if (!index || trace.level === 'off') return
    trace.record('workspace', { sessions: index.sessions.length, online: index.devices?.filter(d => d.online).length,
      spaces: index.spaces?.length, reviews: index.bindings.length })
  }, [index])

  async function send(retryId?: string, allowNativeSettings = false) {
    if (disabled || active?.capabilities?.send === false || (waiting && !retryId) || (!draft.trim() && !chatAttachments.length)) return
    if (retryId && (!waiting || writerWait.requestId !== retryId || writerWait.until <= Date.now())) {
      setWriterWait(null)
      return
    }
    const sendMode: Mode = active?.capabilities?.steer === false ? 'queue' : mode
    const requestId = retryId ?? (activeRuntime === 'codex' && nativeAttempt.current?.key === draftKey
      ? nativeAttempt.current.requestId : messageId())
    if (activeRuntime === 'codex') nativeAttempt.current = {key: draftKey, requestId}
    const payload = {
      id,
      text: draft.trim(),
      mode: sendMode,
      requestId,
      ...(sendMode === 'steer' && view?.codexSharedTurnId ? {codexSharedTurnId:view.codexSharedTurnId} : {}),
      ...(allowNativeSettings ? {allowNativeSettings: true} : {}),
      ...(chatRefs.length ? { references: chatRefs } : {}),
      ...(chatAttachments.length ? { attachments: chatAttachments.map(({ path, name, kind, deviceId, deviceName }) => ({ path, name, kind, ...(deviceId ? { deviceId } : {}), ...(deviceName ? { deviceName } : {}) })) } : {}),
    }
    setBusy(true)
    try {
      const result = await standaloneFetch<{ok: boolean} & Partial<NativeSendReceipt>>(api + 'send', 'POST', payload, AbortSignal.timeout(45000))
      if (result?.codexQueued) {
        setAccepted({session:id, id:result.codexQueued.id, requestId, preview:draft.trim().slice(0, 160)})
      }
      nativeAttempt.current = null
      setNativeSettingsKey('')
      setWriterWait(null)
      setFailure('')
      reload()
      setDraft('')
      setChatRefs([])
      setChatAttachments([])
      chatMention.closeAll()
    } catch (err) {
      const message = errorText(err)
      setFailure(message)
      setNativeSettingsKey(activeRuntime === 'codex' && message.includes('Codex 原生队列会沿用原对话') ? draftKey : '')
      if (!isWriterConflict(message)) setWriterWait(null)
      else if (retryId) setWriterWait(prev => prev && {...prev})
      else if (sendMode === 'queue' || (!active?.running && message.includes('Codex 暂未释放原对话的写入权'))) {
        // Allow for the native idle unload grace period without retrying a submitted turn.
        setWriterWait({requestId:payload.requestId, key:draftKey, idleOnly:sendMode === 'steer',
          until:Date.now() + (sendMode === 'queue' ? 15 * 60_000 : 90_000)})
      }
    } finally { setBusy(false) }
  }

  const search = searchScope === 'project' ? (zh ? '搜索项目目录或协作空间' : 'Search folders or spaces')
    : searchScope === 'content' ? (zh ? '输入正文，按回车搜索' : 'Search messages with Enter')
    : (zh ? '搜索标题、目录或设备' : 'Search title, folder or device')
  const audit = zh ? '协作' : 'Review'
  const decisions = index?.bindings.filter(b => b.phase === 'asked' && b.question) ?? []
  const decision = decisions.some(b => b.executor === id || b.auditor === id)
  const pendingDecisions = [...new Set(decisions.map(b=>b.executor))]
  const onlineRuntimes = index?.runtimes?.filter(r => r.available).length ?? 0

  if (index?.pairing && !indexError) return <section className="rh-federation"><style>{styles}</style><Pair url={index.url} zh={zh} done={reload} /></section>

  const newMember = (target: string) => { setGroupDraft(undefined); setCreateIn(target); setCreating(true) }
  const grouped = (next: string) => {
    setGroupDraft(undefined); setSelection(null); setAdvancedSpace(false)
    setQuery(''); setDeviceFilter(''); setRuntimeFilter('')
    openSpace(next); reload()
  }
  const navigation = (
    <div className="rf-topbar">
      <SegmentedControl<'chats' | 'agents'>
        label={zh ? '协调中介视图' : 'Broker view'}
        value={section === 'agents' ? 'agents' : 'chats'}
        onChange={setSection}
        options={[
          { value: 'chats', label: zh ? '对话与空间' : 'Chats & spaces' },
          { value: 'agents', label: zh ? `智能体与连接 (${onlineRuntimes})` : `Agents & Runtimes (${onlineRuntimes})` },
        ]}
      />
      {onClientSettings && <button type="button" onClick={onClientSettings} className="rf-settings" data-testid="client-settings"
        aria-label={zh ? '客户端设置' : 'Client settings'}><Icon name="settings" size={18} /></button>}
      {!navHost && <div className="rf-topbar-meta">
        {index?.devices && <small>{zh ? `设备组 ${index.devices.filter(d => d.online).length}/${index.devices.length} 在线` : `${index.devices.filter(d => d.online).length}/${index.devices.length} devices online`}</small>}
        {index?.mcp?.enabled && <Button size="sm" variant="ghost" onClick={() => setSection('agents')}>MCP ✓</Button>}
      </div>}
    </div>
  )
  const sidebar = (onChoose?: () => void) => (
    <aside className="rf-sessions">
      <header className="rf-row">
        <h2>{zh ? '对话' : 'Chats'}
          {index && <small>{filtering ? `${visible.length}/${sessions.length}` : sessions.length}</small>}
          {!!incomplete.length && <button type="button" className="rf-index-notice" aria-haspopup="dialog"
            title={indexNotice} aria-label={indexNotice} onClick={() => setShowIndexStatus(true)}>
            <Icon name="clock" size={15} />
          </button>}
        </h2>
        <div className="rf-actions">
          <Button variant="ghost" size="sm" disabled={paused} onClick={() => setSelection(selection ? null : [])}>
            {selection ? (zh ? '取消' : 'Cancel') : (zh ? '多选' : 'Select')}
          </Button>
          {!selection && <>
            <Button size="sm" title={zh ? '新建协作空间' : 'New space'} aria-label={zh ? '新建协作空间' : 'New space'}
              disabled={!index || paused || busy} onClick={() => setGroupDraft({ refs: [] })}>
              <Icon name="folder-plus" size={18} /><span className="rf-sr">{zh ? '新建协作空间' : 'New space'}</span>
            </Button>
            <Button size="sm" variant="primary" title={zh ? '新建会话' : 'New chat'} aria-label={zh ? '新建会话' : 'New chat'}
              disabled={!index || !!indexError || paused || busy} onClick={() => newMember('')}>
              <Icon name="plus" size={18} /><span>{zh ? '新建会话' : 'New chat'}</span>
            </Button>
          </>}
        </div>
      </header>
      {!!pendingDecisions.length && !selection && <div className="rf-review-notice" role="status">
        {pendingDecisions.map(ref=>{
          const session = sessions.find(s=>s.id===ref)
          return <button key={ref} type="button" onClick={()=>{
            open(ref); setAuditOpen(true); setPane('audit'); onChoose?.()
          }}>
            <Icon name="alert" size={15} />
            <strong>{zh ? '需要你决定' : 'Decision needed'}</strong>
            <span>{session ? nameOf(session) : ref}</span>
          </button>
        })}
      </div>}
      {selection && <Button size="sm" variant="primary" disabled={!selection.length || busy || paused} onClick={() => setGroupDraft({ refs: selection })}>
        {zh ? `加入或创建空间 (${selection.length})` : `Group (${selection.length})`}
      </Button>}
      <div className="rf-search-row">
        <div className="rf-session-search">
          <Input type="search" icon={<Icon name="search" />} placeholder={search} aria-label={search} value={query}
            maxLength={searchScope === 'content' ? 180 : undefined}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void searchContent() }}
            onChange={e => setQuery(e.target.value)} />
          {query && <button type="button" aria-label={zh ? '清空搜索' : 'Clear search'}
            onClick={e => { setQuery(''); e.currentTarget.parentElement?.querySelector('input')?.focus() }}>
            <Icon name="close" size={14} />
          </button>}
        </div>
        {searchScope === 'content' && <Button size="sm" disabled={!term || searchBusy || paused} onClick={() => void searchContent()}>
          {searchBusy ? (zh ? '搜索中' : 'Searching') : (zh ? '搜索' : 'Search')}
        </Button>}
      </div>
      <div className="rf-search-tools" data-lang={lang}>
        <SegmentedControl<'metadata' | 'project' | 'content'> label={zh ? '搜索范围' : 'Search in'} value={searchScope} onChange={setSearchScope}
          options={[{value: 'metadata', label: zh ? '会话' : 'Chats'}, {value: 'project', label: zh ? '项目' : 'Project'},
            {value: 'content', label: zh ? '内容' : 'Content'}]} />
        <SelectMenu className="rf-session-sort" ariaLabel={zh ? '会话排序' : 'Sort chats'}
          title={(zh ? '会话排序 · ' : 'Sort chats · ') + sort.label} triggerLabel={sort.compact}
          value={sort.value} options={sortOptions} columns={2} minMenuWidth={zh ? 242 : 286}
          onChange={value => setSortBy(value as SessionSort)} />
        {(!!index?.devices?.length || !!index?.runtimes?.length) && <Button size="sm" aria-expanded={showFilters}
          data-active={!!(runtimeFilter || deviceFilter)} title={zh ? '按设备和平台筛选' : 'Filter by device and runtime'}
          aria-label={zh ? '筛选设备和平台' : 'Filter devices and runtimes'} onClick={() => setShowFilters(open => !open)}>
          <Icon name="filter" size={16} />
        </Button>}
      </div>
      {(!!index?.devices?.length || !!index?.runtimes?.length) && <div className="rf-filters" hidden={!showFilters}>
        <SelectMenu
          ariaLabel="device"
          value={deviceFilter}
          onChange={setDeviceFilter}
          options={[
            { value: '', label: zh ? '全部设备' : 'All devices' },
            ...(index?.devices ?? []).map(d => ({ value: d.deviceId, label: d.deviceName })),
          ]}
        />
        <SelectMenu
          ariaLabel="runtime"
          value={runtimeFilter}
          onChange={setRuntimeFilter}
          options={[
            { value: '', label: zh ? '全部平台' : 'All runtimes' },
            ...(['dsh', 'codex', 'antigravity', 'cursor', 'claude', 'chatgpt'] as RuntimeId[]).map(rt => ({ value: rt, label: RUNTIME_LABELS[rt] })),
          ]}
        />
      </div>}
      {(runtimeFilter || deviceFilter) && <div className="rf-applied-filter">
        <span>{[index?.devices?.find(d => d.deviceId === deviceFilter)?.deviceName ?? deviceFilter, runtimeFilter].filter(Boolean).join(' · ')}</span>
        <button className="rf-clear-filter" type="button" onClick={() => { setQuery(''); setDeviceFilter(''); setRuntimeFilter('') }}>
          <Icon name="close" size={14} />{zh ? '清除筛选' : 'Reset filters'}
        </button>
      </div>}
      {skipped > 0 && <small role="status">{zh ? `有 ${skipped} 个会话未能完整搜索` : `${skipped} chats could not be fully searched`}</small>}
      <div className="rf-list" key={sort.value}>
        {(!index || (index.indexPending && !visible.length)) && !error && <p role="status">{zh ? '正在加载会话列表…' : 'Loading chats…'}</p>}
        {index && !index.indexPending && !incomplete.length && !visible.length && !searchBusy && (searchScope !== 'content' || contentHits) && <p>{filtering ? (zh ? '没有匹配的会话' : 'No matches') : (zh ? '还没有主会话' : 'No main sessions yet')}</p>}
        {index && <SessionTree tree={tree} order={sort.value} matches={matches} zh={zh}
          change={!busy && !paused && !selection && !indexStale ? body=>post('space-action',body) : undefined}
          filtering={filtering}
          activeSpace={section === 'spaces' ? spaceId || index.spaces?.[0]?.id || '' : ''}
          openSpace={next => { openSpace(next); onChoose?.() }}
          addTo={s => setGroupDraft({ target: s.id, refs: selection ?? [] })}
          render={(s, label) => {
            const running = s.id === view?.id ? view.running : s.running
            const project = sort.value.startsWith('project') ? projectName(s.cwd) : ''
            const selected = selection?.includes(s.id)
            const toggle = () => {
              if (!selection) {
                open(s.id)
                if (searchScope === 'content' && contentHits?.has(s.id)) {
                  setSearchOpen(true); setSearchText(query.trim()); setSearchJumpTick(t => t + 1)
                }
                return
              }
              setSelection(selected ? selection.filter(k => k !== s.id) : [...selection, s.id])
            }
            return <button type="button" key={s.id} aria-current={section === 'chats' && s.id === id}
              className="rf-session" title={nameOf(s) + ' · ' + (s.cwd || s.id)}
              aria-pressed={selected} onClick={toggle} disabled={!!selection && !selected && selection.length >= 32}
              {...sessionCtxAttrs({ ...s, empty: running ? false : (s.id === view?.id ? isActiveEmpty : s.empty) }, index.url)}>
              {selection ? <span className="rf-pick-mark" aria-hidden>{selected ? '✓' : ''}</span> : running
                ? <span className="rf-running" role="img" aria-label={zh ? '运行中' : 'Running'}><StateDot state="ongoing" /></span>
                : <Icon name={label === (zh ? '审计员' : 'Auditor') ? 'shield' : 'message'} size={15} />}
              <span>{nameOf(s)}</span>
              <small title={[s.deviceName, s.model, s.cwd].filter(Boolean).join(' · ')}>{[label, project, RUNTIME_LABELS[s.runtime ?? 'dsh'], s.deviceName, s.model || (!project && s.cwd)].filter(Boolean).join(' · ')}</small>
              {contentHits?.has(s.id) && <small className="rf-hit-snippet">{contentHits.get(s.id)}</small>}
            </button>
          }} />}
      </div>
      <div className="rf-row rf-source">
        <small><StateDot state={paused ? 'idle' : indexError ? 'error' : index ? 'done' : 'ongoing'} /> {paused ? (zh ? '离线' : 'Offline') : indexError ? (zh ? '连接失败' : 'Disconnected') : index ? (zh ? '已连接' : 'Connected') : (zh ? '连接中' : 'Connecting')}</small>
        {!paused && index && <div className="rf-actions">
          <Button size="sm" aria-label={zh ? '刷新' : 'Refresh'} title={zh ? '刷新' : 'Refresh'} icon={<Icon name="refresh" />} disabled={busy} onClick={reload} />
          <Button size="sm" disabled={busy} onClick={() => setPaused(true)}>{zh ? '断开' : 'Disconnect'}</Button>
          {index.url && <Button size="sm" disabled={busy} onClick={async () => {
            try { await standaloneFetch(api + 'unpair', 'POST', {}); promptCache.clear(); setDrafts(new Map()); setChatRefsById({}); setChatModesById({}); setId(''); setPane('sessions'); reload() }
            catch (e) { setFailure(errorText(e)) }
          }}>{zh ? '取消配对' : 'Unpair'}</Button>}
        </div>}
      </div>
    </aside>
  )

  return <section className="rh-federation" aria-label={zh ? '智能体协调中介' : 'Agent coordination broker'}>
    <style>{styles}</style>
    {navHost ? createPortal(navigation, navHost) : navigation}

    {(error || paused) && <div className="rf-banner" role="alert">
      <div><strong>{paused ? (zh ? '已断开同步，各原生平台中的任务仍继续运行。' : 'Sync disconnected. Native tasks keep running.')
        : (!indexError && viewError
          ? (zh ? '当前会话加载失败，正在自动重试。' : 'Failed to load this session. Retrying automatically.')
          : (zh ? '连接失败，正在自动重试。' : 'Connection failed. Retrying automatically.'))}</strong>
        {!paused && <><div>{error}</div><div>{!indexError && viewError
          ? (zh ? '可切换其他会话，或在官方客户端中查看该超长历史会话。' : 'You can switch to another session or open this large session in its native client.')
          : (zh ? '请检查 RHarness 服务状态及本机 DSH 插件「RHarness 原生会话桥」、Codex 或 Antigravity CLI。'
            : 'Check RHarness and local DSH (“RHarness 原生会话桥”), Codex, or Antigravity CLI.')}</div></>}</div>
      <Button size="sm" variant="outline" onClick={() => { setPaused(false); reload() }}>{zh ? '重连' : 'Reconnect'}</Button>
    </div>}
    {(failure || waiting) && <div className="rf-banner" role="alert">
      {waiting ? (zh
        ? `Codex 仍保留原对话的写入权，消息尚未发送。空闲后可能需要约一分钟。保留本页将自动重试，最长 ${writerWait.idleOnly ? '90 秒' : '15 分钟'}。切换对话或修改草稿会停止等待。`
        : `Waiting for the Codex writer to be released. An idle thread may take a minute. Retrying for up to ${writerWait.idleOnly ? '90 seconds' : '15 minutes'}. Editing or switching chats stops retries.`) : failure}
      {nativeSettingsKey === draftKey && failure.includes('Codex 原生队列会沿用原对话') && !waiting &&
        <Button size="sm" disabled={disabled} onClick={() => void send(undefined, true)}>
          {zh ? '按原对话设置发送' : 'Send with native settings'}
        </Button>}
      {writerBlocked && !waiting && <>
        <Button size="sm" disabled={disabled} onClick={() => setWriterWait({requestId:messageId(), key:draftKey, until:Date.now()+15*60_000})}>
          {zh ? '等待原对话可写后发送' : 'Wait and send'}
        </Button>
        <Button size="sm" disabled={disabled} onClick={() => void forkCodex()}>
          {zh ? '分支续聊（复制草稿）' : 'Fork and copy draft'}
        </Button>
      </>}
      <Button size="sm" disabled={!!waiting && busy} onClick={() => { setWriterWait(null); setFailure('') }}>
        {waiting ? (zh ? '取消等待' : 'Cancel wait') : (zh ? '关闭' : 'Dismiss')}
      </Button>
    </div>}

    {section === 'spaces' && index && <SpacesWorkspace key={spaceId} backToList={backToList} composerKeys={composerKeys} sidebar={sidebar} group={setGroupDraft} newMember={newMember} index={index} lang={lang} activeSpaceId={spaceId} setActiveSpaceId={setSpaceId} sidebarOpen={spaceSidebarOpen} setSidebarOpen={setSpaceSidebarOpen} sessionsOpen={sessionsOpen} setSessionsOpen={setSessionsOpen} openChat={open} openAgents={() => setSection('agents')} reload={reload} post={post} />}

    {section === 'agents' && index && <AgentsAndRuntimesView index={index} lang={lang} openChat={open} reload={reload} post={post} />}

    {section === 'chats' && <>
      {id && resourceSession === id && view && <ResourceLibrary key={id} view={view} zh={zh} close={() => setResourceSession('')}
        jump={seq => { setResourceSession(''); setJumpSignal(s => ({seq, tick:s.tick+1})) }} />}
      <div className="rf-grid" data-pane={pane} data-sessions-open={sessionsOpen ? 'true' : 'false'} data-audit-open={auditOpen ? 'true' : 'false'}>
        {sidebar()}

        <section className="rf-chat" {...(active ? sessionCtxAttrs({ ...active, empty: view && view.id === id ? isActiveEmpty : (active.running ? false : active.empty) }, index?.url) : {})} onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && id && view) {
            e.preventDefault()
            setSearchOpen(true)
          }
        }}>
          {!id ? <div className="rf-empty"><Icon name="session" size={32} /><h2>{zh ? '跨平台原生会话' : 'Native AI Sessions'}</h2>
            <p>{zh ? '选择任意设备上的 DSH、Codex、Antigravity、Grok Build (Cursor)、Claude 或 ChatGPT 会话，在这里双向聊天，或将其编入协作空间。' : 'Select any native session across your devices to chat or form a collaboration space.'}</p></div> : <>
            <header className="rf-row rf-conversation-head">
              <Button size="sm" variant="ghost" className="rf-back-btn" aria-label={zh ? '返回列表' : 'Back to list'} icon={<Icon name="chevron-left" size={16} />} onClick={backToList} />
              <Button size="sm" variant="ghost" className="rf-sessions-toggle" aria-label={zh ? '展开或收起会话列表' : 'Toggle session list'} aria-expanded={sessionsOpen} icon={<Icon name="panel" size={17} />} onClick={() => setSessionsOpen(v => !v)} />
              <div className="rf-heading">
                <h2 title={active ? nameOf(active) : id} onDoubleClick={() => openRename(id, active ? nameOf(active) : '')}>
                  {active ? nameOf(active) : id}
                </h2>
                <small title={active?.cwd}>{[active?.runtime && RUNTIME_LABELS[active.runtime], active?.deviceName, active?.model, active?.cwd].filter(Boolean).join(' · ')}</small>
              </div>
              {view && (viewStale || error || view.running || view.pending.length > 0 || (view.lastEnd && view.lastEnd !== 'completed')) && (
                <Tag tone={view.running ? 'info' : 'neutral'}>{viewStale || error ? (zh ? '历史快照' : 'Snapshot') : view.running ? (zh ? '运行中' : 'Running') : view.codexQueue?.length ? (zh ? '待发送' : 'Queued') : view.pending.length ? (zh ? '有待办' : 'Pending') : (zh ? '未完成' : 'Incomplete')}</Tag>
              )}
              <div className="rf-header-tools">
                <Button size="sm" variant="ghost" className="rf-media-open" icon={<Icon name="image" size={18} />}
                  disabled={!view} aria-label={zh ? '对话资源' : 'Conversation resources'} title={zh ? '对话资源' : 'Conversation resources'}
                  onClick={() => { setNavSeq(null); setResourceSession(id) }}><span>{zh ? '资源' : 'Resources'}</span></Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={zh ? '搜索对话内容' : 'Search conversation'}
                  aria-pressed={searchOpen}
                  title={zh ? '搜索当前对话 (Ctrl+F)' : 'Search conversation (Ctrl+F)'}
                  icon={<Icon name="search" size={17} />}
                  onClick={() => setSearchOpen(v => !v)}
                />
                {(navMeta.userTurns.length > 0 || navMeta.partial || navOpen) && (
                  <div className="rf-history-nav-wrap" ref={navRef}>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={zh ? '提问导航' : 'Prompt navigator'}
                      className="rf-prompt-list"
                      onPointerEnter={navMeta.read} onFocus={navMeta.read}
                      aria-expanded={navOpen}
                      title={zh ? `提问导航 (${navMeta.userTurns.length})` : `Prompts (${navMeta.userTurns.length})`}
                      onClick={() => setNavSeq(navOpen ? null : readingSequence(historyFeed.current))}
                    >
                      <Icon name="prompts" size={17} /><span>{navMeta.partial ? (zh ? '提问导航' : 'Prompts') : (zh ? '提问 ' : 'Prompts ') + navMeta.userTurns.length}</span>
                    </Button>
                    {navOpen && (
                      <div className="rf-turn-popover" role="region" aria-label={zh ? '提问导航目录' : 'Prompt navigator'}>
                        <div className="rf-turn-popover-head">
                          {navMeta.failed ? <Button size="sm" onClick={navMeta.read}>{navMeta.warning}</Button> :
                            <strong>{navMeta.warning || (navMeta.partial ? (zh ? '正在补充早期提问…' : 'Loading earlier prompts…') : zh ? `共 ${navMeta.userTurns.length} 条提问` : `${navMeta.userTurns.length} prompts`)}</strong>}
                          <div className="rf-actions">
                            <Button size="sm" variant="ghost" onClick={() => { setNavSeq(null); setJumpSignal(s => ({ seq: 0, tick: s.tick + 1, action: 'top' })) }}>
                              {zh ? '顶部' : 'Top'}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { setNavSeq(null); setJumpSignal(s => ({ seq: 0, tick: s.tick + 1, action: 'latest' })) }}>
                              {zh ? '最新' : 'Bottom'}
                            </Button>
                          </div>
                        </div>
                        <PromptList key={id} readingSeq={navSeq} rows={navMeta.userTurns} partial={navMeta.partial} lang={lang}
                          onJump={seq => { setNavSeq(null); setJumpSignal(s => ({ seq, tick: s.tick + 1 })) }} />
                      </div>
                    )}
                  </div>
                )}
                <SessionActions key={id} zh={zh}>
                  <Button size="sm" variant="ghost" className="rf-report-btn" icon={<Icon name="alert" size={16} />}
                    aria-label={zh ? '报告问题' : 'Report a problem'} title={zh ? '报告问题' : 'Report a problem'}
                    onClick={() => window.dispatchEvent(new Event('diagnostics-open'))}>
                    <span>{zh ? '报告问题' : 'Report a problem'}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="rf-rename-btn"
                    aria-label={zh ? '重命名对话' : 'Rename conversation'}
                    title={zh ? '重命名对话（也可右键会话或双击标题）' : 'Rename conversation'}
                    icon={<Icon name="edit" size={16} />}
                    onClick={() => openRename(id, active ? nameOf(active) : '')}
                  ><span>{zh ? '重命名对话' : 'Rename conversation'}</span></Button>
                  {isActiveEmpty && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="rf-rename-btn"
                      aria-label={zh ? '删除空草稿' : 'Delete empty draft'}
                      title={zh ? '删除此尚未发过消息的空草稿 / 空会话' : 'Delete this empty draft'}
                      disabled={busy}
                      icon={<Icon name="trash" size={16} />}
                      onClick={() => void deleteEmptySession(id)}
                    ><span>{zh ? '删除空草稿' : 'Delete empty draft'}</span></Button>
                  )}
                  {url && /^(?:https?:\/\/|codex:\/\/)/i.test(url)
                    ? <a className="rf-native-link" href={url} target="_blank" rel="noopener noreferrer" title={zh ? `打开 ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}` : `Open ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}`}><Icon name="external" size={14} /><span>{zh ? `打开 ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}` : `Open ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}`}</span></a>
                    : null}
                </SessionActions>
                <Button
                  size="sm"
                  variant={decision ? 'primary' : 'ghost'}
                  aria-expanded={auditOpen}
                  aria-label={zh ? '展开或收起协作面板' : 'Toggle collaboration panel'}
                  onClick={() => {
                    const next = !auditOpen
                    setAuditOpen(next)
                    setPane(next ? 'audit' : 'chat')
                  }}
                >
                  <Icon name="shield" size={17} />
                  <span>{auditOpen
                    ? (zh ? '收起 ▸' : 'Hide ▸')
                    : decision ? (zh ? '待决定' : 'Decision needed')
                    : (zh ? `协作${index?.bindings.some(b => b.executor === id || b.auditor === id) ? ' · 已绑' : ''}` : 'Review')}</span>
                </Button>
              </div>
            </header>
            {view?.goal && (
              <NativeGoalBanner
                editor={goalEditor}
                goal={view.goal}
                zh={zh}
                basePath={view.cwd}
                canControl={view.goal.autonomous !== false && (view.goalControlSupported ?? activeRuntime === 'dsh')}
                busy={sessionControlBusy || disabled}
                onGoalAction={action => void runSessionControl('goal-action', { id, action })}
              />
            )}
            {view ? (
              <History
                key={id}
                feed={historyFeed}
                view={view}
                lang={lang}
                searchOpen={searchOpen}
                searchText={searchText}
                setSearchText={setSearchText}
                matchCursor={matchCursor}
                setMatchCursor={setMatchCursor}
                searchJumpTick={searchJumpTick}
                setSearchJumpTick={setSearchJumpTick}
                closeSearch={() => { setSearchOpen(false); setSearchText(''); setMatchCursor(0) }}
                jumpSignal={jumpSignal}
              />
            ) : <div className="rf-empty">{!error && !paused && (zh ? '正在读取会话…' : 'Loading session…')}</div>}
            {activeRuntime === 'cursor' && active?.id === id && active.capabilities?.send === false ?
              <div className="rf-compose" role="status"><small>{active.grokDesktop
                ? (zh ? '桌面输入框有草稿、附件或暂不可用，已暂停发送。' : 'Desktop input is occupied or unavailable. Sending is paused.')
                : (zh ? 'Grok Build · 当前会话只读。请在 Windows 节点启用桌面桥接并显示原对话，或新建 CLI 会话。'
                  : 'Grok Build · Read-only. Enable the Windows bridge and show this chat, or start a CLI chat.')}</small>
                {active.grokDesktop && view?.running && active.capabilities.cancel &&
                  <Button size="sm" disabled={disabled} onClick={() => void post('cancel',{id})}>{zh ? '停止' : 'Stop'}</Button>}
              </div> :
            <form ref={chatMention.wrapRef} className="rf-compose" data-update-busy={busy || chatUploading || sessionControlBusy || !!waiting || !!view?.running} onSubmit={e => { e.preventDefault(); void send() }}>
              {!!displayedQueue.length && <div className="rf-native-queue" role="status" aria-live="polite">
                <div className="rf-native-queue-title"><Icon name="clock" size={14} />
                  <strong>{zh ? 'Codex 原生队列' : 'Codex queue'} · {displayedQueue.length}</strong>
                  <span>{view?.running ? (zh ? '本轮结束后接续' : 'After this turn')
                    : (zh ? '等待原客户端接收' : 'Awaiting native client')}</span>
                </div>
                <ol>{displayedQueue.map(item => <li key={item.id}>
                  <span title={item.preview}>{item.preview || (zh ? '非文本消息' : 'Non-text message')}</span>
                  {item.canWithdraw && <Button size="sm" type="button" variant="ghost" disabled={sessionControlBusy || disabled}
                    onClick={() => void runSessionControl('codex-withdraw', {id, queuedSubmissionId:item.id})}>
                    {zh ? '撤回' : 'Withdraw'}
                  </Button>}
                </li>)}</ol>
              </div>}
              {chatMention.open && (
                <MentionPopover
                  sessions={chatMention.candidates}
                  attachedRefs={chatRefs}
                  query={chatMention.query}
                  showSearch={chatMention.buttonOpen}
                  onQueryChange={chatMention.setButtonQuery}
                  activeIdx={chatMention.activeIdx}
                  setActiveIdx={chatMention.setActiveIdx}
                  onPick={chatMention.pick}
                  onInsertPath={chatMention.insertPath}
                  onOpenPicker={() => { chatMention.closeAll(); setChatRefPickerOpen(true) }}
                  onOpenResourcePicker={() => { chatMention.closeAll(); setChatResPickerOpen(true) }}
                  lang={lang}
                  zh={zh}
                />
              )}
              <ReferenceChips
                refs={chatRefs}
                onInsertPath={chatMention.insertPath}
                sessions={sessions}
                onRemove={ref => setChatRefs(chatRefs.filter(r => r !== ref))}
                zh={zh}
              />
              <AttachmentChips
                attachments={chatAttachments}
                onRemove={path => setChatAttachments(chatAttachments.filter(a => a.path !== path))}
                zh={zh}
              />
              <textarea
                data-trace-input="chat"
                ref={chatMention.textareaRef}
                rows={1}
                aria-label={zh ? '回复' : 'Reply'}
                placeholder={zh ? '输入消息，@ 引用对话' : 'Message or @ a chat'}
                value={draft}
                readOnly={busy}
                onChange={e => { setDraft(e.target.value); chatMention.syncInline(e.target.value, e.target.selectionStart) }}
                onClick={e => chatMention.syncInline(e.currentTarget.value, e.currentTarget.selectionStart)}
                onPaste={async e => {
                  const files = Array.from(e.clipboardData?.files ?? [])
                  if (!files.length) return
                  e.preventDefault()
                  setChatUploading(true)
                  try {
                    const uploaded: ResourceAttachment[] = []
                    for (const f of files) uploaded.push(await uploadResourceFile(f, { deviceId: active?.deviceId ?? index?.localDeviceId }))
                    setChatAttachments([...chatAttachments, ...uploaded.filter(u => !chatAttachments.some(p => p.path === u.path))].slice(0, 12))
                  } catch (err) {
                    setFailure(errorText(err))
                  } finally {
                    setChatUploading(false)
                  }
                }}
                onDragOver={e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault() }}
                onDrop={async e => {
                  const files = Array.from(e.dataTransfer?.files ?? [])
                  if (!files.length) return
                  e.preventDefault()
                  setChatUploading(true)
                  try {
                    const uploaded: ResourceAttachment[] = []
                    for (const f of files) uploaded.push(await uploadResourceFile(f, { deviceId: active?.deviceId ?? index?.localDeviceId }))
                    setChatAttachments([...chatAttachments, ...uploaded.filter(u => !chatAttachments.some(p => p.path === u.path))].slice(0, 12))
                  } catch (err) {
                    setFailure(errorText(err))
                  } finally {
                    setChatUploading(false)
                  }
                }}
                onKeyUp={e => {
                  if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
                    chatMention.syncInline(e.currentTarget.value, e.currentTarget.selectionStart)
                  }
                }}
                onKeyDown={e => composerKeys.handle(e, chatMention.handleKeyDown, setDraft)}
              />
              {(view || modelOptions.length > 0 || activeRuntime === 'dsh') && activeRuntime !== 'chatgpt' && !active?.grokDesktop && (
                <div className="rf-compose-controls">
                  {view?.nextModel && <small>{zh ? '下轮 · ' : 'Next · '}{[view.nextModel.model, view.nextModel.effort].filter(Boolean).join(' · ')}</small>}
                  {modelOptions.length > 0 && (
                    <SelectMenu
                      ariaLabel={zh ? '切换模型' : 'Switch model'}
                      className="rf-model-select"
                      direction="up"
                      value={currentModelKey}
                      options={modelOptions}
                      onChange={nextKey => {
                        if (nextKey === 'retry') {
                          if (!modelsStale || modelsError) setModelRetry(i => i + 1)
                          return
                        }
                        const [provider, model] = nextKey.split('\0')
                        if (!model) return
                        const entry = availableModels.find(m => m.id === model && (!provider || m.provider === provider))
                        const keepEffort = view?.effort && entry?.efforts?.includes(view.effort) ? view.effort : undefined
                        void runSessionControl('set-model', {
                          id,
                          ...(provider ? { provider } : {}),
                          model,
                          ...(keepEffort ? { effort: keepEffort } : {}),
                        })
                      }}
                    />
                  )}
                  {effortOptions.length > 0 && (
                    <SelectMenu
                      ariaLabel={zh ? '推理等级' : 'Reasoning effort'}
                      className="rf-effort-select"
                      direction="up"
                      value={currentEffort}
                      options={effortOptions}
                      onChange={nextEffort => {
                        const model = view?.nextModel?.model ?? currentModelEntry?.id ?? active?.model
                        const provider = currentModelEntry?.provider ?? view?.provider
                        if (!model) return
                        void runSessionControl('set-model', {
                          id,
                          ...(provider ? { provider } : {}),
                          model,
                          ...(nextEffort ? { effort: nextEffort } : {}),
                        })
                      }}
                    />
                  )}
                  {activeRuntime === 'codex' && view?.id === id && view.approvalRequests?.map(request =>
                    <CodexApprovalControl key={request.key} request={request} zh={zh} disabled={sessionControlBusy || disabled}
                      failure={failure} answer={accept => runSessionControl('codex-approval', { id, key: request.key, accept })} />)}
                  {view?.permissions && (view.id === id || view.aliases?.includes(id)) && view.capabilities?.send !== false &&
                    <SessionPermissionControl key={id} supportsCursorSandbox={view.capabilities?.supportsCursorSandbox} current={view.permissions} unreported={view.permissionsUnreported} next={view.nextPermissions} presets={view.permissionPresets} zh={zh}
                      disabled={sessionControlBusy || disabled} failure={failure}
                      apply={permissions => runSessionControl('set-permissions', { id, permissions })} />}
                  {!view?.goal && goalEditor}
                  {activeRuntime === 'dsh' && (
                    <button
                      type="button"
                      className="rf-team-toggle rf-team-mode"
                      aria-label={zh ? '智能体团队协作' : 'Agent Teams'}
                      data-active={view?.teamMode ? 'true' : 'false'}
                      aria-pressed={Boolean(view?.teamMode)}
                      disabled={sessionControlBusy || disabled}
                      title={zh
                        ? '通过共享任务板协调多个智能体的分工与进度，复杂任务表现更佳，token 开销也相应更高。'
                        : 'Coordinate multiple agents on a shared task board (higher token usage).'}
                      onClick={() => {
                        if (view?.teamMode) setConfirmDisableTeam(true)
                        else void runSessionControl('set-team-mode', { id, enabled: true })
                      }}
                    >
                      <Icon name="team" size={15} />
                      <span>{zh ? '智能体团队协作' : 'Agent Teams'}</span>
                      <span className="rf-team-state">{view?.teamMode ? (zh ? '已开启' : 'On') : (zh ? '关闭' : 'Off')}</span>
                    </button>
                  )}
                </div>
              )}
              <div className="rf-row rf-send-tools">
                {view?.codexSharedTurnId && <span className="rf-owner-mode" title={zh ? '插话和停止只作用于当前轮次，沿用原客户端的模型与权限' : 'Steer or stop only the current turn with its native settings'}>
                  <Icon name="running" size={14} />{view.codexNativeSocket ? (zh ? '原生服务已连接' : 'Native server connected') : (zh ? '桌面已连接' : 'Desktop connected')}
                </span>}
                {active?.grokDesktop && <span className="rf-owner-mode"><Icon name="running" size={14} />{zh ? 'Grok Build · 桌面已连接' : 'Grok Build · Desktop connected'}</span>}
                {active?.grokDesktop && !active.capabilities?.steer
                  ? (active.running && <small>{zh ? '仅尝试原生排队' : 'Native queue only'}</small>)
                  : view?.codexExternal
                  ? <span className="rf-owner-mode" title={zh ? '原客户端未开放当前轮次的实时控制，只能排队发送' : 'The original client has not exposed live controls for this turn. Messages can only be queued.'}><Icon name="clock" size={14} />
                    {view.running ? (zh ? '原客户端 · 本轮结束后发送' : 'Native client · After this turn')
                      : (zh ? '原客户端 · 排队' : 'Native client · Queue')}</span>
                  : <SegmentedControl<Mode> label={zh ? '发送方式' : 'Delivery'} value={active?.capabilities?.steer === false ? 'queue' : mode} onChange={setMode} options={[
                      { value: 'steer', label: zh ? '即时引导' : 'Steer' }, { value: 'queue', label: zh ? '排队' : 'Queue' },
                    ]} />}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="rf-mention-btn"
                  aria-expanded={chatRefPickerOpen}
                  aria-label={zh ? '引用其他对话' : 'Reference conversation'}
                  title={zh ? '引用对话或仅插入路径' : 'Reference a chat or insert just its path'}
                  onClick={() => { chatMention.closeAll(); setChatRefPickerOpen(v => !v) }}
                >
                  <Icon name="mention" size={17} /><span>{zh ? '引用' : 'Reference'}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="rf-mention-btn"
                  aria-expanded={chatResPickerOpen}
                  aria-label={zh ? '添加图片/视频/文件资源' : 'Attach media or files'}
                  title={zh ? '从任意节点浏览缩略图或上传本机/手机图片视频' : 'Browse node files or upload from device'}
                  disabled={chatUploading}
                  onClick={() => { chatMention.closeAll(); setChatResPickerOpen(v => !v) }}
                >
                  <Icon name="attachment" size={17} /><span>{chatUploading ? (zh ? '上传中…' : 'Uploading…') : (zh ? '附件' : 'Files')}</span>
                </Button>
                {composerKeys.control}
                {!!view?.pending.length && !view.codexQueue?.length && <small><a href={url} target="_blank" rel="noopener noreferrer">{zh ? `待办 ${view.pending.length} · 去官方端处理` : `${view.pending.length} pending · Open native`}</a></small>}
                <div className="rf-actions">
                  {view?.running && active?.capabilities?.cancel !== false && <Button size="sm" disabled={disabled} aria-label={zh ? '停止' : 'Stop'} title={zh ? '停止' : 'Stop'} icon={<Icon name="stop" size={18} />} onClick={() => void post('cancel', { id, ...(view.codexSharedTurnId ? {codexSharedTurnId:view.codexSharedTurnId} : {}) })}><span>{zh ? '停止' : 'Stop'}</span></Button>}
                  <Button type="submit" size="sm" variant="primary" disabled={disabled || !!waiting || chatUploading || (!draft.trim() && !chatAttachments.length)} aria-label={zh ? '发送' : 'Send'} title={zh ? '发送' : 'Send'} icon={<Icon name="send" size={19} />}><span>{zh ? '发送' : 'Send'}</span></Button>
                </div>
              </div>
            </form>}
          </>}
        </section>

        <aside className="rf-audit">
          <div className="rf-audit-head">
            <Button size="sm" variant="ghost" className="rf-back-btn" aria-label={zh ? '返回对话' : 'Back to chat'} icon={<Icon name="chevron-left" size={16} />} onClick={() => { setAuditOpen(false); setPane('chat') }} />
            <h2><Icon name="shield" />{audit}</h2>
            <Button size="sm" variant="ghost" className="rf-audit-close" aria-label={zh ? '关闭侧栏' : 'Close panel'} icon={<Icon name="close" size={14} />} onClick={() => { setAuditOpen(false); setPane('chat') }} />
          </div>
          {id && index ? <AuditPanel key={id} id={id} index={index} lang={lang} disabled={disabled}
            idle={!!view && !view.running && !view.pending.length} open={open} openSpace={openSpace} openAgents={() => setSection('agents')} reload={reload} post={post} />
            : <p>{zh ? '选择对话后，可以绑定一个或多个审计员。' : 'Select a chat to attach one or more auditors.'}</p>}
        </aside>
      </div>
    </>}

    {index && groupDraft && <GroupDialog draft={groupDraft} index={index} lang={lang} close={() => setGroupDraft(undefined)} done={grouped}
      advanced={() => { setGroupDraft(undefined); setAdvancedSpace(true) }} createChat={newMember} />}
    {showIndexStatus && <Modal open title={zh ? '对话列表同步' : 'Chat list sync'} className="rf-index-status"
      closeLabel={zh ? '关闭' : 'Close'} onClose={() => setShowIndexStatus(false)}>
      <p role="status">{incomplete.length ? indexNotice : (zh ? '列表已更新' : 'Lists are up to date')}</p>
      {[...new Set(incomplete.map(r => r.deviceId))].map(device => {
        const items = incomplete.filter(r => r.deviceId === device)
        return <div key={device}>
          <strong>{items[0]!.deviceName}</strong>
          <p>{items.map(r => r.label).join(zh ? '、' : ', ')}</p>
        </div>
      })}
    </Modal>}
    {advancedSpace && index && <CreateSpaceModal index={index} zh={zh} close={() => setAdvancedSpace(false)} created={grouped} reload={reload} onOpenAgents={() => setSection('agents')} />}
    {creating && <CreateSession index={index} zh={zh} initialCwd={index?.spaces?.find(s => s.id === createIn)?.cwd}
      close={() => { setCreating(false); setCreateIn('') }} onOpenAgents={() => setSection('agents')}
      created={async next => {
        setCreating(false); setQuery(''); setCreateIn(''); open(next)
        if (createIn && !await post('space-action', { spaceId: createIn, action: 'add_sessions', sessionRefs: [next] })) {
          setGroupDraft({ refs: [next], target: createIn })
        }
        reload()
      }} />}
    <SessionPickerModal
      mode="multi"
      open={chatRefPickerOpen}
      onClose={() => setChatRefPickerOpen(false)}
      sessions={sessions}
      devices={index?.devices}
      excludeIds={id ? [id] : undefined}
      values={chatRefs}
      maxSelect={MAX_ATTACHED_REFS}
      title={zh ? '引用对话或插入路径' : 'Reference chats or insert a path'}
      zh={zh}
      lang={lang}
      onConfirm={setChatRefs}
      onInsertPath={chatMention.insertPath}
    />
    <ResourcePickerModal
      open={chatResPickerOpen}
      onClose={() => setChatResPickerOpen(false)}
      zh={zh}
      lang={lang}
      devices={index?.devices}
      initialDeviceId={active?.deviceId ?? index?.localDeviceId}
      initialPath={active?.cwd}
      selected={chatAttachments}
      multiple
      onConfirm={setChatAttachments}
    />
    <Modal
      open={confirmDisableTeam}
      title={zh ? '确认关闭智能体团队协作？' : 'Disable Agent Teams?'}
      closeLabel={zh ? '关闭' : 'Close'}
      className="rf-dialog"
      onClose={() => { if (!sessionControlBusy) setConfirmDisableTeam(false) }}
      footer={
        <>
          <Button disabled={sessionControlBusy} onClick={() => setConfirmDisableTeam(false)}>
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            variant="primary"
            disabled={sessionControlBusy}
            onClick={() => {
              setConfirmDisableTeam(false)
              void runSessionControl('set-team-mode', { id, enabled: false })
            }}
          >
            {zh ? '确认关闭' : 'Confirm disable'}
          </Button>
        </>
      }
    >
      <p style={{ color: 'var(--ink)' }}>
        {zh
          ? '对话过程中关闭智能体团队协作，将停止共享任务工具和团队协调指令。关闭后可能影响缓存复用、增加后续 token 用量与开销，并影响当前任务的协作效果。'
          : 'Disabling Agent Teams mid-conversation stops shared task tools and team coordination guidance, and may reduce prompt cache reuse.'}
      </p>
    </Modal>
    {renaming && (
      <Modal
        open
        title={zh ? '重命名对话' : 'Rename conversation'}
        closeLabel={zh ? '关闭' : 'Close'}
        className="rf-dialog"
        onClose={() => { if (!renameBusy) setRenaming(null) }}
      >
        <form className="rf-form" onSubmit={e => { e.preventDefault(); void submitRename(renameDraft) }}>
          <label>
            <span>{zh ? '新对话名称' : 'New conversation title'}</span>
            <Input
              aria-label={zh ? '新对话名称' : 'New conversation title'}
              value={renameDraft}
              autoFocus
              maxLength={250}
              placeholder={zh ? '输入新名称（留空恢复平台原标题）' : 'Enter new title (empty to restore native title)'}
              onChange={e => setRenameDraft(e.target.value)}
            />
          </label>
          <small>{zh ? '留空保存可恢复该平台原始标题；修改会立即生效并同步到设备组内所有节点（DSH 同时尝试同步原生标题）。' : 'Leave empty to restore the native title. Changes sync across all paired devices.'}</small>
          <div className="rf-row">
            <Button type="button" size="sm" variant="outline" disabled={renameBusy} onClick={() => void submitRename('')}>
              {zh ? '恢复原名' : 'Restore native'}
            </Button>
            <div className="rf-actions">
              <Button type="button" size="sm" disabled={renameBusy} onClick={() => setRenaming(null)}>
                {zh ? '取消' : 'Cancel'}
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={renameBusy}>
                {renameBusy ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存名称' : 'Save title')}
              </Button>
            </div>
          </div>
        </form>
      </Modal>
    )}
  </section>
}
