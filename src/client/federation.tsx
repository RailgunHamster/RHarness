import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  AgentRole,
  AuditConfig,
  AuditState,
  CollaborationSpace,
  NativeCreation,
  NativeIndex,
  NativeModel,
  NativeSession,
  NativeView,
  RuntimeId,
} from '../app/federation-types.ts'
import { Button, Icon, Input, Modal, SegmentedControl, StateDot, Switch, Tag, useFollowOnResize } from './controls.tsx'
import { DirectoryInput } from './directory-picker.tsx'
import { MarkdownText } from './markdown-view.tsx'
import { formatSmartTimestamp, standaloneFetch, type Lang } from './standalone-api.ts'
import styles from './federation.css?raw'

type Models = { models: NativeModel[] }
type Pane = 'sessions' | 'chat' | 'audit'
type Section = 'chats' | 'spaces' | 'agents'
type Mode = 'steer' | 'queue'
const api = 'federation/'
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const nameOf = (item: NativeSession) => item.title.trim() || item.id
const timestamp = (at: number, lang: Lang) => formatSmartTimestamp(new Date(at).toISOString(), lang)
const Markdown = memo(MarkdownText)

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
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
    zhSummary: '以草稿会话登记，首次发消息时按此处目录、模型与强度启动 agy CLI 并绑定 conversation_id。',
    enSummary: 'Registers a session draft; first message spawns agy CLI with these exact flags and binds its conversation_id.',
    zhDefaults: '未指定模型/强度时使用本机 agy CLI 默认设置；之后可在 agy agentview 查看。',
    enDefaults: 'Unspecified model/effort uses local agy CLI defaults; visible later in agy agentview.',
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
  coordinator: ['协调员', 'Coordinator'],
  assistant: ['助理', 'Assistant'],
}

const ROLE_DESCRIPTIONS: Record<AgentRole, [string, string]> = {
  executor: ['负责实现、执行命令并提交交付，触发自动验收。', 'Implements tasks and submits deliveries for review.'],
  auditor: ['独立核对验收标准与证据，给出通过、返工或请人拍板结论。', 'Independently verifies evidence and issues approve/rework/ask_user verdicts.'],
  designer: ['架构、交互与方案评审；验收标准变更时自动同步，也可一键邀审方案或由执行者通过 MCP 求助。', 'Architecture & UX reviewer; receives requirement syncs and on-demand design reviews.'],
  advisor: ['领域专家与第二意见（如 ChatGPT/Claude 会话）；返工受阻或有技术分歧时一键诊断参考。', 'Domain advisor for second opinions and diagnosing stuck rework loops.'],
  coordinator: ['任务拆解与进度同步；验收标准变更时自动收到同步，可一键汇总多成员进展与下阶段分工。', 'Tracks progress across members; auto-synced on requirement updates.'],
  assistant: ['记录、整理与文档归档；可一键将当前空间目标、动态与验收结论整理为纪要。', 'Summarizes space decisions, criteria, and outcomes into clean notes.'],
}

const ROLE_CONSULT_LABELS: Partial<Record<AgentRole, [string, string]>> = {
  designer: ['审方案', 'Review design'],
  advisor: ['请诊断', 'Consult'],
  coordinator: ['汇总推进', 'Sync plan'],
  assistant: ['整理纪要', 'Summarize'],
}

interface ReworkLimitsValue {
  maxReworks: number
  unlimitedReworks: boolean
  maxDurationMinutes: number
  maxNoProgressRounds: number
  stopCondition: string
}

function formatReworkLimits(
  cfg: { maxReworks: number; unlimitedReworks?: boolean; maxDurationMinutes?: number; maxNoProgressRounds?: number; stopCondition?: string },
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

const FED_NAV_STORAGE_KEY = 'rharness:federation:nav-v1'
interface PersistedFederationNav {
  section?: Section
  id?: string
  spaceId?: string
  pane?: Pane
  deviceFilter?: string
  runtimeFilter?: string
  auditOpen?: boolean
  spaceSidebarOpen?: boolean
}
function readPersistedNav(): PersistedFederationNav {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(FED_NAV_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as PersistedFederationNav
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
function writePersistedNav(nav: PersistedFederationNav): void {
  if (typeof window === 'undefined') return
  try { window.localStorage.setItem(FED_NAV_STORAGE_KEY, JSON.stringify(nav)) } catch {}
}

// Each endpoint returns a complete snapshot. Never append a partial reply or let a slow
// response replace another session. Always fetches the initial snapshot immediately over standard
// HTTP (never blocked by SSE buffering or connection pool limits), and attaches a single
// authenticated SSE stream for live session view updates when supported.
function useSnapshot<T extends NativeIndex | NativeView | Models>(path: string, refresh = 0, paused = false) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string; epoch?: number }>({ path })
  useEffect(() => {
    if (!path || paused) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let consecutiveErrors = 0
    const isView = path.startsWith('view?id=')
    const canStreamView = isView && typeof EventSource !== 'undefined' && typeof ReadableStream !== 'undefined'

    async function load(scheduleNext = true) {
      let delay = path === 'index' ? 6000 : 2000
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25000)])
        const data = await standaloneFetch<T>(api + path, 'GET', undefined, signal)
        if (controller.signal.aborted) return
        if ('running' in data) {
          if (path !== `view?id=${encodeURIComponent(data.id)}`) throw new Error('Session ID mismatch')
          if (data.running) delay = 850
        }
        consecutiveErrors = 0
        setResult({ path, data, epoch: refresh })
      } catch (error) {
        if (!controller.signal.aborted) {
          consecutiveErrors++
          const msg = errorText(error)
          setResult(old => {
            const hasWarm = old.path === path && old.data !== undefined
            if (hasWarm && consecutiveErrors < 2 && /timeout|aborted/i.test(msg)) {
              return old
            }
            return { path, error: msg, data: hasWarm ? old.data : undefined }
          })
        }
      }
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
        if (!res.ok || !res.body) {
          if (!controller.signal.aborted) timer = setTimeout(() => { void load(true) }, 1500)
          return
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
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
                if ('running' in data && path !== `view?id=${encodeURIComponent(data.id)}`) continue
                consecutiveErrors = 0
                setResult({ path, data, epoch: refresh })
              } catch {}
            } else if (evName === 'err') {
              try {
                const payload = JSON.parse(rawData) as { error?: string }
                const msg = payload.error || 'Stream error'
                consecutiveErrors++
                setResult(old => {
                  const hasWarm = old.path === path && old.data !== undefined
                  if (hasWarm && consecutiveErrors < 2 && /timeout|aborted/i.test(msg)) return old
                  return { path, error: msg, data: hasWarm ? old.data : undefined }
                })
              } catch {}
            }
          }
        }
        if (!controller.signal.aborted) {
          timer = setTimeout(() => { void streamViewLoop() }, 1500)
        }
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(() => { void load(true) }, 2000)
      }
    }

    if (canStreamView) {
      // Load initial view immediately over standard HTTP, then keep live via a single SSE stream.
      void load(false).then(() => {
        if (!controller.signal.aborted) void streamViewLoop()
      })
    } else {
      void load(true)
    }

    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, refresh, paused])
  return result.path === path ? { ...result, stale: paused || result.epoch !== refresh } : { path, stale: true }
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
  const devices = index?.devices?.filter(d => d.online) ?? []
  const [deviceId, setDeviceId] = useState(initialDeviceId || index?.localDeviceId || '')
  const [runtime, setRuntime] = useState<RuntimeId>('dsh')
  const modelQuery = deviceId || runtime !== 'dsh'
    ? `models?${new URLSearchParams({ ...(deviceId ? { deviceId } : {}), runtime }).toString()}`
    : 'models'
  const { data, error: modelError } = useSnapshot<Models>(modelQuery)
  const [title, setTitle] = useState(initialTitle ?? '')
  const [cwd, setCwd] = useState(initialCwd ?? '')
  const [choice, setChoice] = useState(''), [effort, setEffort] = useState('')
  const [approvalPolicy, setApprovalPolicy] = useState<NonNullable<NativeCreation['approvalPolicy']> | ''>('')
  const [sandbox, setSandbox] = useState<NonNullable<NativeCreation['sandbox']> | ''>('')
  const [permissionMode, setPermissionMode] = useState<NonNullable<NativeCreation['permissionMode']> | ''>('')
  const [systemPrompt, setSystemPrompt] = useState('')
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
        ...(runtime === 'codex' && approvalPolicy ? { approvalPolicy } : {}),
        ...(runtime === 'codex' && sandbox ? { sandbox } : {}),
        ...(runtime === 'claude' && permissionMode ? { permissionMode } : {}),
        ...(runtime !== 'dsh' && systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
      }
      const { id } = await standaloneFetch<{ id: string }>(api + 'create', 'POST', payload, AbortSignal.timeout(30000))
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
      {devices.length > 1 && <label>{zh ? '目标设备' : 'Device'}
        <select value={deviceId} onChange={e => { setDeviceId(e.target.value); setChoice(''); setEffort('') }}>
          {devices.map(d => <option key={d.deviceId} value={d.deviceId}>{d.deviceName}{d.local ? (zh ? '（本机）' : ' (Local)') : ''}</option>)}
        </select>
      </label>}
      {!!index?.runtimes?.length && <label>{zh ? '智能体平台 (Harness)' : 'Runtime'}
        <select value={runtime} onChange={e => { setRuntime(e.target.value as RuntimeId); setChoice(''); setEffort('') }}>
          {(['dsh', 'codex', 'antigravity', 'claude', 'chatgpt'] as RuntimeId[]).map(rt => {
            const st = index.runtimes?.find(r => r.runtime === rt && (!deviceId || r.deviceId === deviceId))
            return <option key={rt} value={rt}>{RUNTIME_LABELS[rt]}{st ? (st.available ? '' : (zh ? '（未连接）' : ' (offline)')) : ''}</option>
          })}
        </select>
      </label>}
      <div className="rf-role-hint">
        <strong>{spec.protocol}</strong>
        <div>{zh ? spec.zhSummary : spec.enSummary}</div>
        <div>{zh ? spec.zhDefaults : spec.enDefaults}</div>
        {runtimeStatus && !runtimeStatus.available && <div style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{zh ? `当前状态：未连接（${runtimeStatus.detail ?? '不可用'}）` : `Offline: ${runtimeStatus.detail ?? 'unavailable'}`}</div>}
      </div>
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
            onDeviceChange={nextDev => { setDeviceId(nextDev); setChoice(''); setEffort('') }}
          />
        </label>
        <label>{zh ? '模型' : 'Model'}<select value={choice} onChange={e => { setChoice(e.target.value); setEffort('') }}>
          <option value="">{defaults}</option>
          {data?.models.map((model, i) => <option key={i} value={i}>{model.name || model.id} · {model.provider}</option>)}
        </select></label>
        {!!selected?.efforts.length && <label>{zh ? '推理强度' : 'Reasoning effort'}<select value={effort} onChange={e => setEffort(e.target.value)}>
          <option value="">{defaults}</option>{selected.efforts.map(value => <option key={value}>{value}</option>)}
        </select></label>}

        {runtime === 'codex' && (
          <div className="rf-limits-grid">
            <label>{zh ? 'Codex 审批策略 (approvalPolicy)' : 'Codex approvalPolicy'}
              <select aria-label="codex-approval-policy" value={approvalPolicy} onChange={e => setApprovalPolicy(e.target.value as typeof approvalPolicy)}>
                <option value="">{zh ? '沿用 ~/.codex/config.toml 默认' : 'Inherit ~/.codex/config.toml'}</option>
                <option value="on-request">on-request（按需确认）</option>
                <option value="on-failure">on-failure（失败时确认）</option>
                <option value="untrusted">untrusted（非信任命令确认）</option>
                <option value="never">never（全自动不询问）</option>
              </select>
            </label>
            <label>{zh ? 'Codex 沙箱权限 (sandbox)' : 'Codex sandbox'}
              <select aria-label="codex-sandbox" value={sandbox} onChange={e => setSandbox(e.target.value as typeof sandbox)}>
                <option value="">{zh ? '沿用 Codex 默认沙箱' : 'Inherit Codex default'}</option>
                <option value="read-only">read-only（只读）</option>
                <option value="workspace-write">workspace-write（工作区可写）</option>
                <option value="danger-full-access">danger-full-access（完全访问）</option>
              </select>
            </label>
          </div>
        )}

        {runtime === 'claude' && (
          <label>{zh ? 'Claude Code 权限模式 (--permission-mode)' : 'Claude permissionMode'}
            <select aria-label="claude-permission-mode" value={permissionMode} onChange={e => setPermissionMode(e.target.value as typeof permissionMode)}>
              <option value="">{zh ? '沿用本机 Claude Code 默认' : 'Inherit local default'}</option>
              <option value="default">default（标准交互）</option>
              <option value="acceptEdits">acceptEdits（自动允许文件编辑）</option>
              <option value="plan">plan（只读规划模式）</option>
              <option value="dontAsk">dontAsk（无询问自动拒绝未授权）</option>
              <option value="bypassPermissions">bypassPermissions（跳过权限检查）</option>
            </select>
          </label>
        )}

        {(runtime === 'codex' || runtime === 'claude' || runtime === 'antigravity') && (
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

        <div className="rf-create-spec">
          <strong>{zh ? '创建参数透明确认' : 'Exact creation parameters'}</strong>
          <dl className="rf-create-spec-grid">
            <dt>{zh ? '目标节点 / 平台' : 'Target'}</dt>
            <dd>{`${currentDevice?.deviceName || (zh ? '本机' : 'Local')} · ${RUNTIME_LABELS[runtime]} (${spec.protocol})`}</dd>
            <dt>{zh ? '工作目录' : 'CWD'}</dt>
            <dd>{cwd.trim() || (zh ? '跟随该平台默认目录' : 'Runtime default')}</dd>
            <dt>{zh ? '模型 / 强度' : 'Model'}</dt>
            <dd>{selected ? `${selected.provider}/${selected.id}${effort ? ` · effort=${effort}` : ''}` : (zh ? '跟随该平台默认模型' : 'Runtime default')}</dd>
            {runtime === 'codex' && <>
              <dt>{zh ? '审批 / 沙箱' : 'Policy'}</dt>
              <dd>{`approval=${approvalPolicy || 'config.toml 默认'} · sandbox=${sandbox || 'config.toml 默认'}`}</dd>
            </>}
            {runtime === 'claude' && <>
              <dt>{zh ? '权限模式' : 'Permission'}</dt>
              <dd>{permissionMode || 'CLI 默认'}</dd>
            </>}
            {runtime !== 'dsh' && systemPrompt.trim() && <>
              <dt>{zh ? '附加指令' : 'Instructions'}</dt>
              <dd>{systemPrompt.trim().slice(0, 120)}{systemPrompt.trim().length > 120 ? '…' : ''}</dd>
            </>}
          </dl>
        </div>

        {modelError && <p role="alert">{zh ? '模型列表不可用，可使用默认设置。' : 'Model list unavailable. Defaults are still available.'} {modelError}</p>}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy}>{busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建会话' : 'Create session')}</Button>
      </>}
    </form>
  </Modal>
}

function CreateSpaceModal({ index, zh, close, created, reload, onOpenAgents }: {
  index: NativeIndex
  zh: boolean
  close: () => void
  created: (spaceId: string) => void
  reload: () => void
  onOpenAgents?: () => void
}) {
  const [name, setName] = useState('')
  const [goal, setGoal] = useState('')
  const [cwd, setCwd] = useState('')
  const [executor, setExecutor] = useState('')
  const [auditor, setAuditor] = useState('')
  const [extras, setExtras] = useState<Array<{ sessionRef: string; role: AgentRole }>>([])
  const [createdLocally, setCreatedLocally] = useState<NativeSession[]>([])
  const [creatingFor, setCreatingFor] = useState<{ kind: 'executor' | 'auditor' | 'extra'; index?: number; role: AgentRole } | null>(null)
  const [criteriaText, setCriteriaText] = useState('')
  const [autoReview, setAutoReview] = useState(true)
  const [limits, setLimits] = useState<ReworkLimitsValue>({
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    stopCondition: '',
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const allSessions = (() => {
    const map = new Map<string, NativeSession>()
    for (const s of [...createdLocally, ...index.sessions]) if (!map.has(s.id)) map.set(s.id, s)
    return [...map.values()]
  })()
  const optionLabel = (s: NativeSession) =>
    `${s.deviceName ? `[${s.deviceName}] ` : ''}${RUNTIME_LABELS[s.runtime ?? 'dsh']} · ${nameOf(s)}${s.model ? ` (${s.model})` : ''}`
  const execDeviceId = allSessions.find(s => s.id === executor)?.deviceId ?? index.localDeviceId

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
    if (creatingFor?.kind === 'executor') setExecutor(newId)
    else if (creatingFor?.kind === 'auditor') setAuditor(newId)
    else if (creatingFor?.kind === 'extra' && creatingFor.index !== undefined) {
      const targetIdx = creatingFor.index
      setExtras(list => list.map((x, i) => i === targetIdx ? { ...x, sessionRef: newId } : x))
    }
    setCreatingFor(null)
    reload()
  }

  async function submit() {
    if (busy || !name.trim() || !goal.trim() || !executor) return
    setBusy(true); setError('')
    try {
      const participants = [
        { sessionRef: executor, role: 'executor' as AgentRole },
        ...(auditor && auditor !== executor ? [{ sessionRef: auditor, role: 'auditor' as AgentRole }] : []),
        ...extras.filter(x => x.sessionRef && x.sessionRef !== executor && x.sessionRef !== auditor),
      ]
      const criteria = criteriaText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      const res = await standaloneFetch<{ ok: boolean; space: CollaborationSpace }>(api + 'space-create', 'POST', {
        name: name.trim(),
        goal: goal.trim(),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        participants,
        criteria,
        rules: {
          autoReview,
          maxReworks: limits.maxReworks,
          ...(limits.unlimitedReworks ? { unlimitedReworks: true } : {}),
          ...(limits.maxDurationMinutes > 0 ? { maxDurationMinutes: limits.maxDurationMinutes } : {}),
          ...(limits.maxNoProgressRounds > 0 ? { maxNoProgressRounds: limits.maxNoProgressRounds } : {}),
          ...(limits.stopCondition.trim() ? { stopCondition: limits.stopCondition.trim() } : {}),
          syncRequirements: true,
          askOnConflict: true,
        },
      }, AbortSignal.timeout(30000))
      created(res.space.id)
    } catch (e) { setError(errorText(e)); setBusy(false) }
  }

  return <>
    <Modal open title={zh ? '新建协作空间' : 'New collaboration space'} closeLabel={zh ? '关闭' : 'Close'}
      onClose={() => { if (!busy) close() }} className="rf-dialog">
      <form className="rf-form" onSubmit={e => { e.preventDefault(); void submit() }}>
        <label>{zh ? '空间名称' : 'Space name'}<Input required placeholder={zh ? '例如：RHarness 前端重构' : 'Example: Frontend redesign'} value={name} onChange={e => setName(e.target.value)} /></label>
        <label>{zh ? '任务目标' : 'Goal'}<textarea required rows={3} placeholder={zh ? '描述本次需要交付的完整目标' : 'Describe the full deliverable'} value={goal} onChange={e => setGoal(e.target.value)} /></label>
        <label>{zh ? '工作目录（可选）' : 'Working directory (optional)'}
          <DirectoryInput
            value={cwd}
            onChange={setCwd}
            placeholder="D:\git\..."
            zh={zh}
            deviceId={execDeviceId}
            devices={index.devices}
          />
        </label>
        <label>{zh ? '执行者（选择已有会话，或直接新建）' : 'Executor session'}
          <div className="rf-select-with-new">
            <select required value={executor} onChange={e => setExecutor(e.target.value)}>
              <option value="">{zh ? '选择执行会话' : 'Select executor session'}</option>
              {allSessions.map(s => <option key={s.id} value={s.id}>{optionLabel(s)}</option>)}
            </select>
            <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'executor', role: 'executor' })}>
              {zh ? '＋ 新建' : '+ New'}
            </Button>
          </div>
        </label>
        <label>{zh ? '独立审计员（可选，交付时自动验收）' : 'Independent auditor (optional)'}
          <div className="rf-select-with-new">
            <select value={auditor} onChange={e => setAuditor(e.target.value)}>
              <option value="">{zh ? '暂不绑定审计员' : 'None'}</option>
              {allSessions.filter(s => s.id !== executor).map(s => <option key={s.id} value={s.id}>{optionLabel(s)}</option>)}
            </select>
            <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'auditor', role: 'auditor' })}>
              {zh ? '＋ 新建' : '+ New'}
            </Button>
          </div>
        </label>
        {extras.map((item, idx) => <div key={idx} className="rf-form" style={{ gap: 4 }}>
          <div className="rf-row">
            <select value={item.role} onChange={e => setExtras(list => list.map((x, i) => i === idx ? { ...x, role: e.target.value as AgentRole } : x))}>
              {(['designer', 'advisor', 'coordinator', 'assistant'] as AgentRole[]).map(r => <option key={r} value={r}>{ROLE_LABELS[r][zh ? 0 : 1]}</option>)}
            </select>
            <select value={item.sessionRef} onChange={e => setExtras(list => list.map((x, i) => i === idx ? { ...x, sessionRef: e.target.value } : x))}>
              <option value="">{zh ? '选择会话' : 'Select session'}</option>
              {allSessions.filter(s => s.id !== executor && s.id !== auditor).map(s => <option key={s.id} value={s.id}>{optionLabel(s)}</option>)}
            </select>
            <Button type="button" size="sm" variant="outline" onClick={() => setCreatingFor({ kind: 'extra', index: idx, role: item.role })}>
              {zh ? '＋ 新建' : '+ New'}
            </Button>
            <Button size="sm" onClick={() => setExtras(list => list.filter((_, i) => i !== idx))}>{zh ? '移除' : 'Remove'}</Button>
          </div>
          <small>{ROLE_DESCRIPTIONS[item.role][zh ? 0 : 1]}</small>
        </div>)}
        <Button size="sm" variant="outline" onClick={() => setExtras(list => [...list, { sessionRef: '', role: 'designer' }])}>
          {zh ? '＋ 添加其他角色（设计师 / 顾问 / 协调员 / 助理）' : '+ Add participant role'}
        </Button>
        <label>{zh ? '初始验收标准（每行一条，可随时增删或由审计员通过 MCP 更新）' : 'Acceptance criteria (one per line)'}
          <textarea rows={3} placeholder={zh ? '核对测试全部通过\n保留已有配置与历史数据' : 'All tests pass\nPreserve existing data'} value={criteriaText} onChange={e => setCriteriaText(e.target.value)} />
        </label>
        <div className="rf-row"><strong>{zh ? '自动审计与返工控制' : 'Automatic review & rework control'}</strong><Switch label="auto" checked={autoReview} onChange={setAutoReview} /></div>
        {autoReview && <ReworkLimitsEditor value={limits} onChange={setLimits} zh={zh} />}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !name.trim() || !goal.trim() || !executor}>
          {busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '开始协作' : 'Create space')}
        </Button>
      </form>
    </Modal>
    {creatingFor && (
      <CreateSession
        index={index}
        zh={zh}
        initialCwd={cwd}
        initialDeviceId={execDeviceId}
        initialRole={creatingFor.role}
        initialTitle={name.trim() ? `${name.trim()} · ${ROLE_LABELS[creatingFor.role][zh ? 0 : 1]}` : ''}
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
  s: { id: string; nativeSessionId?: string; runtime?: RuntimeId; url?: string; cwd?: string },
  fallbackUrl?: string,
) {
  const nativeId = nativeSessionIdOf(s)
  const rt = s.runtime ?? 'dsh'
  const deepLink = s.url || (rt === 'codex' ? `codex://threads/${nativeId}` : rt === 'dsh' && fallbackUrl ? `${fallbackUrl}/#rh-session=${encodeURIComponent(nativeId)}` : '')
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const rharnessLink = origin ? `${origin}/#federation?session=${encodeURIComponent(s.id)}` : ''
  return {
    'data-ctx-session-ref': s.id,
    'data-ctx-native-id': nativeId,
    'data-ctx-runtime': RUNTIME_LABELS[rt],
    ...(deepLink ? { 'data-ctx-deep-link': deepLink } : {}),
    ...(rharnessLink ? { 'data-ctx-rharness-link': rharnessLink } : {}),
    ...(s.cwd ? { 'data-ctx-cwd': s.cwd } : {}),
  }
}

function parseSessionFromHash(): string {
  if (typeof window === 'undefined') return ''
  const match = /^#federation\?(.*)$/i.exec(window.location.hash)
  if (!match) return ''
  return new URLSearchParams(match[1]).get('session')?.trim() ?? ''
}

function parseSpaceFromHash(): string {
  if (typeof window === 'undefined') return ''
  const match = /^#spaces\?(.*)$/i.exec(window.location.hash)
  if (!match) return ''
  return new URLSearchParams(match[1]).get('space')?.trim() ?? ''
}

function History({ view, lang }: { view: NativeView; lang: Lang }) {
  const zh = lang === 'zh', feed = useRef<HTMLDivElement>(null), navRef = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  const [searchText, setSearchText] = useState('')
  const [matchCursor, setMatchCursor] = useState(0)
  const [navOpen, setNavOpen] = useState(false)
  const [flashSeq, setFlashSeq] = useState<number | null>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const runtimeLabel = RUNTIME_LABELS[view.runtime ?? 'dsh']
  useFollowOnResize(feed, follow)

  const trimmedSearch = searchText.trim().toLowerCase()
  const matchedSeqs = trimmedSearch
    ? view.messages.filter(m => m.text.toLowerCase().includes(trimmedSearch)).map(m => m.seq)
    : []
  const activeMatchIdx = matchedSeqs.length ? ((matchCursor % matchedSeqs.length) + matchedSeqs.length) % matchedSeqs.length : -1
  const activeMatchSeq = activeMatchIdx >= 0 ? matchedSeqs[activeMatchIdx] : undefined

  const userTurns = view.messages.filter(m => m.role === 'user')

  const jumpToSeq = (seq: number) => {
    setFollow(false)
    setNavOpen(false)
    const node = feed.current?.querySelector<HTMLElement>(`article[data-seq="${seq}"]`)
    if (node) {
      node.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      setFlashSeq(seq)
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlashSeq(null), 1800)
    }
  }

  useEffect(() => {
    setMatchCursor(0)
  }, [trimmedSearch, view.id])

  useEffect(() => {
    if (activeMatchSeq !== undefined) {
      setFollow(false)
      const node = feed.current?.querySelector<HTMLElement>(`article[data-seq="${activeMatchSeq}"]`)
      node?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    }
  }, [activeMatchSeq])

  useEffect(() => {
    if (!navOpen) return
    const dismiss = (e: MouseEvent) => {
      if (!navRef.current?.contains(e.target as Node)) setNavOpen(false)
    }
    window.addEventListener('mousedown', dismiss)
    return () => window.removeEventListener('mousedown', dismiss)
  }, [navOpen])

  useLayoutEffect(() => {
    if (follow && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [view.cursor, view.live, view.messages.length, follow])

  return <div className="rf-thread">
    {view.messages.length > 0 && (
      <div className="rf-history-bar">
        <div className="rf-history-search">
          <input
            type="search"
            aria-label={zh ? '搜索对话内容' : 'Search conversation'}
            placeholder={zh ? '🔍 搜索当前对话…' : '🔍 Search in chat…'}
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && matchedSeqs.length) {
                e.preventDefault()
                setMatchCursor(c => c + (e.shiftKey ? -1 : 1))
              } else if (e.key === 'Escape') {
                setSearchText('')
              }
            }}
          />
          {trimmedSearch && (
            <>
              <small aria-live="polite">{matchedSeqs.length ? `${activeMatchIdx + 1}/${matchedSeqs.length}` : '0/0'}</small>
              <Button size="sm" variant="ghost" disabled={!matchedSeqs.length} title={zh ? '上一条匹配' : 'Previous match'} onClick={() => setMatchCursor(c => c - 1)}>↑</Button>
              <Button size="sm" variant="ghost" disabled={!matchedSeqs.length} title={zh ? '下一条匹配' : 'Next match'} onClick={() => setMatchCursor(c => c + 1)}>↓</Button>
              <Button size="sm" variant="ghost" title={zh ? '清除搜索' : 'Clear search'} onClick={() => setSearchText('')}>×</Button>
            </>
          )}
        </div>
        <div className="rf-history-nav-wrap" ref={navRef}>
          <Button
            size="sm"
            variant="outline"
            aria-expanded={navOpen}
            disabled={!userTurns.length}
            onClick={() => setNavOpen(v => !v)}
          >
            📍 {zh ? `提问导航 (${userTurns.length})` : `Prompts (${userTurns.length})`}
          </Button>
          {navOpen && (
            <div className="rf-turn-popover" role="region" aria-label={zh ? '提问导航目录' : 'Prompt navigator'}>
              <div className="rf-turn-popover-head">
                <strong>{zh ? `共 ${userTurns.length} 条提问（点击跳转）` : `${userTurns.length} prompts`}</strong>
                <div className="rf-actions">
                  <Button size="sm" variant="ghost" onClick={() => { setFollow(false); setNavOpen(false); if (feed.current) feed.current.scrollTop = 0 }}>
                    {zh ? '顶部' : 'Top'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => { setFollow(true); setNavOpen(false); if (feed.current) feed.current.scrollTop = feed.current.scrollHeight }}>
                    {zh ? '最新' : 'Bottom'}
                  </Button>
                </div>
              </div>
              <div className="rf-turn-list">
                {userTurns.map((m, idx) => {
                  const isRh = Boolean(m.requestId && m.text.startsWith('[RH:') && m.text.split('\n', 1)[0]?.includes(m.requestId))
                  const preview = m.text.replace(/\s+/g, ' ').trim().slice(0, 72)
                  return (
                    <button key={m.seq} type="button" className="rf-turn-item" title={m.text.slice(0, 240)} onClick={() => jumpToSeq(m.seq)}>
                      <strong>#{idx + 1}</strong>
                      <span>{isRh ? `[RH] ${preview}` : preview}</span>
                      <time>{timestamp(m.at, lang)}</time>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    )}
    <div className="rf-history" ref={feed} aria-label={zh ? '会话历史' : 'Message history'} tabIndex={0}
      onScroll={({ currentTarget: el }) => setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 48)}>
      {view.hasMore && <p>{zh ? '仅显示近期消息，完整历史请在官方客户端查看。' : 'Recent messages only. Open the native client for full history.'}</p>}
      {!view.messages.length && !view.running && !view.live && <div className="rf-empty"><Icon name="message" size={24} />
        {zh ? '发送第一条消息，开始会话。' : 'Send a message to start this session.'}</div>}
      {view.messages.map(m => {
        const isHit = trimmedSearch ? matchedSeqs.includes(m.seq) : false
        const matchState = m.seq === activeMatchSeq ? 'active' : isHit ? 'hit' : undefined
        return <article key={m.seq} data-seq={m.seq} data-role={m.role} data-match={matchState} data-flash={flashSeq === m.seq ? 'true' : undefined} data-ctx-message-text={m.text}>
          <div className="rf-byline"><strong>{m.role === 'user' ? (m.requestId && m.text.startsWith('[RH:') && m.text.split('\n', 1)[0]?.includes(m.requestId) ? 'RHarness' : zh ? '你' : 'You') : runtimeLabel}</strong><time>{timestamp(m.at, lang)}</time></div>
          <Markdown text={m.text} idPrefix={`rf-${m.seq}`} basePath={view.cwd} sourceNode={view.deviceName} />
        </article>
      })}
      {(view.running || view.live) && <article className="rf-live" data-ctx-message-text={view.live}>
        <div className="rf-byline"><strong>{runtimeLabel}</strong><StateDot state="ongoing" />{view.live ? (zh ? '回复中' : 'Responding') : (zh ? '执行中' : 'Working')}</div>
        {view.live && <Markdown text={view.live} idPrefix="rf-live" basePath={view.cwd} sourceNode={view.deviceName} />}
      </article>}
    </div>
    {!follow && <Button size="sm" className="rf-latest" variant="outline" icon={<Icon name="chevron-down" />} onClick={() => setFollow(true)}>
      {zh ? '回到最新' : 'Jump to latest'}</Button>}
  </div>
}

type Post = (endpoint: string, body: object) => Promise<boolean>

function Decision({ binding, zh, disabled, post }: { binding: AuditState; zh: boolean; disabled: boolean; post: Post }) {
  const [text, setText] = useState('')
  return <div className="rf-decision rf-form">
    <Markdown text={binding.question!} idPrefix="rf-question" />
    <textarea rows={3} aria-label={zh ? '你的决定' : 'Your decision'} value={text} onChange={e => setText(e.target.value)} />
    <Button variant="primary" disabled={disabled || !text.trim()} onClick={() => void post('action', { executor: binding.executor, action: 'answer', text: text.trim() })}>
      {zh ? '提交决定' : 'Send decision'}</Button>
  </div>
}

function AuditPanel({ id, index, lang, disabled, idle, open, openSpace, openAgents, reload, post }: {
  id: string; index: NativeIndex; lang: Lang; disabled: boolean; idle: boolean; open: (id: string) => void; openSpace: (spaceId: string) => void; openAgents?: () => void; reload?: () => void; post: Post
}) {
  const zh = lang === 'zh'
  const [auditor, setAuditor] = useState(''), [prompt, setPrompt] = useState('')
  const [creatingAuditor, setCreatingAuditor] = useState(false)
  const [createdAuditors, setCreatedAuditors] = useState<NativeSession[]>([])
  const [auto, setAuto] = useState(false)
  const [limits, setLimits] = useState<ReworkLimitsValue>({
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    stopCondition: '',
  })
  const [confirm, setConfirm] = useState(false), [editing, setEditing] = useState('')
  const binding = index.bindings.find(b => b.executor === id || b.auditor === id)
  const linkedSpace = index.spaces?.find(s => s.participants.some(p => p.sessionRef === id))
  const currentSession = index.sessions.find(s => s.id === id)

  if (!binding || (binding.executor === id && editing === binding.auditor)) {
    const occupied = new Set(index.bindings.flatMap(b => [b.executor, b.auditor]))
    const mergedSessions = (() => {
      const m = new Map<string, NativeSession>()
      for (const s of [...createdAuditors, ...index.sessions]) if (!m.has(s.id)) m.set(s.id, s)
      return [...m.values()]
    })()
    const options = mergedSessions.filter(s => s.id !== id && !occupied.has(s.id))
    const target = binding?.auditor ?? options.find(s => s.id === auditor)?.id
    const autoLabel = zh ? '自动审计与返工' : 'Automatic review & rework'
    return <>
      <form className="rf-form" onSubmit={async e => {
        e.preventDefault()
        const payload: AuditConfig = {
          executor: id,
          auditor: target!,
          prompt: prompt.trim(),
          auto,
          maxReworks: auto ? limits.maxReworks : 0,
          ...(auto && limits.unlimitedReworks ? { unlimitedReworks: true } : {}),
          ...(auto && limits.maxDurationMinutes > 0 ? { maxDurationMinutes: limits.maxDurationMinutes } : {}),
          ...(auto && limits.maxNoProgressRounds > 0 ? { maxNoProgressRounds: limits.maxNoProgressRounds } : {}),
          ...(auto && limits.stopCondition.trim() ? { stopCondition: limits.stopCondition.trim() } : {}),
        }
        if (target && !disabled && await post('bind', payload)) setEditing('')
      }}>
        {linkedSpace && <div className="rf-peer">
          <small>{zh ? '所属协作空间' : 'Space'}</small>
          <strong>{linkedSpace.name}</strong>
          <Button size="sm" variant="outline" onClick={() => openSpace(linkedSpace.id)}>{zh ? '打开协作空间' : 'Open space'}</Button>
        </div>}
        {binding ? <p>{zh ? '保存后将作废上次审计结论。' : 'Saving will invalidate the previous review.'}</p> : <>
          <p>{zh ? '当前会话负责执行。可跨平台、跨设备选择或直接新建一个主会话作为独立审计员。' : 'This session does the work. Choose or create another main session across any runtime or device as auditor.'}</p>
          <label>{zh ? '审计员' : 'Auditor'}
            <div className="rf-select-with-new">
              <select value={target ?? ''} onChange={e => setAuditor(e.target.value)}>
                <option value="">{zh ? '选择会话' : 'Choose a session'}</option>
                {options.map(s => <option key={s.id} value={s.id}>{`${s.runtime ? RUNTIME_LABELS[s.runtime] + ' · ' : ''}${nameOf(s)} · ${s.id.slice(-6)}`}</option>)}
              </select>
              <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setCreatingAuditor(true)}>
                {zh ? '＋ 新建' : '+ New'}
              </Button>
            </div>
          </label>
          {!options.length && <p>{zh ? '暂无其他未绑定的会话，可点击右侧「＋ 新建」直接创建。' : 'No other unbound session. Click "+ New" to create one.'}</p>}
        </>}
        <label>{zh ? '补充审核要求' : 'Extra review criteria'}<textarea rows={4} placeholder={zh ? '例如：核对测试结果与回滚步骤' : 'Example: check tests and rollback steps'}
          value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
        <p>{zh ? '送审会把本轮用户原文（含中途引导）、交付答复和审核要求发往所选会话及其模型服务。' : 'Review shares this turn’s user messages, delivery and criteria with the selected session and its model provider.'}</p>
        <div className="rf-row"><strong>{autoLabel}</strong><Switch label={autoLabel} checked={auto} onChange={setAuto} /></div>
        <p>{auto ? (zh ? '执行者在交付末尾单独写一行 [RH:DELIVER]（或调用 MCP rh_submit_delivery）才会触发审计。' : 'Only a final line of [RH:DELIVER] triggers review, not ordinary chat.')
          : (zh ? '仅手动提交验收，不自动返工。' : 'Submit for review manually. No automatic rework.')}</p>
        {auto && <ReworkLimitsEditor value={limits} onChange={setLimits} zh={zh} />}
        <Button variant="primary" type="submit" disabled={!target || disabled}>{binding ? (zh ? '保存设置' : 'Save changes') : (zh ? '绑定审计员' : 'Bind auditor')}</Button>
        {binding && <Button onClick={() => setEditing('')}>{zh ? '取消' : 'Cancel'}</Button>}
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
  const { executor, phase, question, round, log } = binding
  const reviewing = id === binding.auditor, other = reviewing ? executor : binding.auditor
  const peer = index.sessions.find(s => s.id === other)
  const status = phases[phase]
  const action = (action: 'submit' | 'pause' | 'resume' | 'unbind') => post('action', { executor, action })
  return <div className="rf-form">
    {linkedSpace && <div className="rf-peer">
      <small>{zh ? '所属协作空间' : 'Space'}</small>
      <strong>{linkedSpace.name}</strong>
      <Button size="sm" variant="outline" onClick={() => openSpace(linkedSpace.id)}>{zh ? '打开协作空间' : 'Open space'}</Button>
    </div>}
    <div className="rf-row"><Tag tone={status[2]}>{status[zh ? 0 : 1]}</Tag><small>{zh ? `返工 ${round} 次` : `${round} reworks`}</small></div>
    <div className="rf-peer">
      <small>{reviewing ? (zh ? '执行者' : 'Executor') : (zh ? '审计员' : 'Auditor')}</small><strong>{peer ? nameOf(peer) : other}</strong>
      <Button size="sm" variant="outline" icon={<Icon name={reviewing ? 'chevron-left' : 'message'} />} onClick={() => open(other)}>
        {reviewing ? (zh ? '返回执行会话' : 'Back to executor') : (zh ? '与审计员交流' : 'Chat with auditor')}</Button>
    </div>
    {phase === 'asked' && question && <Decision key={`${round}:${question}`} binding={binding} zh={zh} disabled={disabled} post={post} />}
    <p>{binding.auto ? (zh ? `自动审计 · ${formatReworkLimits(binding, zh)}` : `Automatic review · ${formatReworkLimits(binding, zh)}`)
      : (zh ? '手动提交 · 不自动返工' : 'Manual review · no automatic rework')}</p>
    {binding.auto && <p>{zh ? '交付末尾单独一行 [RH:DELIVER] 触发审计。' : 'Only a final [RH:DELIVER] line triggers review.'}</p>}
    {binding.prompt && <details><summary>{zh ? '审核要求' : 'Review criteria'}</summary><p>{binding.prompt}</p></details>}
    {!reviewing && <>
      <Button variant="outline" size="sm" disabled={disabled} icon={<Icon name="settings" />} onClick={() => {
        setPrompt(binding.prompt)
        setAuto(binding.auto)
        setLimits({
          maxReworks: binding.maxReworks,
          unlimitedReworks: Boolean(binding.unlimitedReworks),
          maxDurationMinutes: binding.maxDurationMinutes ?? 0,
          maxNoProgressRounds: binding.maxNoProgressRounds ?? 0,
          stopCondition: binding.stopCondition ?? '',
        })
        setEditing(binding.auditor)
      }}>{zh ? '修改审计设置' : 'Edit review settings'}</Button>
      <Button variant="primary" disabled={disabled || !idle || ['paused', 'reviewing', 'asked'].includes(phase)} onClick={() => void action('submit')}>
        {zh ? '提交验收' : 'Submit for review'}</Button>
      <div className="rf-row">
        <Button size="sm" disabled={disabled} icon={<Icon name={phase === 'paused' ? 'play' : 'pause'} />} onClick={() => void action(phase === 'paused' ? 'resume' : 'pause')}>
          {phase === 'paused' ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause')}</Button>
        <Button size="sm" disabled={disabled} onClick={() => setConfirm(true)}>{zh ? '解除绑定' : 'Unbind'}</Button>
      </div>
      <Modal open={confirm} title={zh ? '解除审计员绑定？' : 'Unbind this auditor?'} closeLabel={zh ? '关闭' : 'Close'} className="rf-dialog"
        onClose={() => setConfirm(false)} footer={<><Button onClick={() => setConfirm(false)}>{zh ? '取消' : 'Cancel'}</Button>
          <Button variant="primary" disabled={disabled} onClick={() => { setConfirm(false); void action('unbind') }}>{zh ? '确认解除' : 'Confirm unbind'}</Button></>} />
    </>}
    <strong className="rf-log-head">{zh ? '审计记录' : 'Review history'}</strong>
    {log.length ? <ol className="rf-log">{[...log].reverse().map((item, i) => <li key={`${item.at}-${i}`}>
      <time>{timestamp(item.at, lang)}</time><div>{item.text}</div></li>)}</ol> : <p>{zh ? '尚无记录' : 'No reviews yet'}</p>}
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

function SpacesWorkspace({ index, lang, activeSpaceId, setActiveSpaceId, sidebarOpen, setSidebarOpen, openChat, openAgents, reload, post }: {
  index: NativeIndex
  lang: Lang
  activeSpaceId: string
  setActiveSpaceId: (id: string) => void
  sidebarOpen: boolean
  setSidebarOpen: (next: boolean) => void
  openChat: (sessionRef: string) => void
  openAgents: () => void
  reload: () => void
  post: Post
}) {
  const zh = lang === 'zh'
  const spaces = index.spaces ?? []
  const space = spaces.find(s => s.id === activeSpaceId) ?? spaces[0]
  const [creating, setCreating] = useState(false)
  const [creatingMember, setCreatingMember] = useState(false)
  const [relayTarget, setRelayTarget] = useState('all')
  const [relayText, setRelayText] = useState('')
  const [newCriterion, setNewCriterion] = useState('')
  const [answerText, setAnswerText] = useState('')
  const [addRef, setAddRef] = useState('')
  const [addRole, setAddRole] = useState<AgentRole>('advisor')
  const [busy, setBusy] = useState(false)
  const [editingRules, setEditingRules] = useState(false)
  const [spaceAuto, setSpaceAuto] = useState(true)
  const [spaceLimits, setSpaceLimits] = useState<ReworkLimitsValue>({
    maxReworks: 2,
    unlimitedReworks: false,
    maxDurationMinutes: 0,
    maxNoProgressRounds: 0,
    stopCondition: '',
  })

  useEffect(() => {
    setEditingRules(false)
  }, [space?.id])

  const openRulesEditor = () => {
    if (!space) return
    setSpaceAuto(space.rules.autoReview)
    setSpaceLimits({
      maxReworks: space.rules.maxReworks,
      unlimitedReworks: Boolean(space.rules.unlimitedReworks),
      maxDurationMinutes: space.rules.maxDurationMinutes ?? 0,
      maxNoProgressRounds: space.rules.maxNoProgressRounds ?? 0,
      stopCondition: space.rules.stopCondition ?? '',
    })
    setEditingRules(true)
  }

  const runAction = async (body: object) => {
    setBusy(true)
    try { return await post('space-action', body) }
    finally { setBusy(false) }
  }

  return <div className="rf-grid" data-pane="chat" data-audit-open={sidebarOpen ? 'true' : 'false'}>
    <aside className="rf-sessions">
      <header className="rf-row">
        <h2>{zh ? '协作空间' : 'Spaces'}</h2>
        <Button size="sm" icon={<Icon name="refresh" />} onClick={reload}>{zh ? '刷新' : 'Refresh'}</Button>
      </header>
      <Button variant="primary" icon={<Icon name="plus" />} onClick={() => setCreating(true)}>{zh ? '新建协作空间' : 'New space'}</Button>
      <div className="rf-list">
        {!spaces.length && <p>{zh ? '还没有协作空间。点击上方按钮组合任意设备与平台的原生会话。' : 'No spaces yet. Create one to connect native sessions.'}</p>}
        {spaces.map(s => {
          const ph = phases[s.phase]
          return <button type="button" key={s.id} aria-current={s.id === space?.id} className="rf-session" data-ctx-space-id={s.id} onClick={() => setActiveSpaceId(s.id)}>
            <StateDot state={s.phase === 'reviewing' || s.phase === 'reworking' ? 'ongoing' : s.phase === 'approved' ? 'done' : s.phase === 'error' ? 'error' : 'idle'} />
            <span>{s.name}</span>
            <small>{ph[zh ? 0 : 1]} · {s.participants.length} {zh ? '位成员' : 'members'} · {zh ? `返工 ${s.round} 次` : `${s.round} reworks`}</small>
          </button>
        })}
      </div>
    </aside>

    <section className="rf-chat">
      {!space ? <div className="rf-empty">
        <Icon name="team" size={32} />
        <h2>{zh ? '跨平台智能体协作空间' : 'Cross-platform Agent Spaces'}</h2>
        <p>{zh ? '把 DSH、Codex、Antigravity、Claude Code、ChatGPT 的真实会话编组成独立分工的协作团队。' : 'Combine real DSH, Codex, Antigravity, Claude and ChatGPT sessions into a collaborative space.'}</p>
        <Button variant="primary" icon={<Icon name="plus" />} onClick={() => setCreating(true)}>{zh ? '新建协作空间' : 'New space'}</Button>
      </div> : <>
        <header className="rf-row" data-ctx-space-id={space.id}>
          <div className="rf-heading">
            <h2>{space.name}</h2>
            <small>{[space.cwd, `${space.participants.length} ${zh ? '位参与者' : 'participants'}`, `${zh ? '返工' : 'Reworks'} ${space.round} · ${formatReworkLimits(space.rules, zh)}`].filter(Boolean).join(' · ')}</small>
          </div>
          <Tag tone={phases[space.phase][2]}>{phases[space.phase][zh ? 0 : 1]}</Tag>
          <div className="rf-actions">
            <Button size="sm" variant="primary" disabled={busy || space.phase === 'paused'} onClick={() => void runAction({ spaceId: space.id, action: 'submit' })}>
              {zh ? '提交验收' : 'Submit review'}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void runAction({ spaceId: space.id, action: space.phase === 'paused' ? 'resume' : 'pause' })}>
              {space.phase === 'paused' ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause')}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => { void runAction({ spaceId: space.id, action: 'delete' }).then(ok => { if (ok) setActiveSpaceId('') }) }}>
              {zh ? '删除' : 'Delete'}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setSidebarOpen(!sidebarOpen)}>
              {sidebarOpen ? (zh ? '收起侧栏 ▸' : 'Hide info ▸') : (zh ? '◂ 目标与成员' : '◂ Goal & roles')}
            </Button>
          </div>
        </header>

        <div className="rf-participant-inline">
          {space.participants.map(p => {
            const consultLabel = ROLE_CONSULT_LABELS[p.role]
            return <div key={p.sessionRef} className="rf-participant-pill" {...sessionCtxAttrs({ id: p.sessionRef, nativeSessionId: p.nativeSessionId, runtime: p.runtime, url: p.nativeUrl })}>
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
        </div>

        <div className="rf-thread">
          <div className="rf-history">
            {space.phase === 'asked' && space.question && <div className="rf-decision rf-form" style={{ marginBottom: 16 }}>
              <strong>{zh ? '审计员需要你的决策' : 'Decision needed'}</strong>
              <Markdown text={space.question} idPrefix={`sp-q-${space.id}`} />
              <textarea rows={2} value={answerText} onChange={e => setAnswerText(e.target.value)} placeholder={zh ? '输入明确决定，提交后将继续验收' : 'Enter your decision'} />
              <Button variant="primary" disabled={busy || !answerText.trim()} onClick={async () => {
                if (await runAction({ spaceId: space.id, action: 'answer', text: answerText.trim() })) setAnswerText('')
              }}>{zh ? '提交决定' : 'Send decision'}</Button>
            </div>}
            <ol className="rf-log">
              {[...space.events].reverse().map(ev => <li key={ev.id}>
                <div className="rf-byline">
                  <strong>{ev.actor}</strong>
                  {ev.sourceRuntime && <span className="rf-badge" data-rt={ev.sourceRuntime}>{RUNTIME_LABELS[ev.sourceRuntime]}</span>}
                  <time>{timestamp(ev.at, lang)}</time>
                </div>
                <div>{ev.text}</div>
              </li>)}
            </ol>
          </div>
        </div>

        <form className="rf-compose" onSubmit={async e => {
          e.preventDefault()
          if (!relayText.trim() || busy) return
          if (await runAction({ spaceId: space.id, action: 'relay', target: relayTarget, text: relayText.trim() })) setRelayText('')
        }}>
          <textarea rows={2} placeholder={zh ? '发送正式协作指令（将写入协作动态并转发至目标原生会话）' : 'Send formal collaboration instruction'} value={relayText} onChange={e => setRelayText(e.target.value)} />
          <div className="rf-row">
            <select aria-label="target" value={relayTarget} onChange={e => setRelayTarget(e.target.value)}>
              <option value="all">{zh ? '@所有人' : '@All'}</option>
              {space.participants.map(p => <option key={p.sessionRef} value={p.sessionRef}>@{ROLE_LABELS[p.role][zh ? 0 : 1]} · {p.name}</option>)}
            </select>
            <div className="rf-actions">
              <Button type="submit" variant="primary" disabled={busy || !relayText.trim()} icon={<Icon name="send" />}>{zh ? '发送协作指令' : 'Send'}</Button>
            </div>
          </div>
        </form>
      </>}
    </section>

    <aside className="rf-audit">
      <h2><Icon name="shield" />{zh ? '目标与验收标准' : 'Goal & Criteria'}</h2>
      {!space ? <p>{zh ? '选择或创建一个协作空间后，可在此管理目标、验收标准与参与者角色。' : 'Select or create a space to manage goals, criteria and roles.'}</p> : <div className="rf-form">
        <div className="rf-card">
          <small>{zh ? '原始目标' : 'Goal'}</small>
          <p style={{ color: 'var(--ink)', marginTop: 4 }}>{space.goal}</p>
        </div>
        <div>
          <strong style={{ fontSize: 13 }}>{zh ? '验收标准' : 'Acceptance criteria'}</strong>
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
            <Input placeholder={zh ? '新增验收标准…' : 'Add criterion…'} value={newCriterion} onChange={e => setNewCriterion(e.target.value)} />
            <Button size="sm" disabled={busy || !newCriterion.trim()} onClick={async () => {
              if (await runAction({ spaceId: space.id, action: 'add_criterion', text: newCriterion.trim() })) setNewCriterion('')
            }}>{zh ? '添加' : 'Add'}</Button>
          </div>
        </div>
        <div className="rf-card">
          <div className="rf-row">
            <small>{zh ? '返工与熔断规则' : 'Rework & stop rules'}</small>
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
              {spaceAuto && <ReworkLimitsEditor value={spaceLimits} onChange={setSpaceLimits} zh={zh} />}
              <div className="rf-row">
                <Button size="sm" variant="primary" disabled={busy} onClick={async () => {
                  const ok = await runAction({
                    spaceId: space.id,
                    action: 'update_rules',
                    rules: {
                      autoReview: spaceAuto,
                      maxReworks: spaceLimits.maxReworks,
                      unlimitedReworks: spaceLimits.unlimitedReworks,
                      maxDurationMinutes: spaceLimits.maxDurationMinutes,
                      maxNoProgressRounds: spaceLimits.maxNoProgressRounds,
                      stopCondition: spaceLimits.stopCondition.trim(),
                    },
                  })
                  if (ok) setEditingRules(false)
                }}>{zh ? '保存规则' : 'Save'}</Button>
                <Button size="sm" onClick={() => setEditingRules(false)}>{zh ? '取消' : 'Cancel'}</Button>
              </div>
            </div>
          )}
        </div>
        <strong className="rf-log-head">{zh ? '参与者' : 'Participants'}</strong>
        {space.participants.map(p => {
          const consultLabel = ROLE_CONSULT_LABELS[p.role]
          return <div key={p.sessionRef} className="rf-participant" {...sessionCtxAttrs({ id: p.sessionRef, nativeSessionId: p.nativeSessionId, runtime: p.runtime, url: p.nativeUrl })}>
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
              {space.participants.length > 1 && <Button size="sm" onClick={() => void runAction({ spaceId: space.id, action: 'remove_participant', sessionRef: p.sessionRef })}>×</Button>}
            </div>
          </div>
        })}
        <div className="rf-form">
          <select value={addRole} onChange={e => setAddRole(e.target.value as AgentRole)}>
            {(['executor', 'auditor', 'designer', 'advisor', 'coordinator', 'assistant'] as AgentRole[]).map(r => <option key={r} value={r}>{ROLE_LABELS[r][zh ? 0 : 1]}</option>)}
          </select>
          <div className="rf-role-hint">{ROLE_DESCRIPTIONS[addRole][zh ? 0 : 1]}</div>
          <div className="rf-select-with-new">
            <select value={addRef} onChange={e => setAddRef(e.target.value)}>
              <option value="">{zh ? '添加已有会话到空间…' : 'Add existing session…'}</option>
              {index.sessions.filter(s => !space.participants.some(p => p.sessionRef === s.id)).map(s =>
                <option key={s.id} value={s.id}>{`${s.deviceName ? `[${s.deviceName}] ` : ''}${RUNTIME_LABELS[s.runtime ?? 'dsh']} · ${nameOf(s)}`}</option>)}
            </select>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setCreatingMember(true)}>
              {zh ? '＋ 新建并加入' : '+ New'}
            </Button>
          </div>
          <Button size="sm" disabled={busy || !addRef} onClick={async () => {
            if (await runAction({ spaceId: space.id, action: 'add_participant', sessionRef: addRef, role: addRole })) setAddRef('')
          }}>{zh ? '加入空间' : 'Add to space'}</Button>
        </div>
      </div>}
    </aside>

    {creating && <CreateSpaceModal index={index} zh={zh} close={() => setCreating(false)} created={id => { setCreating(false); setActiveSpaceId(id); reload() }} reload={reload} onOpenAgents={openAgents} />}
    {creatingMember && space && (
      <CreateSession
        index={index}
        zh={zh}
        initialCwd={space.cwd}
        initialRole={addRole}
        initialTitle={`${space.name} · ${ROLE_LABELS[addRole][zh ? 0 : 1]}`}
        close={() => setCreatingMember(false)}
        onOpenAgents={openAgents}
        created={async (newId, meta) => {
          setCreatingMember(false)
          await runAction({ spaceId: space.id, action: 'add_participant', sessionRef: newId, role: addRole, ...(meta?.title ? { name: meta.title } : {}) })
          reload()
        }}
      />
    )}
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
  const [agentName, setAgentName] = useState('')
  const [agentRole, setAgentRole] = useState<AgentRole>('auditor')
  const [agentRef, setAgentRef] = useState('')
  const [agentNotes, setAgentNotes] = useState('')
  const [mcpToken, setMcpToken] = useState('')
  const [cgptToken, setCgptToken] = useState('')
  const [cgptName, setCgptName] = useState('')
  const [cgptAgentId, setCgptAgentId] = useState('')
  const [cgptKey, setCgptKey] = useState('')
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

  return <div className="rf-agents-page">
    {notice && <div className="rf-banner" role="status">{notice}<Button size="sm" onClick={() => setNotice('')}>{zh ? '关闭' : 'Dismiss'}</Button></div>}

    <section className="rf-section">
      <div className="rf-row">
        <div>
          <h2><Icon name="session" />{zh ? '跨设备原生平台连接矩阵' : 'Native Runtime Capability Matrix'}</h2>
          <p>{zh ? '如实展示设备组内每台设备的各原生 Agent 运行时状态与真实支持的能力边界。' : 'Live availability and real capabilities across all devices in the group.'}</p>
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
              <td>{rt.sessionCount}</td>
              <td>{rt.capabilities.history ? '✓' : '—'}</td>
              <td>{rt.capabilities.streaming ? '✓' : '—'}</td>
              <td>{rt.capabilities.send ? '✓' : '—'}</td>
              <td>{rt.capabilities.steer ? '✓' : '—'}</td>
              <td>{rt.capabilities.nativeOpen ? '✓' : '—'}</td>
              <td>{rt.capabilities.concurrentControl ? '✓' : '—'}</td>
              <td><small>{rt.detail || '—'}</small></td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </section>

    <section className="rf-section">
      <h2><Icon name="user" />{zh ? '持久智能体身份' : 'Persistent Agent Identities'}</h2>
      <p>{zh ? '把任意设备与平台的真实原生会话登记为带固定名称与角色的持久身份（如「技术总监」「UI 设计师」），可被多个协作空间复用。' : 'Register native sessions as reusable named Agent identities.'}</p>
      <div className="rf-agent-cards">
        {(index.agents ?? []).map(ag => <div key={ag.id} className="rf-card rf-form" {...sessionCtxAttrs({ id: ag.sessionRef, nativeSessionId: ag.nativeSessionId, runtime: ag.runtime, url: ag.nativeUrl, cwd: ag.cwd })}>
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
          <select value={agentRole} onChange={e => setAgentRole(e.target.value as AgentRole)}>
            {(['executor', 'auditor', 'designer', 'advisor', 'coordinator', 'assistant'] as AgentRole[]).map(r => <option key={r} value={r}>{ROLE_LABELS[r][zh ? 0 : 1]}</option>)}
          </select>
          <select value={agentRef} onChange={e => setAgentRef(e.target.value)}>
            <option value="">{zh ? '绑定原生会话…' : 'Bind native session…'}</option>
            {index.sessions.map(s => <option key={s.id} value={s.id}>{`${s.deviceName ? `[${s.deviceName}] ` : ''}${RUNTIME_LABELS[s.runtime ?? 'dsh']} · ${nameOf(s)}`}</option>)}
          </select>
          <Button type="submit" variant="primary" disabled={!agentName.trim() || !agentRef}>{zh ? '登记身份' : 'Save agent'}</Button>
        </div>
        <Input placeholder={zh ? '备注或职责说明（可选）' : 'Notes (optional)'} value={agentNotes} onChange={e => setAgentNotes(e.target.value)} />
      </form>
    </section>

    <section className="rf-section">
      <div className="rf-row">
        <div>
          <h2><Icon name="settings" />{zh ? 'RHarness MCP Server（Agent 双向主动协作）' : 'RHarness MCP Server'}</h2>
          <p>{zh ? '让 DSH、Codex、Antigravity、Claude Code、ChatGPT Workspace Agent 主动调用 13 项 rh_* 协作工具（读取目标、更新验收标准、提交交付、请求返工、发协作消息）。' : 'Expose 13 rh_* tools so native agents can push updates and verdicts directly to RHarness.'}</p>
        </div>
        <div className="rf-actions">
          <Button size="sm" variant="outline" onClick={() => void revealMcp()}>{zh ? '显示 Token' : 'Reveal token'}</Button>
          <Button size="sm" onClick={() => void rotateMcp()}>{zh ? '轮换 Token' : 'Rotate token'}</Button>
        </div>
      </div>
      <div className="rf-chips">
        {['rh_get_task', 'rh_get_requirements', 'rh_get_participants', 'rh_get_progress', 'rh_send_message', 'rh_read_messages', 'rh_request_help', 'rh_ask_user', 'rh_submit_delivery', 'rh_get_evidence', 'rh_update_criteria', 'rh_request_rework', 'rh_submit_verdict']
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

export type FederationMemory = { id?: string; paused?: boolean; drafts?: Map<string, string>; section?: Section; spaceId?: string }
export function FederationView({ lang, memory }: { lang: Lang; memory?: FederationMemory }) {
  const zh = lang === 'zh'
  const persisted = useRef<PersistedFederationNav>(readPersistedNav()).current
  const hashSession = parseSessionFromHash()
  const hashSpace = parseSpaceFromHash()
  const initialSection: Section = hashSession
    ? 'chats'
    : hashSpace
      ? 'spaces'
      : (/^#agents/i.test(window.location.hash)
        ? 'agents'
        : /^#spaces/i.test(window.location.hash)
          ? 'spaces'
          : (memory?.section ?? persisted.section ?? 'chats'))
  const [section, setSection] = useState<Section>(initialSection)
  const [id, setId] = useState(hashSession || memory?.id || persisted.id || '')
  const [spaceId, setSpaceId] = useState(hashSpace || memory?.spaceId || persisted.spaceId || '')
  const [query, setQuery] = useState('')
  const [deviceFilter, setDeviceFilter] = useState(persisted.deviceFilter ?? '')
  const [runtimeFilter, setRuntimeFilter] = useState(persisted.runtimeFilter ?? '')
  const [auditOpen, setAuditOpen] = useState(persisted.auditOpen ?? false)
  const [spaceSidebarOpen, setSpaceSidebarOpen] = useState(persisted.spaceSidebarOpen ?? true)
  const [pane, setPane] = useState<Pane>(hashSession || memory?.id || persisted.id ? 'chat' : (persisted.pane ?? 'sessions'))
  const [creating, setCreating] = useState(false)
  const [refresh, setRefresh] = useState(0), [paused, setPaused] = useState(memory?.paused ?? false)
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  const [drafts, setDrafts] = useState(memory?.drafts ?? new Map<string, string>())
  useEffect(() => {
    if (memory) Object.assign(memory, { id, paused, drafts, section, spaceId })
    writePersistedNav({ section, id, spaceId, pane, deviceFilter, runtimeFilter, auditOpen, spaceSidebarOpen })
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      const nextHash = section === 'agents'
        ? '#agents'
        : section === 'spaces'
          ? (spaceId ? `#spaces?space=${encodeURIComponent(spaceId)}` : '#spaces')
          : (id ? `#federation?session=${encodeURIComponent(id)}` : '#federation')
      if (window.location.hash !== nextHash) {
        try { window.history.replaceState(null, '', nextHash) } catch {}
      }
    }
  }, [memory, id, paused, drafts, section, spaceId, pane, deviceFilter, runtimeFilter, auditOpen, spaceSidebarOpen])
  useEffect(() => {
    const onHash = () => {
      const target = parseSessionFromHash()
      const targetSpace = parseSpaceFromHash()
      if (target) { setId(target); setSection('chats'); setPane('chat'); setFailure('') }
      else if (targetSpace) { setSpaceId(targetSpace); setSection('spaces'); setFailure('') }
      else if (/^#agents/i.test(window.location.hash)) setSection('agents')
      else if (/^#spaces/i.test(window.location.hash)) setSection('spaces')
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const [mode, setMode] = useState<Mode>('steer')

  const { data: index, error: indexError, stale: indexStale } = useSnapshot<NativeIndex>('index', refresh, paused)
  const { data: view, error: viewError, stale: viewStale } = useSnapshot<NativeView>(section === 'chats' && id && !index?.pairing ? `view?id=${encodeURIComponent(id)}` : '', refresh, paused)

  const uniqueSessions = (() => {
    const map = new Map<string, NativeSession>()
    for (const s of index?.sessions ?? []) if (!map.has(s.id)) map.set(s.id, s)
    return [...map.values()]
  })()
  const sessions = uniqueSessions, draft = drafts.get(id) ?? ''
  const visible = sessions.filter(s => {
    if (deviceFilter && s.deviceId !== deviceFilter) return false
    if (runtimeFilter && (s.runtime ?? 'dsh') !== runtimeFilter) return false
    return [s.title, s.cwd, s.id, s.model, s.deviceName, s.runtime].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  })
  const active = view ?? sessions.find(s => s.id === id)
  const url = active?.url || (active?.runtime === 'dsh' || !active?.runtime ? index?.url : undefined)
  const error = indexError || viewError
  const disabled = busy || paused || !!error || !view || viewStale || indexStale
  const reload = () => setRefresh(n => n + 1)
  const open = (next: string) => { setId(next); setSection('chats'); setPane('chat'); setMode('steer'); setFailure('') }
  const openSpace = (nextSpaceId: string) => { setSpaceId(nextSpaceId); setSection('spaces'); setFailure('') }
  const setDraft = (text: string) => setDrafts(old => new Map(old).set(id, text))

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

  async function send() {
    if (disabled || !draft.trim()) return
    const sendMode: Mode = active?.capabilities?.steer === false ? 'queue' : mode
    if (await post('send', { id, text: draft.trim(), mode: sendMode, requestId: crypto.randomUUID() })) setDraft('')
  }

  const search = zh ? '搜索标题、目录或设备' : 'Search title, folder or device'
  const audit = zh ? '协作' : 'Review'
  const decision = index?.bindings.some(b => b.phase === 'asked' && (b.executor === id || b.auditor === id))
  const onlineRuntimes = index?.runtimes?.filter(r => r.available).length ?? 0

  if (index?.pairing && !indexError) return <section className="rh-federation"><style>{styles}</style><Pair url={index.url} zh={zh} done={reload} /></section>

  return <section className="rh-federation" aria-label={zh ? '智能体协调中介' : 'Agent coordination broker'}>
    <style>{styles}</style>
    <div className="rf-topbar">
      <SegmentedControl<Section>
        label={zh ? '协调中介视图' : 'Broker view'}
        value={section}
        onChange={setSection}
        options={[
          { value: 'chats', label: zh ? `原生对话 (${sessions.length})` : `Chats (${sessions.length})` },
          { value: 'spaces', label: zh ? `协作空间 (${index?.spaces?.length ?? 0})` : `Spaces (${index?.spaces?.length ?? 0})` },
          { value: 'agents', label: zh ? `智能体与连接 (${onlineRuntimes})` : `Agents & Runtimes (${onlineRuntimes})` },
        ]}
      />
      <div className="rf-topbar-meta">
        {index?.devices && <small>{zh ? `设备组 ${index.devices.filter(d => d.online).length}/${index.devices.length} 在线` : `${index.devices.filter(d => d.online).length}/${index.devices.length} devices online`}</small>}
        {index?.mcp?.enabled && <Button size="sm" variant="outline" onClick={() => setSection('agents')}>MCP ✓</Button>}
      </div>
    </div>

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
    {failure && <div className="rf-banner" role="alert">{failure}<Button size="sm" onClick={() => setFailure('')}>{zh ? '关闭' : 'Dismiss'}</Button></div>}

    {section === 'spaces' && index && <SpacesWorkspace index={index} lang={lang} activeSpaceId={spaceId} setActiveSpaceId={setSpaceId} sidebarOpen={spaceSidebarOpen} setSidebarOpen={setSpaceSidebarOpen} openChat={open} openAgents={() => setSection('agents')} reload={reload} post={post} />}

    {section === 'agents' && index && <AgentsAndRuntimesView index={index} lang={lang} openChat={open} reload={reload} post={post} />}

    {section === 'chats' && <>
      {id && <div className="rf-tabs"><SegmentedControl<Pane> label={zh ? '会话面板' : 'Panels'} value={pane} onChange={setPane} options={[
        { value: 'sessions', label: zh ? '会话' : 'Sessions' }, { value: 'chat', label: zh ? '对话' : 'Chat' }, { value: 'audit', label: audit + (decision ? ' •' : '') },
      ]} /></div>}
      <div className="rf-grid" data-pane={pane} data-audit-open={auditOpen ? 'true' : 'false'}>
        <aside className="rf-sessions">
          <header className="rf-row"><h2>{zh ? '原生会话' : 'Native sessions'}</h2>
            <Button size="sm" icon={<Icon name="refresh" />} disabled={paused} onClick={reload}>{zh ? '刷新' : 'Refresh'}</Button></header>
          <Button variant="primary" disabled={!index || !!indexError || paused || busy} icon={<Icon name="plus" />} onClick={() => setCreating(true)}>{zh ? '新建会话' : 'New session'}</Button>
          {(!!index?.devices?.length || !!index?.runtimes?.length) && <div className="rf-filters">
            <select aria-label="device" value={deviceFilter} onChange={e => setDeviceFilter(e.target.value)}>
              <option value="">{zh ? '全部设备' : 'All devices'}</option>
              {(index?.devices ?? []).map(d => <option key={d.deviceId} value={d.deviceId}>{d.deviceName}</option>)}
            </select>
            <select aria-label="runtime" value={runtimeFilter} onChange={e => setRuntimeFilter(e.target.value)}>
              <option value="">{zh ? '全部平台' : 'All runtimes'}</option>
              {(['dsh', 'codex', 'antigravity', 'claude', 'chatgpt'] as RuntimeId[]).map(rt => <option key={rt} value={rt}>{RUNTIME_LABELS[rt]}</option>)}
            </select>
          </div>}
          <Input type="search" icon={<Icon name="search" />} placeholder={search} aria-label={search} value={query} onChange={e => setQuery(e.target.value)} />
          <div className="rf-list">
            {!index && !error && <p>{zh ? '正在发现原生会话…' : 'Discovering native sessions…'}</p>}
            {index && !visible.length && <p>{query || deviceFilter || runtimeFilter ? (zh ? '没有匹配的会话' : 'No matches') : (zh ? '还没有主会话' : 'No main sessions yet')}</p>}
            {visible.map(s => {
              const running = s.id === view?.id ? view.running : s.running
              const rt = s.runtime ?? 'dsh'
              return <button type="button" key={s.id} aria-current={s.id === id} className="rf-session" title={`${nameOf(s)}\n${s.cwd ?? s.id}`} {...sessionCtxAttrs(s, index?.url)} onClick={() => open(s.id)}>
                <StateDot state={running ? 'ongoing' : 'idle'} />
                <span>{nameOf(s)}</span>
                <small>{[RUNTIME_LABELS[rt], s.deviceName, s.model || s.cwd || s.id].filter(Boolean).join(' · ')}</small>
              </button>
            })}
          </div>
          <div className="rf-row rf-source">
            <small><StateDot state={paused ? 'idle' : indexError ? 'error' : index ? 'done' : 'ongoing'} /> {sessions.length} {zh ? '个会话' : 'sessions'}</small>
            {!paused && index && <div className="rf-actions">
              <Button size="sm" disabled={busy} onClick={() => setPaused(true)}>{zh ? '断开' : 'Disconnect'}</Button>
              {index.url && <Button size="sm" disabled={busy} onClick={async () => {
                try { await standaloneFetch(api + 'unpair', 'POST', {}); setDrafts(new Map()); setId(''); setPane('sessions'); reload() }
                catch (e) { setFailure(errorText(e)) }
              }}>{zh ? '取消配对' : 'Unpair'}</Button>}
            </div>}
          </div>
        </aside>

        <section className="rf-chat" {...(active ? sessionCtxAttrs(active, index?.url) : {})}>
          {!id ? <div className="rf-empty"><Icon name="session" size={32} /><h2>{zh ? '跨平台原生会话' : 'Native AI Sessions'}</h2>
            <p>{zh ? '选择任意设备上的 DSH、Codex、Antigravity、Claude 或 ChatGPT 会话，在这里双向聊天，或将其编入协作空间。' : 'Select any native session across your devices to chat or form a collaboration space.'}</p></div> : <>
            <header className="rf-row">
              <div className="rf-heading">
                <h2 title={active ? nameOf(active) : id}>
                  {active?.runtime && <span className="rf-badge" data-rt={active.runtime}>{RUNTIME_LABELS[active.runtime]}</span>}
                  {active ? nameOf(active) : id}
                </h2>
                <small title={active?.cwd}>{[active?.deviceName, active?.model, active?.cwd].filter(Boolean).join(' · ')}</small>
              </div>
              {view && <Tag tone={view.running ? 'info' : 'neutral'}>{viewStale || error ? (zh ? '历史快照' : 'Snapshot') : view.running ? (zh ? '运行中' : 'Running') : view.pending.length ? (zh ? '有待办' : 'Pending') : view.lastEnd && view.lastEnd !== 'completed' ? (zh ? '未完成' : 'Incomplete') : (zh ? '等待输入' : 'Ready')}</Tag>}
              {url && /^(?:https?:\/\/|codex:\/\/)/i.test(url)
                ? <a href={url} target="_blank" rel="noopener noreferrer"><Icon name="external" size={14} />{zh ? `打开 ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}` : `Open ${RUNTIME_LABELS[active?.runtime ?? 'dsh']}`}</a>
                : active?.nativeHint ? <small>{active.nativeHint}</small> : null}
              <Button
                size="sm"
                variant={decision ? 'primary' : 'outline'}
                aria-expanded={auditOpen}
                aria-label={zh ? '展开或收起协作面板' : 'Toggle collaboration panel'}
                onClick={() => setAuditOpen(v => !v)}
              >
                <Icon name="shield" size={14} />
                {auditOpen
                  ? (zh ? '收起协作 ▸' : 'Hide review ▸')
                  : (zh ? `◂ 协作${decision ? ' · 待拍板' : index?.bindings.some(b => b.executor === id || b.auditor === id) ? ' · 已绑定' : ''}` : `◂ Review${decision ? ' •' : ''}`)}
              </Button>
            </header>
            {view ? <History key={id} view={view} lang={lang} /> : <div className="rf-empty">{!error && !paused && (zh ? '正在读取会话…' : 'Loading session…')}</div>}
            <form className="rf-compose" onSubmit={e => { e.preventDefault(); void send() }}>
              <textarea rows={3} aria-label={zh ? '回复' : 'Reply'} placeholder={zh ? '发送消息，Shift + Enter 换行' : 'Message · Shift + Enter for a new line'}
                value={draft} readOnly={busy} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void send() }
                }} />
              <div className="rf-row">
                <SegmentedControl<Mode> label={zh ? '发送方式' : 'Delivery'} value={active?.capabilities?.steer === false ? 'queue' : mode} onChange={setMode} options={[
                  { value: 'steer', label: zh ? '即时引导' : 'Steer' }, { value: 'queue', label: zh ? '排队' : 'Queue' },
                ]} />
                {!!view?.pending.length && <small><a href={url} target="_blank" rel="noopener noreferrer">{zh ? `待办 ${view.pending.length} · 去官方端处理` : `${view.pending.length} pending · Open native`}</a></small>}
                <div className="rf-actions">
                  {view?.running && active?.capabilities?.cancel !== false && <Button disabled={disabled} icon={<Icon name="stop" />} onClick={() => void post('cancel', { id })}>{zh ? '停止' : 'Stop'}</Button>}
                  <Button type="submit" variant="primary" disabled={disabled || !draft.trim()} icon={<Icon name="send" />}>{zh ? '发送' : 'Send'}</Button>
                </div>
              </div>
            </form>
          </>}
        </section>

        <aside className="rf-audit">
          <h2><Icon name="shield" />{audit}</h2>
          {id && index ? <AuditPanel key={id} id={id} index={index} lang={lang} disabled={disabled}
            idle={!!view && !view.running && !view.pending.length} open={open} openSpace={openSpace} openAgents={() => setSection('agents')} reload={reload} post={post} />
            : <p>{zh ? '选择执行会话后，可绑定另一个会话独立审计，或在顶部切换到「协作空间」组建多角色团队。' : 'Choose an executor to pair it with an independent auditor, or open Spaces for multi-role teams.'}</p>}
        </aside>
      </div>
    </>}

    {creating && <CreateSession index={index} zh={zh} close={() => setCreating(false)} onOpenAgents={() => setSection('agents')} created={next => { setCreating(false); setQuery(''); open(next); reload() }} />}
  </section>
}
