import { clientSettingsLink, useAppNavigation, useBackAction } from './app-back.ts'
import { HtmlPreview } from './html-preview.tsx'
/** Standalone workspace: 3-column coordinated workbench, RHFiles/RHRemote-style multi-address device group, per-role N-segment time-window model profiles, 4-stage pipeline audit, and session console. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import workspaceStyles from './workspace.css?raw'
import { App } from './app.tsx'
import { Button, Icon, Input, Modal, Switch, Tag, type IconName } from './controls.tsx'
import {
  formatModelSummary,
  formatSlotDayType,
  ModelConfigModal,
  SLOT_PRESETS,
  type VisualModelCatalog,
} from './settings-kit.tsx'
import { PanelConversation } from './standalone-composer.tsx'
import { FederationView, type FederationMemory } from './federation.tsx'
import { GlobalContextMenu } from './context-menu.tsx'
import { ReviewSchedule } from './scheduled-reviews.tsx'
import { useWorkspaceInbox, WorkspaceApprovalButton, WorkspaceApprovals, WorkspaceDocuments } from './workspace-records.tsx'
import { PersonalNotices } from './personal-notices.tsx'
import { StoragePanel } from './storage-panel.tsx'
import { LayeredBackupConfigPanel } from './backup-config-panel.tsx'
import { NodeBadge, NodeConnectivityPanel, useNodeHealth } from './node-connectivity.tsx'
import { readTextDraft, useGlobalInputDrafts, useTextDraft, writeTextDraft } from './panel-draft.ts'
import { LiveWorkspace, SessionActivity, useLiveSession } from './standalone-activity.tsx'
import { TicketActivity } from './ticket-activity.tsx'
import { MarkdownText as MarkdownLite, headingAnchorId, openMarkdownViewer, type OpenMarkdownEventDetail } from './markdown-view.tsx'
import { markdownTokens } from './markdown-view.tsx'
import {
  BUILTIN_UI_VIEW_SLOTS,
  ClawFeedNotificationsSlotView,
  getEnabledUIViewSlots,
  groupUIViewSlotsIntoTabBars,
  PersonaAmbientWorkbench,
  PersonalAssistantSlotView,
  RHToolkitSlotView,
  type MainViewSlotId,
} from './ui-slots.tsx'
import {
  formatSmartTimestamp,
  standaloneFetch,
  type AssistantChatBackupInfo,
  type AssistantContextConfigInfo,
  type AssistantMessageInfo,
  type ClawFeedItemInfo,
  type ClusterUpdateStatusInfo,
  type DataCenterBackupStatusInfo,
  type DayModeOverrideInfo,
  type DeviceGroupSummary,
  type Lang,
  type LiveSessionRunInfo,
  type MemoryBackupInfo,
  type MemoryCategoryInfo,
  type MemoryEntryInfo,
  type ModelProfileGroupInfo,
  type ModelProfilesState,
  type PendingUserQuestionInfo,
  type PipelineRow,
  type PluginDescriptorInfo,
  type RoleModelScheduleConfigInfo,
  type RoleModelsSummary,
  type RoleTimeSlotRuleInfo,
  type ServerBuildInfo,
  type SessionProgressCardInfo,
  type SessionSummary,
  type WorkerNodeInfo,
} from './standalone-api.ts'
import { en, zh, type DshSuperagentKey } from './locales.ts'
import type { T } from './text.ts'

function makeTranslator(dict: Record<string, string>): T {
  return ((key: DshSuperagentKey, values?: Record<string, unknown>) => {
    const template = dict[key] ?? en[key] ?? key
    return values ? template.replace(/\{(\w+)\}/g, (_match, name: string) =>
      values[name] !== undefined && values[name] !== null ? String(values[name]) : `{${name}}`) : template
  }) as T
}

const workspaceIcons: Record<string, IconName> = {
  assistant: 'message', workbench: 'session', federation: 'team', clawfeed: 'inbox', rhtoolkit: 'hash',
  knowledge: 'review', 'persona-ambient': 'user', 'plugin-center': 'settings',
  'live-inspector': 'running', pipeline: 'pull', management: 'shield',
}

type WorkspaceLayout = 'focus' | 'studio'
const layoutKey = 'rharness.web.layout'
const paletteKey = 'rharness.web.palette'
const palettes = {
  jade: { zh: '青瓷', en: 'Jade' },
  blue: { zh: '海盐蓝', en: 'Marine' },
  apricot: { zh: '杏茶', en: 'Apricot' },
  iris: { zh: '鸢尾紫', en: 'Iris' },
  rose: { zh: '蔷薇', en: 'Rose' },
  graphite: { zh: '石墨灰', en: 'Graphite' },
}
type PaletteId = keyof typeof palettes
const primaryViews = new Set(['assistant', 'workbench', 'federation'])

function appearancePreference<T extends string>(key: string, param: string, valid: (value: string) => value is T) {
  const preview = new URLSearchParams(window.location.search).get(param)
  if (preview && valid(preview)) return preview
  try {
    const stored = localStorage.getItem(key)
    if (stored && valid(stored)) return stored
  } catch { /* Storage can be disabled. */ }
}

function saveAppearance(key: string, param: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* The choice still works in this tab. */ }
  const url = new URL(window.location.href)
  if (url.searchParams.has(param)) {
    url.searchParams.set(param, value)
    window.history.replaceState(window.history.state, '', url)
  }
}

function initialLayout(): WorkspaceLayout {
  return appearancePreference(layoutKey, 'layout', (id): id is WorkspaceLayout => id === 'focus' || id === 'studio') ?? 'studio'
}

// Keep hover previews local. Repainting the palette must not re-render a long transcript.
function PalettePicker({ layout, lang }: { layout: WorkspaceLayout; lang: 'zh' | 'en' }) {
  const [choice, setChoice] = useState(() => appearancePreference(paletteKey, 'palette',
    (id): id is PaletteId => Object.hasOwn(palettes, id)))
  const [preview, setPreview] = useState<PaletteId>()
  const [open, setOpen] = useState(false)
  const picker = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const selected = choice ?? (layout === 'studio' ? 'apricot' : 'blue')
  const title = lang === 'zh' ? '配色' : 'Colors'
  const close = useCallback(() => { setOpen(false); setPreview(undefined) }, [])
  useEffect(() => {
    if (!open) return
    // A tap outside the palette may not move focus on touch browsers.
    const dismiss = (event: PointerEvent) => {
      if (!picker.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open, close])

  return <div ref={picker} className="dt-palette" data-palette={preview ?? selected}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close() }}
    onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        trigger.current?.focus()
      }
    }}>
    <button type="button" className="dt-palette-trigger" ref={trigger} data-testid="palette-trigger"
      aria-expanded={open} aria-controls={open ? 'workspace-palettes' : undefined}
      aria-label={`${title} · ${palettes[selected][lang]}`} title={title}
      onClick={() => open ? close() : setOpen(true)}>
      <span className="dt-palette-dot" aria-hidden="true" />
      <span>{title}</span><Icon name="chevron-down" size={14} />
    </button>
    {open && <div className="dt-palette-popover" id="workspace-palettes" role="group" aria-label={title}>
      <div className="dt-palette-heading">
        <strong>{lang === 'zh' ? '浅色配色' : 'Light palettes'}</strong>
        <span>{lang === 'zh' ? '点击保存' : 'Select to save'}</span>
      </div>
      <div className="dt-palette-grid" onPointerLeave={() => setPreview(undefined)}>
        {(Object.keys(palettes) as PaletteId[]).map(id => <button key={id} type="button"
          className="dt-palette-choice" data-palette={id} data-testid={`palette-${id}`}
          aria-pressed={selected === id}
          onPointerEnter={event => { if (event.pointerType === 'mouse') setPreview(id) }}
          onFocus={() => setPreview(id)} onBlur={() => setPreview(undefined)}
          onClick={() => {
            setChoice(id)
            saveAppearance(paletteKey, 'palette', id)
            close()
            trigger.current?.focus()
          }}>
          <span className="dt-palette-sample" aria-hidden="true"><i /><i /><i /></span>
          <span>{palettes[id][lang]}</span>
          {id === selected && <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m3 8 3 3 7-7" /></svg>}
        </button>)}
      </div>
    </div>}
  </div>
}

function useWorkspaceLayout() {
  const [layout, setLayout] = useState(initialLayout)
  const [media] = useState(() => window.matchMedia?.('(max-width: 800px)'))
  const [mobile, setMobile] = useState(!!media?.matches)
  const [moreOpen, setMoreOpen] = useState(false)
  useEffect(() => {
    const resize = () => {
      setMobile(!!media?.matches)
      setMoreOpen(false)
    }
    media?.addEventListener('change', resize)
    return () => media?.removeEventListener('change', resize)
  }, [media])
  function chooseLayout(value: WorkspaceLayout) {
    setLayout(value)
    saveAppearance(layoutKey, 'layout', value)
  }
  return { layout, chooseLayout, mobile, moreOpen, setMoreOpen }
}

function moveTabFocus(event: React.KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const index = tabs.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  event.preventDefault()
  const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1
  const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(index + delta + tabs.length) % tabs.length]
  next?.focus()
  next?.click()
}

export function RHarnessLogo({ size = 24 }: { size?: number }) {
  return <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    className="dt-brand-logo"
  >
    <rect width="32" height="32" rx="8" fill="#2563EB" />
    <path
      d="M9.5 23V9H16.2C18.85 9 20.6 10.55 20.6 13.05C20.6 14.95 19.45 16.35 17.6 16.85L21.2 23H18.05L14.85 17.15H12.3V23H9.5ZM12.3 14.8H15.85C17.15 14.8 17.9 14.1 17.9 13.05C17.9 12 17.15 11.35 15.85 11.35H12.3V14.8Z"
      fill="#FFFFFF"
    />
    <circle cx="23.5" cy="9.5" r="2.5" fill="#60A5FA" />
    <circle cx="23.5" cy="22.5" r="2.2" fill="#93C5FD" />
    <path d="M20.2 12.2L22.2 10.5M19.8 19.5L22.1 21.4" stroke="#93C5FD" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
}

function RoleScheduleEditor({
  roleTitle,
  personalAssistant = false,
  config,
  catalog,
  lang,
  onChange,
}: {
  idPrefix?: string
  roleTitle: string
  personalAssistant?: boolean
  config: RoleModelScheduleConfigInfo
  catalog: VisualModelCatalog | undefined
  lang: Lang
  onChange: (next: RoleModelScheduleConfigInfo) => void
}) {
  const [editingTarget, setEditingTarget] = useState<
    | { kind: 'default' }
    | { kind: 'slot'; index: number }
    | { kind: 'new-slot'; presetIndex: number }
    | null
  >(null)

  const pickerLabels = {
    provider: lang === 'zh' ? '模型提供商' : 'Provider',
    model: lang === 'zh' ? '模型名称' : 'Model',
    effort: lang === 'zh' ? '推理强度 (Reasoning Effort)' : 'Reasoning effort',
    effortDefault: lang === 'zh' ? '默认强度' : 'Default',
    inherit: lang === 'zh' ? '默认' : 'Default',
  }

  const updateSlot = (idx: number, patch: Partial<RoleTimeSlotRuleInfo>) => {
    onChange({
      ...config,
      timeSlots: config.timeSlots.map((s, i) => i === idx ? { ...s, ...patch } : s),
    })
  }

  const removeSlot = (idx: number) => {
    onChange({
      ...config,
      timeSlots: config.timeSlots.filter((_, i) => i !== idx),
    })
  }

  const activePreset = editingTarget?.kind === 'new-slot'
    ? SLOT_PRESETS[editingTarget.presetIndex % SLOT_PRESETS.length]!
    : undefined
  const editingSlot = editingTarget?.kind === 'slot' ? config.timeSlots[editingTarget.index] : undefined

  return <div className="dt-pipeline-list" style={{ padding: 12, borderRadius: 12, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-module-platform)' }}>
    <div className="dt-live-head">
      <strong>{roleTitle}</strong>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={e => {
          e.preventDefault()
          e.stopPropagation()
          setEditingTarget({ kind: 'new-slot', presetIndex: config.timeSlots.length })
        }}
      >
        {lang === 'zh' ? '+ 添加时间段' : '+ Add time slot'}
      </Button>
    </div>

    {/* Simple text row for the Role Default Model */}
    <div className="dt-msg-receipt" data-active="true">
      <div className="dt-msg-receipt-main">
        <Tag tone="info">{lang === 'zh' ? '默认模型' : 'Default'}</Tag>
        <strong className="dt-mono">{formatModelSummary(config.defaultModel)}</strong>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={e => {
          e.preventDefault()
          e.stopPropagation()
          setEditingTarget({ kind: 'default' })
        }}
      >
        {lang === 'zh' ? '设置' : 'Configure'}
      </Button>
    </div>

    {/* Simple text rows for Time Slots */}
    {config.timeSlots.length > 0 && <div className="dt-pipeline-list" style={{ marginTop: 4 }}>
      <span className="dt-hint">
        {lang === 'zh'
          ? `分时自动切换（共 ${config.timeSlots.length} 段；未命中启用时段时使用上方默认模型）：`
          : `Time-slot overrides (${config.timeSlots.length}):`}
      </span>
      {config.timeSlots.map((slot, idx) => (
        <div key={slot.id} className="dt-msg-receipt" data-active={slot.enabled}>
          <div className="dt-msg-receipt-main">
            <Switch
              checked={slot.enabled}
              onChange={enabled => updateSlot(idx, { enabled })}
              label={slot.label}
            />
            <strong>{slot.label}</strong>
            <Tag tone="info">{formatSlotDayType(slot.dayType, lang)}</Tag>
            <Tag tone={slot.enabled ? 'success' : 'neutral'}>
              {slot.startTime} → {slot.endTime}
            </Tag>
            <span className="dt-mono">{formatModelSummary(slot.model)}</span>
          </div>
          <div className="dt-row-buttons">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                setEditingTarget({ kind: 'slot', index: idx })
              }}
            >
              {lang === 'zh' ? '设置' : 'Configure'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                removeSlot(idx)
              }}
            >
              {lang === 'zh' ? '删除' : 'Remove'}
            </Button>
          </div>
        </div>
      ))}
    </div>}

    {/* Standalone Visual Configuration Dialog opened when clicking "设置" or "+ 添加时间段" */}
    <ModelConfigModal
      personalAssistant={personalAssistant}
      open={editingTarget !== null}
      title={
        editingTarget?.kind === 'default'
          ? `${roleTitle} · ${lang === 'zh' ? '默认模型设置' : 'Default Model'}`
          : editingTarget?.kind === 'slot'
            ? `${roleTitle} · ${lang === 'zh' ? '编辑时间段模型' : 'Edit Time Slot'}`
            : `${roleTitle} · ${lang === 'zh' ? '添加时间段模型' : 'Add Time Slot'}`
      }
      catalog={catalog}
      value={
        editingTarget?.kind === 'slot' && editingSlot
          ? editingSlot.model
          : config.defaultModel
      }
      slotWindow={
        editingTarget?.kind === 'slot' && editingSlot
          ? {
              label: editingSlot.label,
              startTime: editingSlot.startTime,
              endTime: editingSlot.endTime,
              dayType: editingSlot.dayType ?? 'all',
            }
          : editingTarget?.kind === 'new-slot' && activePreset
            ? {
                label: lang === 'zh' ? activePreset.label.zh : activePreset.label.en,
                startTime: activePreset.startTime,
                endTime: activePreset.endTime,
                dayType: activePreset.dayType,
              }
            : undefined
      }
      allowInherit={false}
      lang={lang}
      labels={pickerLabels}
      onClose={() => setEditingTarget(null)}
      onSave={(nextModel, nextSlot) => {
        if (!nextModel) return
        if (editingTarget?.kind === 'default') {
          onChange({ ...config, defaultModel: nextModel })
        } else if (editingTarget?.kind === 'slot' && editingSlot) {
          updateSlot(editingTarget.index, {
            model: nextModel,
            ...(nextSlot ? {
              label: nextSlot.label,
              startTime: nextSlot.startTime,
              endTime: nextSlot.endTime,
              dayType: nextSlot.dayType ?? 'all',
            } : {}),
          })
        } else if (editingTarget?.kind === 'new-slot' && nextSlot) {
          const created: RoleTimeSlotRuleInfo = {
            id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            label: nextSlot.label,
            startTime: nextSlot.startTime,
            endTime: nextSlot.endTime,
            dayType: nextSlot.dayType ?? 'all',
            model: nextModel,
            enabled: true,
          }
          onChange({
            ...config,
            timeSlots: [...config.timeSlots, created],
          })
        }
      }}
    />
  </div>
}

function ModelProfilesModal({
  open,
  lang,
  profilesState,
  onClose,
  onUpdated,
}: {
  open: boolean
  lang: Lang
  profilesState: ModelProfilesState | undefined
  onClose: () => void
  onUpdated: (next: ModelProfilesState) => void
}) {
  const [profiles, setProfiles] = useState<ModelProfileGroupInfo[]>([])
  const [activeProfileId, setActiveProfileId] = useState('profile-1')
  const [selectedTabId, setSelectedTabId] = useState('profile-1')
  const [dayModeOverride, setDayModeOverride] = useState<DayModeOverrideInfo>('auto')
  const [catalog, setCatalog] = useState<VisualModelCatalog>()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const initialized = useRef(false)

  // The user may open the dialog before the first snapshot arrives.
  useEffect(() => {
    if (!open) initialized.current = false
    else if (!initialized.current && profilesState?.config?.profiles.length) {
      initialized.current = true
      setProfiles(profilesState.config.profiles)
      setActiveProfileId(profilesState.config.activeProfileId)
      setSelectedTabId(profilesState.config.activeProfileId)
      setDayModeOverride(profilesState.config.dayModeOverride ?? 'auto')
      setFeedback('')
      setError('')
    }
  }, [open, profilesState])

  // Load the visual model catalog when modal opens
  useEffect(() => {
    if (!open) return
    let cancelled = false
    fetch('/orchestrator/api/models', { headers: { 'x-orchestrator-request': '1' } })
      .then(r => r.json() as Promise<VisualModelCatalog>)
      .then(data => { if (!cancelled && data?.groups) setCatalog(data) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [open])

  const persistImmediately = async (
    nextProfiles: ModelProfileGroupInfo[],
    nextActiveId: string,
    nextDayMode: DayModeOverrideInfo = dayModeOverride,
    closeAfter = false,
  ) => {
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<ModelProfilesState>('model-profiles', 'PUT', {
        activeProfileId: nextActiveId,
        dayModeOverride: nextDayMode,
        profiles: nextProfiles,
      })
      if (res?.config?.profiles) onUpdated(res)
      setFeedback(lang === 'zh' ? '✓ 已保存' : '✓ Saved')
      if (closeAfter) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const updateGroup = (idx: number, patch: Partial<ModelProfileGroupInfo>) => {
    const nextProfiles = profiles.map((item, i) => i === idx ? { ...item, ...patch } : item)
    setProfiles(nextProfiles)
    void persistImmediately(nextProfiles, activeProfileId, dayModeOverride)
  }

  const selectAndActivateGroup = (id: string) => {
    setSelectedTabId(id)
    setActiveProfileId(id)
    void persistImmediately(profiles, id, dayModeOverride)
  }

  const updateDayMode = (nextMode: DayModeOverrideInfo) => {
    setDayModeOverride(nextMode)
    void persistImmediately(profiles, activeProfileId, nextMode)
  }

  const currentIdx = Math.max(0, profiles.findIndex(p => p.id === selectedTabId))
  const currentGroup = profiles[currentIdx]
  const cal = profilesState?.calendarStatus

  return <Modal
    className="dt-session-modal"
    open={open}
    onClose={onClose}
    title={lang === 'zh' ? '模型配置组 (1/2/3) 与工作日/节假日分时调度' : 'Model Profile Groups (1/2/3)'}
    closeLabel={lang === 'zh' ? '关闭' : 'Close'}
    footer={
      <div className="dt-row-buttons">
        <Button type="button" variant="outline" onClick={onClose}>
          {lang === 'zh' ? '关闭' : 'Close'}
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={busy || !profiles.length}
          onClick={() => { void persistImmediately(profiles, activeProfileId, dayModeOverride, true) }}
        >
          {lang === 'zh' ? '保存并关闭' : 'Save & Close'}
        </Button>
      </div>
    }
  >
    <div className="dt-form">
      <div className="dt-live-head">
        <div className="dt-mode-switcher" role="tablist" aria-label={lang === 'zh' ? '选择配置组' : 'Select profile group'}>
          {profiles.map((p, idx) => <button
            key={p.id}
            type="button"
            role="tab"
            className="dt-mode-tab"
            aria-selected={selectedTabId === p.id}
            onClick={() => selectAndActivateGroup(p.id)}
          >
            {lang === 'zh' ? `组${idx + 1}：${p.name}` : `Group ${idx + 1}: ${p.name}`}
          </button>)}
        </div>
        {feedback && <span className="dt-hint" role="status">{feedback}</span>}
      </div>

      {/* Workday vs Holiday Status & Override Bar */}
      <div className="dt-msg-receipt" data-active="true">
        <div className="dt-msg-receipt-main">
          <strong>{lang === 'zh' ? '📅 工作日 / 节假日判定：' : '📅 Calendar Day Mode:'}</strong>
          {cal && (
            <Tag tone={cal.effectiveDayType === 'workday' ? 'info' : 'warning'}>
              {cal.dateStr} ({lang === 'zh' ? cal.weekdayLabel.zh : cal.weekdayLabel.en}) ·{' '}
              {cal.effectiveDayType === 'workday'
                ? (lang === 'zh' ? '当前按【工作日】规则生效' : 'Active as Workday')
                : (lang === 'zh' ? '当前按【节假日/周末】规则生效' : 'Active as Holiday/Weekend')}
            </Tag>
          )}
          {cal && <span className="dt-hint">({lang === 'zh' ? cal.reason.zh : cal.reason.en})</span>}
        </div>
        <div className="dt-row-buttons">
          {([
            ['auto', lang === 'zh' ? '自动识别法定节假日/周末' : 'Auto Calendar'],
            ['force-workday', lang === 'zh' ? '强制按工作日生效' : 'Force Workday'],
            ['force-holiday', lang === 'zh' ? '强制按节假日生效' : 'Force Holiday'],
          ] as const).map(([modeKey, modeLabel]) => (
            <button
              key={modeKey}
              type="button"
              className={dayModeOverride === modeKey ? 'dt-pill dt-pill-active' : 'dt-pill'}
              onClick={() => updateDayMode(modeKey)}
            >
              {modeLabel}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="dt-error" role="status">{error}</p>}

      {currentGroup && <div key={currentGroup.id} className="dt-form dt-block">
        <div className="dt-live-head">
          <div className="dt-msg-receipt-main">
            <h3 className="dt-block-title">#{currentIdx + 1} · {currentGroup.name}</h3>
            <Tag tone={activeProfileId === currentGroup.id ? 'success' : 'neutral'}>
              {activeProfileId === currentGroup.id ? (lang === 'zh' ? '当前生效组' : 'Active group') : currentGroup.id}
            </Tag>
          </div>
        </div>

        <RoleScheduleEditor
          idPrefix={`${currentGroup.id}-assistant`}
          roleTitle={lang === 'zh' ? '角色 1：个人助理模型' : 'Role 1: Personal Assistant'}
          config={currentGroup.assistant ?? currentGroup.eval}
          personalAssistant
          catalog={catalog}
          lang={lang}
          onChange={nextAsst => updateGroup(currentIdx, { assistant: nextAsst })}
        />

        <RoleScheduleEditor
          idPrefix={`${currentGroup.id}-eval`}
          roleTitle={lang === 'zh' ? '角色 2：工程主控评估模型 (Eval / Orchestrator)' : 'Role 2: Engineering Eval / Orchestrator'}
          config={currentGroup.eval}
          catalog={catalog}
          lang={lang}
          onChange={nextEval => updateGroup(currentIdx, { eval: nextEval })}
        />

        <RoleScheduleEditor
          idPrefix={`${currentGroup.id}-exec`}
          roleTitle={lang === 'zh' ? '角色 3：工程工单执行器模型 (Worker / Executor)' : 'Role 3: Engineering Worker / Executor'}
          config={currentGroup.executor}
          catalog={catalog}
          lang={lang}
          onChange={nextExec => updateGroup(currentIdx, { executor: nextExec })}
        />
      </div>}
    </div>
  </Modal>
}

function WorkerNodesModal({
  open,
  lang,
  nodes,
  health,
  storageEnabled,
  observe,
  deviceGroup,
  onClose,
  onNodesUpdated,
}: {
  open: boolean
  lang: Lang
  nodes: WorkerNodeInfo[]
  health: ReturnType<typeof useNodeHealth>['health']
  storageEnabled: boolean
  observe: ReturnType<typeof useNodeHealth>['observe']
  deviceGroup: DeviceGroupSummary | undefined
  onClose: () => void
  onNodesUpdated: (next: WorkerNodeInfo[]) => void
}) {
  const [id, setId] = useTextDraft('nodes:new-id')
  const [name, setName] = useTextDraft('nodes:new-name')
  const [url, setUrl] = useTextDraft('nodes:new-url')
  const [nodeHostname, setNodeHostname] = useTextDraft('nodes:new-hostname')
  const [tailscaleDnsName, setTailscaleDnsName] = useTextDraft('nodes:new-ts-dns')
  const [tailscaleIps, setTailscaleIps] = useTextDraft('nodes:new-ts-ips')
  const [tags, setTags] = useState('heavy-coding, windows, preferred')
  const [gitUrl, setGitUrl] = useTextDraft('nodes:new-git-url')
  const [inviteUri, setInviteUri] = useState('')
  const [joinUri, setJoinUri] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [updateStatus, setUpdateStatus] = useState<ClusterUpdateStatusInfo | null>(null)
  const [backupStatus, setBackupStatus] = useState<DataCenterBackupStatusInfo | null>(null)
  const [exportWithSecrets, setExportWithSecrets] = useState(true)
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge')
  const importFileRef = useRef<HTMLInputElement>(null)

  const refreshClusterAndBackup = useCallback(async () => {
    try {
      const [u, b] = await Promise.all([
        standaloneFetch<ClusterUpdateStatusInfo>('cluster-update/status', 'GET').catch(() => null),
        standaloneFetch<DataCenterBackupStatusInfo>('datacenter-backup/status', 'GET').catch(() => null),
      ])
      if (u) setUpdateStatus(u)
      if (b) setBackupStatus(b)
    } catch {}
  }, [])

  useEffect(() => {
    if (!open) return
    void refreshClusterAndBackup()
    const t = setInterval(() => { void refreshClusterAndBackup() }, 5000)
    return () => clearInterval(t)
  }, [open, refreshClusterAndBackup])

  const publishClusterUpdate = async () => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{
        ok: boolean
        storedOn: string
        notifiedPeers: number
        manifest: { buildId: string; shortCommit: string; subject: string }
        warning?: string
      }>('cluster-update/publish', 'POST', {})
      setFeedback(
        res.warning
          ? `⚠️ ${res.warning}（版本 #${res.manifest.shortCommit}）`
          : `✅ 已将本机新版 #${res.manifest.shortCommit}（${res.manifest.subject}）上传至数据中心「${res.storedOn}」，并通知 ${res.notifiedPeers} 台在线节点自动拉取更新！`,
      )
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const checkClusterUpdate = async (forceApply = false) => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ pulled?: boolean; applied?: boolean; waiting?: boolean }>('cluster-update/check', 'POST', forceApply ? { forceApply: true } : {})
      setFeedback(
        forceApply
          ? '⚡ 已触发本机立即更新重启，1~2 秒后自动恢复…'
          : res.pulled
            ? '🔄 已从数据中心拉取到新版本（空闲时立即重启生效，忙碌时等本轮结束自动切换）'
            : '✅ 当前已是数据中心最新版本',
      )
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleLocalDataCenterTag = async (hasTag: boolean) => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ tags: string[]; nodes: WorkerNodeInfo[] }>(
        'device-group/retag',
        'POST',
        hasTag ? { removeTags: ['数据中心'] } : { addTags: ['数据中心'] },
      )
      onNodesUpdated(res.nodes)
      setFeedback(hasTag ? '已移除本机「数据中心」标签' : '✅ 已将本机标记为唯一「数据中心」并签名广播至全组')
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const triggerManualSnapshot = async () => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ snapshot: { fileName: string } }>('datacenter-backup/snapshot', 'POST', {})
      setFeedback(`📸 已在数据中心生成快照：${res.snapshot.fileName}`)
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runBackupPrune = async (dryRun: boolean) => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{
        ok: boolean
        dryRun: boolean
        plan: {
          keep: unknown[]
          remove: { snapshot: { fileName: string }; rule: string }[]
          protectedFiles: string[]
          totalBytesBefore: number
          totalBytesAfter: number
        }
      }>('datacenter-backup/prune', 'POST', { dryRun })
      const reclaimKb = Math.max(0, Math.round((res.plan.totalBytesBefore - res.plan.totalBytesAfter) / 1024))
      if (dryRun) {
        setFeedback(
          res.plan.remove.length === 0
            ? `🧹 清理预览：当前全部 ${res.plan.keep.length} 份快照均符合保留策略（保护 ${res.plan.protectedFiles.length} 份），无需删除。`
            : `🧹 清理预览（未删除）：按当前策略将淘汰 ${res.plan.remove.length} 份（可释放 ${reclaimKb} KB），保留 ${res.plan.keep.length} 份（含保护 ${res.plan.protectedFiles.length} 份）。`,
        )
      } else {
        setFeedback(`🧹 已按当前保留策略清理 ${res.plan.remove.length} 份旧快照（释放 ${reclaimKb} KB），当前留存 ${res.plan.keep.length} 份。`)
      }
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const downloadBackupArchive = (snapshotFile?: string) => {
    const qs = new URLSearchParams({
      secrets: exportWithSecrets ? '1' : '0',
      ...(snapshotFile ? { snapshot: snapshotFile } : {}),
    })
    const a = document.createElement('a')
    a.href = `/orchestrator/standalone/datacenter-backup/export?${qs.toString()}`
    a.download = snapshotFile ?? `rharness-backup-${new Date().toISOString().slice(0, 10)}.rhbak.gz`
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  const importBackupFile = async (file: File) => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunk))
      }
      const archiveB64 = btoa(binary)
      const res = await standaloneFetch<{
        mode: string
        safetySnapshot: { fileName: string }
        restoredStickerFiles: number
      }>('datacenter-backup/import', 'POST', { archiveB64, mode: importMode })
      setFeedback(`✅ 已${importMode === 'replace' ? '全量覆盖恢复' : '智能合并导入'}备份包（导入前已自动留存后悔快照 ${res.safetySnapshot.fileName}，恢复表情文件 ${res.restoredStickerFiles} 张），并已向全网同步！`)
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      if (importFileRef.current) importFileRef.current.value = ''
    }
  }

  const restoreRollingSnapshot = async (fileName: string) => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ safetySnapshot: { fileName: string } }>('datacenter-backup/import', 'POST', {
        snapshotFileName: fileName,
        mode: importMode,
      })
      setFeedback(`↩ 已按「${importMode === 'replace' ? '全量覆盖' : '智能合并'}」恢复历史快照 ${fileName}（原状态已自动存为 ${res.safetySnapshot.fileName}）！`)
      await refreshClusterAndBackup()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const generateInvite = async () => {
    if (busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ uri: string; groupName: string }>('device-group/invite', 'POST', { canInvite: true })
      setInviteUri(res.uri)
      setFeedback(lang === 'zh' ? '已生成一次性入组邀请码（自动携带本机局域网IP、不变机器名、Tailscale固定域名与IP），复制到另一台电脑即可一键入组！' : 'Generated one-use invitation URI with all address forms.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const joinByInvite = async (event: FormEvent) => {
    event.preventDefault()
    if (!joinUri.trim() || busy) return
    setBusy(true); setError(''); setFeedback('')
    try {
      const res = await standaloneFetch<{ nodes: WorkerNodeInfo[] }>('device-group/join', 'POST', { uri: joinUri.trim() })
      onNodesUpdated(res.nodes)
      setJoinUri('')
      setFeedback(lang === 'zh' ? '已成功通过公钥签名验证加入设备组，组内所有电脑的多重地址已自动同步！' : 'Joined device group and synced all peers!')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addNode = async (event: FormEvent) => {
    event.preventDefault()
    if (!id.trim() || !url.trim() || busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ nodes: WorkerNodeInfo[] }>('nodes', 'POST', {
        id: id.trim(),
        name: name.trim() || id.trim(),
        url: url.trim(),
        ...(nodeHostname.trim() ? { hostname: nodeHostname.trim() } : {}),
        ...(tailscaleDnsName.trim() ? { tailscaleDnsName: tailscaleDnsName.trim() } : {}),
        ...(tailscaleIps.trim() ? { tailscaleIps: tailscaleIps.trim() } : {}),
        tags,
        ...(gitUrl.trim() ? { gitUrl: gitUrl.trim() } : {}),
        status: 'online',
      })
      onNodesUpdated(res.nodes)
      setId(''); setName(''); setUrl(''); setNodeHostname(''); setTailscaleDnsName(''); setTailscaleIps(''); setGitUrl('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeNode = async (nodeId: string) => {
    if (busy || nodeId === 'local') return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ nodes: WorkerNodeInfo[] }>(`nodes/${encodeURIComponent(nodeId)}`, 'DELETE')
      onNodesUpdated(res.nodes)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return <Modal
    className="dt-session-modal"
    open={open}
    onClose={onClose}
    title={lang === 'zh' ? '节点与连接' : 'Nodes and connections'}
    closeLabel={lang === 'zh' ? '关闭' : 'Close'}
  >
    <div className="dt-form">
      {error && <p className="dt-error" role="status">{error}</p>}
      {feedback && <p className="dt-hint" role="status">{feedback}</p>}

      <NodeConnectivityPanel health={health} lang={lang} observe={observe} />
      {storageEnabled && <StoragePanel lang={lang} />}
      {deviceGroup && <div className="dt-form dt-block">
        <div className="dt-live-head">
          <div>
            <h3 className="dt-block-title">
              {lang === 'zh' ? '本机加密身份与多路径地址' : 'Local Identity & Multi-Path Addresses'}
              {deviceGroup.groupName && <Tag tone="success">{deviceGroup.groupName}</Tag>}
            </h3>
            <div className="dt-mono dt-hint">
              <div>{lang === 'zh' ? '机器名：' : 'Hostname: '}<strong>{deviceGroup.identity.hostname || deviceGroup.identity.deviceName}</strong> · ID: {deviceGroup.identity.deviceId.slice(0, 16)}…</div>
              <details><summary>{lang === 'zh' ? '设备指纹与发布公钥' : 'Device fingerprint and release key'}</summary>
                <div className="dt-record-editor"><label>{lang === 'zh' ? '设备指纹' : 'Device fingerprint'}<input readOnly value={deviceGroup.identity.deviceId} onFocus={e => e.target.select()} /></label>
                {deviceGroup.identity.publicKeyB64 && <label>{lang === 'zh' ? '发布公钥' : 'Publisher public key'}<input readOnly value={deviceGroup.identity.publicKeyB64} onFocus={e => e.target.select()} /></label>}</div></details>
              {deviceGroup.identity.tailscaleDnsName && <div>Tailscale MagicDNS: <strong>{deviceGroup.identity.tailscaleDnsName}</strong> ({deviceGroup.identity.tailscaleIps?.join(', ')})</div>}
              <div>{lang === 'zh' ? '候选端点列表：' : 'Endpoints: '}{deviceGroup.identity.endpoints.join('  |  ')}</div>
            </div>
          </div>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => { void generateInvite() }}>
            {lang === 'zh' ? '生成一次性入组邀请码' : 'Generate 1-use Invite URI'}
          </Button>
        </div>

        {inviteUri && <div className="dt-field">
          <span className="dt-field-head">{lang === 'zh' ? '一次性邀请码（复制到其他电脑粘贴即可入组互通）：' : 'One-use Invitation URI:'}</span>
          <textarea className="dt-textarea dt-mono" rows={2} readOnly value={inviteUri} />
        </div>}

        <form className="dt-topic-switch" onSubmit={event => { void joinByInvite(event) }}>
          <Input
            value={joinUri}
            onChange={e => setJoinUri(e.target.value)}
            placeholder={lang === 'zh' ? '粘贴其他电脑生成的 rharness-group-invite:v1:... 邀请码加入设备组' : 'Paste rharness-group-invite:v1:... URI to join'}
          />
          <Button type="submit" variant="outline" size="sm" disabled={busy || !joinUri.trim()}>
            {lang === 'zh' ? '使用邀请码加入' : 'Join group'}
          </Button>
        </form>
      </div>}

      <div className="dt-pipeline-list">
        {nodes.map(node => <div key={node.id} className="dt-msg-receipt">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
            <div className="dt-msg-receipt-main">
              <NodeBadge node={node} health={health} lang={lang} />
              <strong>{node.name}</strong>
              <span className="dt-mono dt-hint">({node.id})</span>
              {node.tags.map(tag => <span key={tag} className="dt-mono dt-msg-receipt-branch">{tag}</span>)}
            </div>
            <div className="dt-mono dt-hint" style={{ fontSize: 11 }}>
              {node.hostname && <span>{lang === 'zh' ? '机器名: ' : 'Host: '}<strong>{node.hostname}</strong> · </span>}
              {node.tailscaleDnsName && <span>Tailscale: <strong>{node.tailscaleDnsName}</strong>{node.tailscaleIps?.length ? ` (${node.tailscaleIps.join(', ')})` : ''} · </span>}
              <span>{lang === 'zh' ? '多路径候选: ' : 'Routes: '}{(node.endpoints?.length ? node.endpoints : [node.url]).join(' → ')}</span>
            </div>
          </div>
          {node.id === 'local' ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => { void toggleLocalDataCenterTag(node.tags.includes('数据中心')) }}
              data-testid="toggle-local-datacenter-btn"
            >
              {node.tags.includes('数据中心') ? (lang === 'zh' ? '移除数据中心标签' : 'Unset Data Center') : (lang === 'zh' ? '设为数据中心' : 'Set as Data Center')}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { void removeNode(node.id) }}>
              {lang === 'zh' ? '移除' : 'Remove'}
            </Button>
          )}
        </div>)}
      </div>

      {/* ---- Cluster Auto-Update Panel ---- */}
      <div className="dt-form dt-block" data-testid="cluster-update-panel">
        <div className="dt-live-head">
          <div>
            <h3 className="dt-block-title">
              {lang === 'zh' ? '🚀 全网自动更新（数据中心权威分发 · 忙完平滑重启）' : '🚀 Cluster Auto-Update'}
              {updateStatus && <Tag tone="info">#{updateStatus.localBuild.shortCommit}</Tag>}
            </h3>
            <span className="dt-hint">
              {lang === 'zh'
                ? `任意开发机可执行 pnpm release 或点击右侧发布：打包 Git Bundle + 编译产物存至数据中心（${updateStatus?.dataCenterName ?? '未指定'}），在线节点静默下载、等当前对话/工单结束后 1 秒切换，离线节点开机自动追平。`
                : 'Publishes Git bundle + compiled lib/ to the Data Center; online nodes drain active turns before restarting, offline nodes catch up on boot.'}
            </span>
          </div>
          <div className="dt-row-buttons">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => { void publishClusterUpdate() }} data-testid="cluster-publish-update-btn">
              {lang === 'zh' ? '🚀 打包本机并发布全网' : '🚀 Publish to cluster'}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { void checkClusterUpdate(false) }} data-testid="cluster-check-update-btn">
              {lang === 'zh' ? '🔍 检查更新' : '🔍 Check'}
            </Button>
            {updateStatus?.stagedUpdate && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { void checkClusterUpdate(true) }} data-testid="cluster-force-apply-btn">
                {lang === 'zh' ? '⚡ 立即重启生效' : '⚡ Restart now'}
              </Button>
            )}
          </div>
        </div>
        {updateStatus && (
          <div className="dt-pipeline-list">
            <div className="dt-msg-receipt" data-active="true">
              <div className="dt-msg-receipt-main">
                <Tag tone={updateStatus.latestRelease && updateStatus.latestRelease.buildId !== updateStatus.localBuild.buildId ? 'warning' : 'success'}>
                  {updateStatus.stagedUpdate
                    ? (lang === 'zh' ? '⏳ 已就绪待空闲' : '⏳ Waiting idle')
                    : (lang === 'zh' ? '本机运行中' : 'Local running')}
                </Tag>
                <strong className="dt-mono">{updateStatus.localBuild.buildId}</strong>
                {updateStatus.localBuild.subject && <span>{updateStatus.localBuild.subject}</span>}
                {updateStatus.busy.busy && <span className="dt-msg-receipt-branch">🔥 {updateStatus.busy.reasons.join('、')}</span>}
              </div>
              {updateStatus.latestRelease && (
                <span className="dt-mono dt-hint">
                  {lang === 'zh' ? `数据中心最新: ${updateStatus.latestRelease.buildId}` : `Latest: ${updateStatus.latestRelease.buildId}`}
                </span>
              )}
            </div>
            {updateStatus.peerStatuses.map(p => {
              const targetId = updateStatus.latestRelease?.buildId ?? updateStatus.localBuild.buildId
              const synced = p.reachable && p.buildId === targetId
              return (
                <div key={p.id} className="dt-msg-receipt" data-active={synced}>
                  <div className="dt-msg-receipt-main">
                    <Tag tone={!p.reachable ? 'neutral' : synced ? 'success' : 'warning'}>
                      {!p.reachable ? (lang === 'zh' ? '不可达' : 'Unreachable') : synced ? (lang === 'zh' ? '已同步' : 'Up to date') : p.stagedBuildId ? (lang === 'zh' ? '待空闲切换' : 'Draining') : (lang === 'zh' ? '待更新' : 'Behind')}
                    </Tag>
                    <strong>{p.name}</strong>
                    <span className="dt-mono dt-msg-receipt-branch">{p.buildId}</span>
                    {p.isDataCenter && <Tag tone="info">数据中心</Tag>}
                    {p.capabilities && <span className="dt-hint">{p.capabilities.platform} · Node {p.capabilities.node} · {lang === 'zh' ? '回执' : 'Receipts'} v{p.capabilities.receiptProtocol}
                      {Object.entries(p.capabilities.probes).map(([key, probe]) => <span key={key}> · {key} {probe.passed ? '✓' : '×'}</span>)}</span>}
                    {p.busy?.busy && <span className="dt-hint">🔥 {p.busy.reasons.join('、')}</span>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* ---- Data Center Backup, Import/Export & Rolling Snapshots Panel ---- */}
      <div className="dt-form dt-block" data-testid="datacenter-backup-panel">
        <div className="dt-live-head">
          <div>
            <h3 className="dt-block-title">
              {lang === 'zh' ? '💾 数据中心全量备份 · 导入导出 · 自动滚动快照' : '💾 Data Center Backup & Import/Export'}
              {backupStatus?.dataCenterName && <Tag tone="success">{backupStatus.dataCenterName}</Tag>}
            </h3>
            <span className="dt-hint">
              {backupStatus
                ? (() => {
                    const dcCfg = backupStatus.backupConfig?.datacenter
                    const autoText = !dcCfg || !dcCfg.enabled || !dcCfg.auto.enabled
                      ? '自动备份已关闭'
                      : dcCfg.auto.dailyAt
                        ? `每日 ${dcCfg.auto.dailyAt} 自动备份`
                        : `每 ${Math.round((dcCfg.auto.intervalMs / 3_600_000) * 10) / 10} 小时自动备份`
                    const retParts: string[] = []
                    if (dcCfg?.retention.maxTotalCount !== null && dcCfg?.retention.maxTotalCount !== undefined) retParts.push(`上限 ${dcCfg.retention.maxTotalCount} 份`)
                    if (dcCfg?.retention.maxAgeDays) retParts.push(`最多 ${dcCfg.retention.maxAgeDays} 天`)
                    if (dcCfg?.retention.maxTotalMb) retParts.push(`空间 ≤ ${dcCfg.retention.maxTotalMb} MB`)
                    if (dcCfg?.retention.gfs.enabled) retParts.push('GFS 分级')
                    if (dcCfg?.retention.byReason.manualSnapshot.protected) retParts.push('手动快照受保护')
                    const usedMb = ((backupStatus.totalSnapshotBytes ?? 0) / (1024 * 1024)).toFixed(2)
                    const freeText = backupStatus.freeDiskMb !== null && backupStatus.freeDiskMb !== undefined ? ` · 磁盘剩余 ${Math.round(backupStatus.freeDiskMb)} MB` : ''
                    return `当前权威库：地址 ${backupStatus.currentSummary.residentAddressCount} · 记忆 ${backupStatus.currentSummary.memoryCount} · 对话 ${backupStatus.currentSummary.assistantMessageCount} · 默契 ${backupStatus.currentSummary.personaLearningCount} · 表情 ${backupStatus.currentSummary.stickerCount}（原图 ${backupStatus.currentSummary.stickerFileCount}）。策略：${autoText}（${retParts.join(' / ') || '不限'}） · 现有 ${backupStatus.snapshots.length} 份共 ${usedMb} MB${freeText}。`
                  })()
                : (lang === 'zh' ? '正在读取数据中心备份状态…' : 'Loading backup status…')}
            </span>
          </div>
          <div className="dt-row-buttons">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={exportWithSecrets}
                onChange={e => setExportWithSecrets(e.target.checked)}
                data-testid="backup-include-secrets-checkbox"
              />
              {lang === 'zh' ? '含高德 Key 等密钥' : 'Include API keys'}
            </label>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => downloadBackupArchive()} data-testid="backup-export-download-btn">
              {lang === 'zh' ? '📥 导出下载全量包 (.rhbak.gz)' : '📥 Export (.rhbak.gz)'}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { void triggerManualSnapshot() }} data-testid="backup-manual-snapshot-btn">
              {lang === 'zh' ? '📸 立即拍快照' : '📸 Snapshot now'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void runBackupPrune(true) }} data-testid="backup-prune-preview-btn">
              {lang === 'zh' ? '🧹 预览清理' : '🧹 Prune preview'}
            </Button>
            {(backupStatus?.prunePreview?.removeCount ?? 0) > 0 && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { void runBackupPrune(false) }} data-testid="backup-prune-exec-btn">
                {lang === 'zh' ? `立即清理 (${backupStatus!.prunePreview!.removeCount})` : `Prune (${backupStatus!.prunePreview!.removeCount})`}
              </Button>
            )}
          </div>
        </div>

        <div className="dt-row-buttons">
          <select
            className="dt-select"
            style={{ width: 280 }}
            value={importMode}
            onChange={e => setImportMode(e.target.value as 'merge' | 'replace')}
            data-testid="backup-import-mode-select"
          >
            <option value="merge">{lang === 'zh' ? '导入模式：智能合并（推荐，不丢新增数据）' : 'Mode: Smart Merge (Recommended)'}</option>
            <option value="replace">{lang === 'zh' ? '导入模式：全量覆盖恢复（换机/灾备回滚）' : 'Mode: Full Replace'}</option>
          </select>
          <input
            ref={importFileRef}
            type="file"
            accept=".gz,.rhbak,.json"
            style={{ display: 'none' }}
            onChange={e => {
              const f = e.target.files?.[0]
              if (f) void importBackupFile(f)
            }}
            data-testid="backup-import-file-input"
          />
          <Button size="sm" variant="outline" disabled={busy} onClick={() => importFileRef.current?.click()} data-testid="backup-import-btn">
            {lang === 'zh' ? '📤 选择备份包导入恢复' : '📤 Import archive'}
          </Button>
        </div>

        {(backupStatus?.configTraces?.length ?? 0) > 0 && (
          <LayeredBackupConfigPanel
            lang={lang}
            traces={backupStatus!.configTraces!}
            scopes={backupStatus!.configScopes ?? []}
            disabled={busy}
            onMutated={async msg => {
              setFeedback(msg)
              await refreshClusterAndBackup()
            }}
          />
        )}

        {(backupStatus?.snapshots.length ?? 0) > 0 && (
          <div className="dt-pipeline-list" data-testid="backup-snapshots-list">
            {backupStatus!.snapshots.slice(0, backupStatus?.backupConfig?.datacenter.ui.listLimit ?? 20).map(snap => (
              <div key={snap.fileName} className="dt-msg-receipt">
                <div className="dt-msg-receipt-main">
                  <Tag tone={snap.reason === 'pre-import' ? 'warning' : snap.reason === 'auto-daily' ? 'info' : 'success'}>
                    {snap.reason === 'auto-daily' ? '每日自动' : snap.reason === 'pre-import' ? '导入前保护' : '手动快照'}
                  </Tag>
                  <strong className="dt-mono">{snap.fileName}</strong>
                  <span className="dt-hint">
                    · {formatSmartTimestamp(snap.createdAt, lang)} · {Math.max(1, Math.round(snap.sizeBytes / 1024))} KB · 地址 {snap.summary.residentAddressCount} / 记忆 {snap.summary.memoryCount} / 对话 {snap.summary.assistantMessageCount} / 表情 {snap.summary.stickerCount}
                  </span>
                </div>
                <div className="dt-msg-head-actions">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => downloadBackupArchive(snap.fileName)}>
                    {lang === 'zh' ? '📥 下载' : 'Download'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void restoreRollingSnapshot(snap.fileName) }} data-testid={`backup-restore-${snap.fileName}`}>
                    {lang === 'zh' ? '↩ 恢复此快照' : 'Restore'}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <details className="dt-conversation-settings">
        <summary>{lang === 'zh' ? '手动添加或补充节点多重地址' : 'Manually add or override LAN/Tailscale node'}</summary>
        <form className="dt-form" onSubmit={event => { void addNode(event) }}>
          <div className="dt-grid3">
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '节点 ID (如 worker-node)' : 'Node ID'}</span>
              <Input value={id} onChange={e => setId(e.target.value)} placeholder="worker-node" />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '显示名称' : 'Display name'}</span>
              <Input value={name} onChange={e => setName(e.target.value)} placeholder="Worker 节点" />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '首选局域网地址 (URL)' : 'Primary LAN URL'}</span>
              <Input value={url} onChange={e => setUrl(e.target.value)} placeholder="http://192.168.1.50:4318" />
            </label>
          </div>
          <div className="dt-grid3">
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '不变机器名 (Hostname)' : 'Invariant Hostname'}</span>
              <Input value={nodeHostname} onChange={e => setNodeHostname(e.target.value)} placeholder="worker-host" />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? 'Tailscale 固定名 (机器名.xxx.ts.net)' : 'Tailscale MagicDNS FQDN'}</span>
              <Input value={tailscaleDnsName} onChange={e => setTailscaleDnsName(e.target.value)} placeholder="worker-node.your-tailnet.ts.net" />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? 'Tailscale IP' : 'Tailscale IP'}</span>
              <Input value={tailscaleIps} onChange={e => setTailscaleIps(e.target.value)} placeholder="100.64.0.20" />
            </label>
          </div>
          <div className="dt-grid3">
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '能力标签 (供评估模型匹配)' : 'Capability tags'}</span>
              <Input value={tags} onChange={e => setTags(e.target.value)} placeholder="heavy-coding, windows, preferred" />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? 'Git 仓库路径 (可选)' : 'Git repo path'}</span>
              <Input value={gitUrl} onChange={e => setGitUrl(e.target.value)} placeholder="D:/example/RHarness" />
            </label>
            <div className="dt-field" style={{ justifyContent: 'flex-end' }}>
              <Button type="submit" variant="primary" disabled={busy || !id.trim() || !url.trim()}>
                {lang === 'zh' ? '保存节点' : 'Save node'}
              </Button>
            </div>
          </div>
        </form>
      </details>
    </div>
  </Modal>
}

const memoryScopes = {
  personal: ['仅个人助理', 'Personal assistant only'],
  worker: ['仅工程 Worker', 'Engineering workers only'],
  shared: ['个人助理和工程 Worker', 'Assistant and engineering workers'],
  project: ['指定项目', 'Project'],
  device: ['指定设备', 'Device'],
  role: ['个人助理角色', 'Assistant role'],
} as const

function scopeChoice(mem: MemoryEntryInfo): keyof typeof memoryScopes {
  return mem.scope === 'role' && mem.scopeKey === 'worker' ? 'worker' : mem.scope ?? 'shared'
}

function scopePayload(choice: keyof typeof memoryScopes) {
  if (choice === 'worker' || choice === 'role') return { scope: 'role', role: choice === 'worker' ? 'worker' : 'assistant' }
  return { scope: choice }
}

function memoryOriginLabel(mem: MemoryEntryInfo, lang: Lang) {
  if (mem.extraction) return lang === 'zh' ? '从你的消息自动提取' : 'Extracted from your message'
  if (mem.provenance?.reference === 'panel') return lang === 'zh' ? '在面板保存' : 'Saved in the panel'
  const labels = { assistant: ['助理保存', 'Saved by assistant'], worker: ['Worker 保存', 'Saved by worker'],
    orchestrator: ['主控保存', 'Saved by orchestrator'], user: ['来自用户，写入方式未记录', 'User source, capture method unknown'] }
  return labels[mem.source][lang === 'zh' ? 0 : 1]
}

function MemoryAndPluginsSection({
  lang,
  section,
  memories,
  messages,
  memoryBackups,
  plugins,
  onMemoriesUpdated,
  onMemoryBackupsUpdated,
  onPluginsUpdated,
}: {
  lang: Lang
  /** Which registered view of this workbench to render: plugin center, memory library, or SiYuan KB. */
  section: 'plugins' | 'memory' | 'siyuan'
  memories: MemoryEntryInfo[]
  messages?: AssistantMessageInfo[]
  memoryBackups: MemoryBackupInfo[]
  plugins: PluginDescriptorInfo[]
  onMemoriesUpdated: (next: MemoryEntryInfo[]) => void
  onMemoryBackupsUpdated: (next: MemoryBackupInfo[]) => void
  onPluginsUpdated: (next: PluginDescriptorInfo[]) => void
}) {
  const [title, setTitle] = useTextDraft('memory:add-title')
  const [content, setContent] = useTextDraft('memory:add-content')
  const [category, setCategory] = useState<MemoryCategoryInfo>('preference')
  const [scope, setScope] = useState<keyof typeof memoryScopes>('personal')
  const sourceMessages = useMemo(() => new Map(messages?.filter(m => !m.bot).map(m => [m.id, m.text])), [messages])
  const [tags, setTags] = useTextDraft('memory:add-tags')
  const [pinned, setPinned] = useState(true)
  const [milestoneDate, setMilestoneDate] = useTextDraft('memory:add-milestone-date')
  const [milestoneRecurrence, setMilestoneRecurrence] = useState<'yearly' | 'once'>('yearly')
  const [milestoneLeadDays, setMilestoneLeadDays] = useState('30, 14, 7, 1, 0')
  const [pluginCat, setPluginCat] = useState<string>('all')
  const [filterCat, setFilterCat] = useState<string>('all')
  const [searchQ, setSearchQ] = useTextDraft('memory:search')
  const [clearConfirmStep, setClearConfirmStep] = useState<0 | 1 | 2>(0)
  const [consolidateFeedback, setConsolidateFeedback] = useState('')
  const [siyuanInstances, setSiyuanInstances] = useState<{
    instance: 'siyuan' | 'siyuan-rh'
    label: string
    scope?: string
    error?: string
    notebooks: { id: string; name: string; closed?: boolean }[]
    recentDocs: { docId: string; notebookId: string; notebookName: string; title: string; hpath: string; updated?: string }[]
  }[]>([])
  const [siyuanFilterInst, setSiyuanFilterInst] = useState<'all' | 'siyuan' | 'siyuan-rh'>('all')
  const [siyuanQuery, setSiyuanQuery] = useTextDraft('memory:siyuan-search')
  const [siyuanSearchResults, setSiyuanSearchResults] = useState<{
    instance: 'siyuan' | 'siyuan-rh'
    instanceLabel: string
    docId: string
    blockId: string
    notebookName: string
    hpath: string
    type: string
    snippet: string
  }[]>()
  const [siyuanLoading, setSiyuanLoading] = useState(false)
  const [activePluginForPanel, setActivePluginForPanel] = useState<PluginDescriptorInfo>()
  const [pluginPanelData, setPluginPanelData] = useState<{
    pluginId: string
    enabled: boolean
    statusMetrics: { label: { zh: string; en: string }; value: string; tone?: 'success' | 'warning' | 'info' | 'neutral' }[]
    statusItems: { id: string; badge: string; badgeTone?: 'success' | 'warning' | 'info' | 'neutral'; title: string; subtitle?: string; time?: string }[]
    actions: { id: string; label: { zh: string; en: string }; variant?: 'primary' | 'outline' }[]
    settingsSchema: {
      key: string
      label: { zh: string; en: string }
      hint?: { zh: string; en: string }
      type: 'boolean' | 'select' | 'text' | 'number'
      options?: { value: string; label: string }[]
      defaultValue: unknown
    }[]
    settingsValues: Record<string, unknown>
  }>()
  const [pluginDraftConfig, setPluginDraftConfig] = useState<Record<string, unknown>>({})
  const [pluginPanelFeedback, setPluginPanelFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const openPluginPanel = async (pl: PluginDescriptorInfo) => {
    setActivePluginForPanel(pl)
    setPluginPanelFeedback('')
    try {
      const data = await standaloneFetch<NonNullable<typeof pluginPanelData>>(
        `plugins/${encodeURIComponent(pl.id)}/panel`,
        'GET',
      )
      setPluginPanelData(data)
      setPluginDraftConfig(data.settingsValues ?? {})
    } catch (err) {
      setPluginPanelFeedback(err instanceof Error ? err.message : String(err))
    }
  }

  const savePluginConfig = async () => {
    if (!activePluginForPanel || busy) return
    setBusy(true); setPluginPanelFeedback('')
    try {
      const res = await standaloneFetch<{ settingsValues: Record<string, unknown> }>(
        `plugins/${encodeURIComponent(activePluginForPanel.id)}/config`,
        'POST',
        { values: pluginDraftConfig },
      )
      setPluginDraftConfig(res.settingsValues)
      setPluginPanelFeedback(lang === 'zh' ? '✓ 插件设置已保存并实时生效' : '✓ Plugin settings saved')
      await openPluginPanel(activePluginForPanel)
    } catch (err) {
      setPluginPanelFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runPluginAction = async (actionId: string) => {
    if (!activePluginForPanel || busy) return
    setBusy(true); setPluginPanelFeedback('')
    try {
      const res = await standaloneFetch<{ message?: string }>(
        `plugins/${encodeURIComponent(activePluginForPanel.id)}/action`,
        'POST',
        { actionId },
      )
      const refreshed = await standaloneFetch<NonNullable<typeof pluginPanelData>>(
        `plugins/${encodeURIComponent(activePluginForPanel.id)}/panel`,
        'GET',
      )
      setPluginPanelData(refreshed)
      if (res.message) setPluginPanelFeedback(`✓ ${res.message}`)
    } catch (err) {
      setPluginPanelFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const loadSiyuanNotebooks = useCallback(() => {
    setSiyuanLoading(true)
    standaloneFetch<{ instances: typeof siyuanInstances }>('siyuan/notebooks', 'GET')
      .then(res => {
        if (res.instances) setSiyuanInstances(res.instances)
      })
      .catch(() => {})
      .finally(() => setSiyuanLoading(false))
  }, [])

  useEffect(() => {
    loadSiyuanNotebooks()
  }, [loadSiyuanNotebooks])

  const runSiyuanSearch = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!siyuanQuery.trim()) {
      setSiyuanSearchResults(undefined)
      return
    }
    setSiyuanLoading(true); setError('')
    try {
      const res = await standaloneFetch<{ items: NonNullable<typeof siyuanSearchResults> }>(
        `siyuan/search?q=${encodeURIComponent(siyuanQuery.trim())}&instance=${encodeURIComponent(siyuanFilterInst)}`,
        'GET',
      )
      setSiyuanSearchResults(res.items ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSiyuanLoading(false)
    }
  }

  const runConsolidate = async () => {
    if (busy) return
    setBusy(true); setError(''); setConsolidateFeedback('')
    try {
      const res = await standaloneFetch<{
        extractedCount: number
        mergedCount: number
        purgedNoiseCount: number
        memories: MemoryEntryInfo[]
        memoryBackups: MemoryBackupInfo[]
      }>('memories/consolidate', 'POST', {})
      onMemoriesUpdated(res.memories)
      onMemoryBackupsUpdated(res.memoryBackups)
      setConsolidateFeedback(
        lang === 'zh'
          ? `✨ 提炼与去重完成：从对话新提取 ${res.extractedCount} 条高价值记忆，合并重复 ${res.mergedCount} 条，清理无效状态噪音 ${res.purgedNoiseCount} 条`
          : `✨ Consolidated: extracted ${res.extractedCount}, merged ${res.mergedCount}, purged ${res.purgedNoiseCount} noise entries`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveMem = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() || !content.trim() || busy) return
    setBusy(true); setError('')
    try {
      const parsedLeads = milestoneLeadDays
        .split(/[\s,，]+/)
        .map(s => Number(s.trim()))
        .filter(n => Number.isFinite(n) && n >= 0 && n <= 365)
      const milestonePayload =
        category === 'milestone' || milestoneDate.trim()
          ? {
              targetDate: milestoneDate.trim() || '12-01',
              recurrence: milestoneRecurrence,
              leadDays: parsedLeads.length ? parsedLeads : [30, 14, 7, 1, 0],
            }
          : undefined
      const res = await standaloneFetch<{ memories: MemoryEntryInfo[]; memoryBackups?: MemoryBackupInfo[] }>('memories', 'POST', {
        title: title.trim(),
        content: content.trim(),
        category, ...scopePayload(scope),
        tags,
        pinned,
        ...(milestonePayload ? { milestone: milestonePayload } : {}),
      })
      onMemoriesUpdated(res.memories)
      if (res.memoryBackups) onMemoryBackupsUpdated(res.memoryBackups)
      setTitle(''); setContent(''); setTags(''); setMilestoneDate('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const togglePin = async (entry: MemoryEntryInfo) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ memories: MemoryEntryInfo[] }>('memories', 'POST', {
        id: entry.id,
        title: entry.title,
        content: entry.content,
        category: entry.category,
        tags: entry.tags,
        pinned: !entry.pinned,
      })
      onMemoriesUpdated(res.memories)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeMem = async (id: string) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ memories: MemoryEntryInfo[]; memoryBackups?: MemoryBackupInfo[] }>(`memories/${encodeURIComponent(id)}`, 'DELETE')
      onMemoriesUpdated(res.memories)
      if (res.memoryBackups) onMemoryBackupsUpdated(res.memoryBackups)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const [editingMemId, setEditingMemId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editContent, setEditContent] = useState('')
  const [editCategory, setEditCategory] = useState<MemoryCategoryInfo>('preference')
  const [editTags, setEditTags] = useState('')
  const [editPinned, setEditPinned] = useState(false)
  const [editScope, setEditScope] = useState<keyof typeof memoryScopes>('personal')
  const [editFeedback, setEditFeedback] = useState('')

  const startEditMem = (mem: MemoryEntryInfo) => {
    setEditingMemId(mem.id)
    setEditTitle(mem.title)
    setEditContent(mem.content)
    setEditCategory(mem.category)
    setEditTags(mem.tags.join(', '))
    setEditPinned(mem.pinned)
    setEditScope(scopeChoice(mem))
    setEditFeedback('')
  }

  // Edit = delete-old + add-new on the server: the previous version lands in the 30-day regret vault.
  const saveEditMem = async (id: string) => {
    if (busy || !editTitle.trim() || !editContent.trim()) return
    setBusy(true); setError(''); setEditFeedback('')
    try {
      const res = await standaloneFetch<{ memory: MemoryEntryInfo; replacedId: string; memories: MemoryEntryInfo[]; memoryBackups: MemoryBackupInfo[] }>(`memories/${encodeURIComponent(id)}`, 'PUT', {
        title: editTitle.trim(),
        content: editContent.trim(),
        category: editCategory,
        tags: editTags,
        pinned: editPinned,
        ...scopePayload(editScope),
      })
      onMemoriesUpdated(res.memories)
      onMemoryBackupsUpdated(res.memoryBackups)
      setEditingMemId(null)
      setEditFeedback(lang === 'zh'
        ? `✏️ 已保存修改：旧版本《${res.memory.title}》已移入 30 天反悔恢复箱（可在下方一键恢复），新版本即时生效。`
        : '✏️ Edit saved: previous version moved to the 30-day regret vault, new version is live.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const clearAllMemoriesConfirmed = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ memories: MemoryEntryInfo[]; memoryBackups: MemoryBackupInfo[] }>('memories/clear', 'POST', {
        confirmStep: 2,
        confirmed: true,
      })
      onMemoriesUpdated(res.memories)
      onMemoryBackupsUpdated(res.memoryBackups)
      setClearConfirmStep(0)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const restoreBackup = async (backupId: string) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ memories: MemoryEntryInfo[]; memoryBackups: MemoryBackupInfo[] }>(
        `memories/backups/${encodeURIComponent(backupId)}/restore`,
        'POST',
        {},
      )
      onMemoriesUpdated(res.memories)
      onMemoryBackupsUpdated(res.memoryBackups)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const togglePlugin = async (pluginId: string, enabled: boolean) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const res = await standaloneFetch<{ plugins: PluginDescriptorInfo[] }>(`plugins/${encodeURIComponent(pluginId)}/toggle`, 'POST', { enabled })
      onPluginsUpdated(res.plugins)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const filtered = memories.filter(m => {
    if (filterCat !== 'all' && m.category !== filterCat) return false
    if (!searchQ.trim()) return true
    const hay = `${m.title} ${m.content} ${m.tags.join(' ')}`.toLowerCase()
    return hay.includes(searchQ.trim().toLowerCase())
  })

  const filteredPlugins = plugins.filter(pl => {
    if (pluginCat === 'all') return true
    if (pluginCat === 'agent') return pl.category === 'assistant' || pl.category === 'memory'
    if (pluginCat === 'ui-slot') return pl.category === 'ui-slot' || Boolean(pl.uiSlot)
    if (pluginCat === 'distributed') return pl.category === 'distributed' || pl.category === 'scheduler'
    if (pluginCat === 'core-source') return pl.category === 'core' || pl.category === 'source'
    return true
  })

  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error}</p>}
    {section === 'plugins' && <>
    <section className="dt-pipeline-card" aria-label={lang === 'zh' ? '一等公民插件中心' : 'First-class Plugin Center'}>
      <div className="dt-live-head">
        <div>
          <h2>
            {lang === 'zh'
              ? `一等公民插件中心 (Cordis / DSH Plugin Host · 共 ${plugins.length} 个插件)`
              : `First-Class Plugin Center (${plugins.length} plugins)`}
          </h2>
          <span className="dt-hint">
            {lang === 'zh'
              ? '全系统插件化架构：涵盖个人助理、长期记忆、前端 UI 视图插槽 (ctx.slots)、分布式设备组、分时模型调度、Worktree 自动合入及外部消息源'
              : 'All backend agent loops, frontend UI slots (ctx.slots), distributed device group, scheduler, and sources registered as modular plugins'}
          </span>
        </div>
        <div className="dt-row-buttons">
          {([
            ['all', lang === 'zh' ? `全部 (${plugins.length})` : `All (${plugins.length})`],
            ['ui-slot', lang === 'zh' ? 'UI 视图与顶栏插槽' : 'UI Slots'],
            ['agent', lang === 'zh' ? '助理与记忆' : 'Assistant & Memory'],
            ['distributed', lang === 'zh' ? '分布式与调度' : 'Distributed & Scheduler'],
            ['core-source', lang === 'zh' ? '核心引擎与消息源' : 'Core & Sources'],
          ] as const).map(([key, label]) => (
            <Button
              key={key}
              size="sm"
              variant={pluginCat === key ? 'primary' : 'outline'}
              onClick={() => setPluginCat(key)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      <div className="dt-pipeline-list">
        {filteredPlugins.map(pl => <div key={pl.id} className="dt-msg-receipt" data-active={pl.enabled}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
            <div className="dt-msg-receipt-main">
              <Tag tone={pl.enabled ? 'success' : 'neutral'}>
                {pl.enabled ? (lang === 'zh' ? '已启用' : 'Enabled') : (lang === 'zh' ? '已停用' : 'Disabled')}
              </Tag>
              <strong>{lang === 'zh' ? pl.title.zh : pl.title.en}</strong>
              <span className="dt-mono dt-hint">{pl.packageName}</span>
              {pl.roles.map(r => <span key={r} className="dt-mono dt-msg-receipt-branch">
                {r === 'assistant'
                  ? (lang === 'zh' ? 'Claw 助理' : 'Assistant')
                  : r === 'orchestrator'
                    ? 'Eval'
                    : r === 'ui-slot'
                      ? (lang === 'zh' ? 'UI 插槽' : 'UI Slot')
                      : 'Worker'}
              </span>)}
              {pl.uiSlot && <span className="dt-mono dt-msg-receipt-branch">Slot: {pl.uiSlot}</span>}
              {pl.stats && <Tag tone="info">{lang === 'zh' ? pl.stats.zh : pl.stats.en}</Tag>}
            </div>
            <span className="dt-hint">{lang === 'zh' ? pl.description.zh : pl.description.en}</span>
            {pl.tools.length > 0 && <div className="dt-mono dt-hint">
              {lang === 'zh' ? '挂载工具：' : 'Tools: '}{pl.tools.join(', ')}
              {pl.promptSection ? ` · Prompt: [${pl.promptSection}]` : ''}
            </div>}
          </div>
          <div className="dt-row-buttons">
            <Button
              size="sm"
              variant="outline"
              onClick={() => { void openPluginPanel(pl) }}
              data-testid={`plugin-panel-btn-${pl.id}`}
            >
              {lang === 'zh' ? '🎛 状态与设置' : '🎛 Status & Settings'}
            </Button>
            {pl.canToggle ? <Switch
              checked={pl.enabled}
              disabled={busy}
              onChange={next => { void togglePlugin(pl.id, next) }}
              label={lang === 'zh' ? (pl.enabled ? '启用中' : '已停用') : (pl.enabled ? 'On' : 'Off')}
            /> : <Tag tone="info">{lang === 'zh' ? '核心常驻' : 'Core'}</Tag>}
          </div>
        </div>)}
      </div>
    </section>

    <Modal
      className="dt-fullscreen-modal"
      open={Boolean(activePluginForPanel)}
      onClose={() => { setActivePluginForPanel(undefined); setPluginPanelData(undefined) }}
      title={
        activePluginForPanel
          ? `🎛 ${lang === 'zh' ? activePluginForPanel.title.zh : activePluginForPanel.title.en}`
          : ''
      }
      closeLabel={lang === 'zh' ? '关闭 (ESC)' : 'Close (ESC)'}
      description={
        activePluginForPanel
          ? `${activePluginForPanel.packageName} · ${lang === 'zh' ? '插件自有「实时状态 + 独立设置」一体化面板' : 'Plugin Self-Owned Status & Settings Workbench'}`
          : undefined
      }
      footer={
        <div className="dt-live-head" style={{ width: '100%' }}>
          <span className="dt-hint">
            {pluginPanelFeedback || (lang === 'zh' ? '点击面板外或按 Esc 关闭' : 'Click outside the panel or press Esc to close')}
          </span>
          <div className="dt-row-buttons">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !activePluginForPanel}
              onClick={() => { if (activePluginForPanel) void openPluginPanel(activePluginForPanel) }}
            >
              {lang === 'zh' ? '↻ 刷新状态' : '↻ Refresh Status'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => { void savePluginConfig() }}
            >
              {lang === 'zh' ? '💾 保存插件设置' : '💾 Save Plugin Settings'}
            </Button>
          </div>
        </div>
      }
    >
      {pluginPanelData && (
        <div className="dt-form">
          <div className="dt-form dt-block">
            <div className="dt-live-head">
              <h3 className="dt-block-title">
                {lang === 'zh' ? '📊 实时状态与快捷动作 (Plugin Live Status & Actions)' : '📊 Live Status & Quick Actions'}
              </h3>
              <div className="dt-row-buttons">
                {pluginPanelData.actions.map(act => (
                  <Button
                    key={act.id}
                    size="sm"
                    variant={act.variant ?? 'outline'}
                    disabled={busy}
                    onClick={() => { void runPluginAction(act.id) }}
                  >
                    {lang === 'zh' ? act.label.zh : act.label.en}
                  </Button>
                ))}
              </div>
            </div>
            <div className="dt-grid3">
              {pluginPanelData.statusMetrics.map((m, idx) => (
                <div key={idx} className="dt-msg-receipt" data-active="true">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="dt-hint">{lang === 'zh' ? m.label.zh : m.label.en}</span>
                    <strong>{m.value}</strong>
                  </div>
                </div>
              ))}
            </div>
            {pluginPanelData.statusItems.length > 0 && (
              <div className="dt-pipeline-list" style={{ marginTop: 8 }}>
                {pluginPanelData.statusItems.map(item => (
                  <div key={item.id} className="dt-msg-receipt" data-active="true">
                    <div className="dt-msg-receipt-main">
                      <Tag tone={item.badgeTone ?? 'info'}>{item.badge}</Tag>
                      <strong>{item.title}</strong>
                      {item.subtitle && <span className="dt-mono dt-hint">{item.subtitle}</span>}
                      {item.time && <span className="dt-mono dt-hint">{formatSmartTimestamp(item.time, lang)}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="dt-form dt-block">
            <h3 className="dt-block-title">
              {lang === 'zh' ? '⚙️ 插件独立设置 (Plugin Self-Owned Settings)' : '⚙️ Plugin Self-Owned Settings'}
            </h3>
            <div className="dt-form">
              {pluginPanelData.settingsSchema.map(field => {
                const val = pluginDraftConfig[field.key] ?? field.defaultValue
                if (field.type === 'boolean') {
                  return (
                    <div key={field.key} className="dt-live-head">
                      <div>
                        <strong>{lang === 'zh' ? field.label.zh : field.label.en}</strong>
                        {field.hint && <div className="dt-hint">{lang === 'zh' ? field.hint.zh : field.hint.en}</div>}
                      </div>
                      <Switch
                        checked={Boolean(val)}
                        onChange={next => setPluginDraftConfig(prev => ({ ...prev, [field.key]: next }))}
                        label={Boolean(val) ? (lang === 'zh' ? '已开启' : 'On') : (lang === 'zh' ? '已关闭' : 'Off')}
                      />
                    </div>
                  )
                }
                if (field.type === 'select') {
                  return (
                    <label key={field.key} className="dt-field">
                      <span className="dt-field-head">{lang === 'zh' ? field.label.zh : field.label.en}</span>
                      {field.hint && <span className="dt-hint">{lang === 'zh' ? field.hint.zh : field.hint.en}</span>}
                      <select
                        className="dt-select"
                        value={String(val ?? '')}
                        onChange={e => setPluginDraftConfig(prev => ({ ...prev, [field.key]: e.target.value }))}
                      >
                        {(field.options ?? []).map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </label>
                  )
                }
                return (
                  <label key={field.key} className="dt-field">
                    <span className="dt-field-head">{lang === 'zh' ? field.label.zh : field.label.en}</span>
                    {field.hint && <span className="dt-hint">{lang === 'zh' ? field.hint.zh : field.hint.en}</span>}
                    <Input
                      type={field.type === 'number' ? 'number' : 'text'}
                      value={String(val ?? '')}
                      onChange={e =>
                        setPluginDraftConfig(prev => ({
                          ...prev,
                          [field.key]: field.type === 'number' ? Number(e.target.value) : e.target.value,
                        }))
                      }
                    />
                  </label>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </Modal>
    </>}

    {section === 'memory' && <>
    <section className="dt-pipeline-card" aria-label={lang === 'zh' ? '长期记忆库' : 'Long-term memory store'}>
      <div className="dt-live-head">
        <div>
          <h2>{lang === 'zh' ? '长期记忆库 (@rharness/plugin-memory)' : 'Long-Term Memory Store'}</h2>
          <span className="dt-hint">{lang === 'zh' ? '开启「常驻注入 (Pinned)」的记忆会自动注入每轮 System Prompt；未常驻记忆会在每轮对话根据语义与关键词自动召回 (Auto-Recall Top-4)；删除或清空的记忆移入 30 天保护备份箱' : 'Pinned memories are injected into every turn; non-pinned memories are auto-recalled per turn via hybrid match; deleted memories are backed up for 30 days'}</span>
        </div>
        <div className="dt-row-buttons">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => { void runConsolidate() }}
          >
            {lang === 'zh' ? '✨ 提炼与去重整理' : '✨ Consolidate & Dedupe'}
          </Button>
          {memories.length > 0 && clearConfirmStep === 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setClearConfirmStep(1)}
              data-testid="memory-clear-step0-btn"
            >
              {lang === 'zh' ? `清空全部记忆 (${memories.length})` : `Clear All Memories (${memories.length})`}
            </Button>
          )}
          {memories.length > 0 && clearConfirmStep === 1 && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setClearConfirmStep(2)}
                data-testid="memory-clear-step1-btn"
              >
                {lang === 'zh'
                  ? `⚠️ 第 1/2 次确认：确定将 ${memories.length} 条记忆移入 30 天备份目录？`
                  : `Step 1/2: Move ${memories.length} memories to 30-day backup?`}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setClearConfirmStep(0)}>
                {lang === 'zh' ? '取消' : 'Cancel'}
              </Button>
            </>
          )}
          {memories.length > 0 && clearConfirmStep === 2 && (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => { void clearAllMemoriesConfirmed() }}
                data-testid="memory-clear-step2-btn"
              >
                {lang === 'zh'
                  ? '🔒 第 2/2 次最终确认：立即清空并锁定备份 30 天（可随时恢复）'
                  : 'Step 2/2 Final Confirm: Clear & Lock Backup for 30 Days'}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setClearConfirmStep(0)}>
                {lang === 'zh' ? '取消' : 'Cancel'}
              </Button>
            </>
          )}
        </div>
      </div>
      {consolidateFeedback && <p className="dt-hint" role="status" style={{ color: 'var(--dsw-alias-state-success-primary)' }}>{consolidateFeedback}</p>}

      <form className="dt-form dt-block" onSubmit={event => { void saveMem(event) }}>
        <div className="dt-live-head">
          <h3 className="dt-block-title">{lang === 'zh' ? '新增 / 更新记忆条目' : 'Add or update memory'}</h3>
          <Switch
            checked={pinned}
            onChange={setPinned}
            label={lang === 'zh' ? '📌 常驻注入每轮 System Prompt' : '📌 Pin to System Prompt'}
          />
        </div>
        <div className="dt-grid3">
          <label className="dt-field">
            <span className="dt-field-head">{lang === 'zh' ? '记忆标题' : 'Title'}</span>
            <Input value={title} onChange={e => setTitle(e.target.value)} placeholder={lang === 'zh' ? '例如：我的代码风格与常用服务器偏好' : 'e.g. Coding preferences'} />
          </label>
          <label className="dt-field">
            <span className="dt-field-head">{lang === 'zh' ? '分类' : 'Category'}</span>
            <select
              className="dt-select"
              value={category}
              onChange={e => {
                const nextCat = e.target.value as MemoryCategoryInfo
                setCategory(nextCat)
                if (nextCat === 'milestone') setPinned(false)
              }}
            >
              <option value="milestone">{lang === 'zh' ? '🎂 重大事件 / 生日纪念日 (milestone · 阶梯提醒)' : '🎂 Milestone / Anniversary'}</option>
              <option value="preference">{lang === 'zh' ? '常驻偏好 (preference)' : 'Preference'}</option>
              <option value="device">{lang === 'zh' ? '设备与网络拓扑 (device)' : 'Device & Topology'}</option>
              <option value="project">{lang === 'zh' ? '项目规范 (project)' : 'Project convention'}</option>
              <option value="fact">{lang === 'zh' ? '日常事实 / 随手记 (fact)' : 'Fact / Note'}</option>
              <option value="episodic">{lang === 'zh' ? '跨工单经验 (episodic)' : 'Episodic lesson'}</option>
            </select>
          </label>
          <label className="dt-field">
            <span className="dt-field-head">{lang === 'zh' ? '适用范围' : 'Scope'}</span>
            <select className="dt-select" value={scope} onChange={event => setScope(event.target.value as typeof scope)}>
              {Object.entries(memoryScopes).map(([key, label]) => <option key={key} value={key}>{label[lang === 'zh' ? 0 : 1]}</option>)}
            </select>
          </label>
          <label className="dt-field">
            <span className="dt-field-head">{lang === 'zh' ? '检索标签 (逗号分隔)' : 'Tags'}</span>
            <Input value={tags} onChange={e => setTags(e.target.value)} placeholder="生日, 纪念日, 续费" />
          </label>
        </div>
        {category === 'milestone' && (
          <div className="dt-grid3">
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '目标日期 (MM-DD 或 YYYY-MM-DD)' : 'Target Date'}</span>
              <Input
                value={milestoneDate}
                onChange={e => setMilestoneDate(e.target.value)}
                placeholder={lang === 'zh' ? '例如：05-20 (每年循环) 或 2027-03-15' : 'e.g. 05-20 or 2027-03-15'}
              />
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '重复周期' : 'Recurrence'}</span>
              <select
                className="dt-select"
                value={milestoneRecurrence}
                onChange={e => setMilestoneRecurrence(e.target.value as 'yearly' | 'once')}
              >
                <option value="yearly">{lang === 'zh' ? '🔄 每年循环 (生日 / 纪念日 / 年度续期)' : 'Yearly'}</option>
                <option value="once">{lang === 'zh' ? '1️⃣ 单次重大节点 (指定年份)' : 'One-time'}</option>
              </select>
            </label>
            <label className="dt-field">
              <span className="dt-field-head">{lang === 'zh' ? '阶梯提醒天数 (提前1月/2周/1周/1天/当天)' : 'Lead Days'}</span>
              <Input
                value={milestoneLeadDays}
                onChange={e => setMilestoneLeadDays(e.target.value)}
                placeholder="30, 14, 7, 1, 0"
              />
            </label>
          </div>
        )}
        <label className="dt-field">
          <span className="dt-field-head">{lang === 'zh' ? '记忆详细内容' : 'Memory content'}</span>
          <textarea
            className="dt-textarea"
            rows={3}
            value={content}
            onChange={e => setContent(e.target.value)}
            placeholder={lang === 'zh' ? '输入希望智能体长期记住的事实、机器信息、个人习惯或备忘事项…' : 'Write durable facts, preferences, or notes…'}
          />
        </label>
        <div className="dt-row-buttons">
          <Button type="submit" variant="primary" size="sm" disabled={busy || !title.trim() || !content.trim()}>
            {lang === 'zh' ? '保存记忆' : 'Save memory'}
          </Button>
        </div>
      </form>

      <div className="dt-topic-switch">
        <Input
          value={searchQ}
          onChange={e => setSearchQ(e.target.value)}
          placeholder={lang === 'zh' ? '搜索记忆标题、内容或标签…' : 'Search memories…'}
        />
        <select className="dt-select" style={{ maxWidth: 200 }} value={filterCat} onChange={e => setFilterCat(e.target.value)}>
          <option value="all">{lang === 'zh' ? '全部分类' : 'All categories'}</option>
          <option value="milestone">{lang === 'zh' ? '🎂 生日与纪念日 (milestone)' : 'Milestones'}</option>
          <option value="preference">{lang === 'zh' ? '常驻偏好' : 'Preferences'}</option>
          <option value="device">{lang === 'zh' ? '设备拓扑' : 'Devices'}</option>
          <option value="project">{lang === 'zh' ? '项目规范' : 'Projects'}</option>
          <option value="fact">{lang === 'zh' ? '日常随手记' : 'Facts'}</option>
          <option value="episodic">{lang === 'zh' ? '历史经验' : 'Episodic'}</option>
        </select>
      </div>

      <div className="dt-pipeline-list">
        {!filtered.length && <p className="dt-hint">{lang === 'zh' ? '暂无匹配的记忆条目。' : 'No matching memories.'}</p>}
        {editFeedback && <p className="dt-hint" role="status">{editFeedback}</p>}
        {filtered.map(mem => <div key={mem.id} className="dt-msg-receipt" data-active={mem.pinned || Boolean(mem.milestone)}>
          {editingMemId === mem.id ? (
            <div className="dt-memory-edit-form" data-testid={`memory-edit-form-${mem.id}`}>
              <label className="dt-field">
                <span className="dt-field-head">{lang === 'zh' ? '标题' : 'Title'}</span>
                <Input value={editTitle} onChange={e => setEditTitle(e.target.value)} data-testid={`memory-edit-title-${mem.id}`} />
              </label>
              <label className="dt-field">
                <span className="dt-field-head">{lang === 'zh' ? '内容（可直接改）' : 'Content'}</span>
                <textarea className="dt-textarea" rows={4} value={editContent} onChange={e => setEditContent(e.target.value)} data-testid={`memory-edit-content-${mem.id}`} />
              </label>
              <div className="dt-persona-grid">
                <label className="dt-field">
                  <span className="dt-field-head">{lang === 'zh' ? '分类' : 'Category'}</span>
                  <select className="dt-select" value={editCategory} onChange={e => setEditCategory(e.target.value as MemoryCategoryInfo)}>
                    <option value="preference">preference</option>
                    <option value="device">device</option>
                    <option value="project">project</option>
                    <option value="fact">fact</option>
                    <option value="episodic">episodic</option>
                    <option value="milestone">milestone</option>
                  </select>
                </label>
                <label className="dt-field">
                  <span className="dt-field-head">{lang === 'zh' ? '标签（逗号分隔）' : 'Tags'}</span>
                  <Input value={editTags} onChange={e => setEditTags(e.target.value)} />
                </label>
                <label className="dt-field">
                  <span className="dt-field-head">{lang === 'zh' ? '谁能读取' : 'Who can read'}</span>
                  <select className="dt-select" value={editScope} onChange={e => setEditScope(e.target.value as keyof typeof memoryScopes)}>
                    {Object.entries(memoryScopes).map(([key, label]) => <option key={key} value={key}>{label[lang === 'zh' ? 0 : 1]}</option>)}
                  </select>
                </label>
                <label className="dt-field">
                  <span className="dt-field-head">{lang === 'zh' ? '常驻注入 Prompt' : 'Pinned'}</span>
                  <select className="dt-select" value={editPinned ? 'yes' : 'no'} onChange={e => setEditPinned(e.target.value === 'yes')}>
                    <option value="yes">{lang === 'zh' ? '📌 常驻' : 'Pinned'}</option>
                    <option value="no">{lang === 'zh' ? '非常驻' : 'Not pinned'}</option>
                  </select>
                </label>
              </div>
              <span className="dt-hint">{lang === 'zh' ? '保存 = 删除旧条目 + 新建修改后的条目：旧版本会自动进入下方 30 天反悔恢复箱，绝不丢失，随时可一键恢复。' : 'Saving replaces the entry: the old version is archived to the 30-day regret vault.'}</span>
              <div className="dt-row-buttons">
                <Button size="sm" variant="primary" disabled={busy || !editTitle.trim() || !editContent.trim()} onClick={() => { void saveEditMem(mem.id) }} data-testid={`memory-edit-save-${mem.id}`}>
                  {lang === 'zh' ? '💾 保存修改（旧版进恢复箱）' : 'Save (archive old)'}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditingMemId(null)}>
                  {lang === 'zh' ? '取消' : 'Cancel'}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
                <div className="dt-msg-receipt-main">
                  {mem.pinned && <Tag tone="success">{lang === 'zh' ? '📌 常驻注入 Prompt' : '📌 Pinned'}</Tag>}
                  <Tag tone={mem.category === 'milestone' ? 'warning' : 'info'}>
                    {mem.category === 'milestone' ? '🎂 重大事件/纪念日' : mem.category}
                  </Tag>
                  {mem.milestone && (
                    <Tag tone="info">
                      {`📅 ${mem.milestone.recurrence === 'yearly' ? '每年' : ''} ${mem.milestone.targetDate} · 提前 ${(mem.milestone.leadDays ?? [30, 14, 7, 1, 0]).join('/')} 天提醒`}
                    </Tag>
                  )}
                  <strong>{mem.title}</strong>
                  {mem.tags.map(t => <span key={t} className="dt-mono dt-msg-receipt-branch">#{t}</span>)}
                  <span className="dt-hint">{memoryScopes[scopeChoice(mem)][lang === 'zh' ? 0 : 1]}{mem.scope !== 'role' && mem.scopeKey && ' · ' + mem.scopeKey}
                    {!mem.scope && (lang === 'zh' ? '（旧条目，范围待核对）' : ' (legacy scope, needs review)')}</span>
                  <span className="dt-hint">{memoryOriginLabel(mem, lang)}
                    {' · '}{formatSmartTimestamp(mem.updatedAt, lang)}{!mem.extraction && mem.provenance?.reference !== 'panel' && mem.provenance && ' · ' + mem.provenance.reference}</span>
                </div>
                <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{mem.content}</div>
                {mem.extraction && <details><summary>{lang === 'zh' ? '查看来源消息' : 'View source message'}</summary>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{sourceMessages.get(mem.extraction.messageId ?? '') ??
                    (lang === 'zh' ? '当前聊天记录中找不到对应原话。' : 'The source message is unavailable in this chat history.')}</p>
                </details>}
              </div>
              <div className="dt-row-buttons">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => startEditMem(mem)} data-testid={`memory-edit-btn-${mem.id}`}>
                  {lang === 'zh' ? '✏️ 编辑' : '✏️ Edit'}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => { void togglePin(mem) }}>
                  {mem.pinned ? (lang === 'zh' ? '取消常驻' : 'Unpin') : (lang === 'zh' ? '设为常驻' : 'Pin')}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void removeMem(mem.id) }}>
                  {lang === 'zh' ? '移入30天备份' : 'Delete (30d Backup)'}
                </Button>
              </div>
            </>
          )}
        </div>)}
      </div>

      {/* 30-Day Regret & Recovery Vault (`memory-backups/`) */}
      <div className="dt-form dt-block" data-testid="memory-backup-vault">
        <div className="dt-live-head">
          <div>
            <h3 className="dt-block-title">
              {lang === 'zh'
                ? `🛡 记忆备份与 30 天反悔恢复箱 (memory-backups/ · 共 ${memoryBackups.length} 份备份)`
                : `🛡 30-Day Memory Backup & Recovery Vault (${memoryBackups.length})`}
            </h3>
            <span className="dt-hint">
              {lang === 'zh'
                ? '被清空或单条删除的记忆均保存在磁盘 memory-backups/ 目录下：30 天内受保护不可手动彻底删除、随时可一键反悔恢复；满 30 天后系统自动清理。'
                : 'Cleared or deleted memories are locked in memory-backups/ for 30 days: cannot be manually deleted within 30 days, can be restored anytime, and auto-purge after 30 days.'}
            </span>
          </div>
        </div>
        {memoryBackups.length === 0 ? (
          <p className="dt-hint">{lang === 'zh' ? '当前暂无已删除的记忆备份。' : 'No memory backups currently.'}</p>
        ) : (
          <div className="dt-pipeline-list">
            {memoryBackups.map(bak => {
              const remainingDays = Math.max(
                1,
                Math.ceil((Date.parse(bak.expiresAt) - Date.now()) / (24 * 60 * 60 * 1000)),
              )
              return (
                <div key={bak.id} className="dt-msg-receipt" data-active="true" data-testid={`memory-backup-${bak.id}`}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
                    <div className="dt-msg-receipt-main">
                      <Tag tone="warning">
                        {lang === 'zh' ? `🔒 30天保护期 · 剩余 ${remainingDays} 天自动清理` : `🔒 Protected · ${remainingDays}d left`}
                      </Tag>
                      <Tag tone="info">
                        {bak.reason === 'clear-all'
                          ? (lang === 'zh' ? `清空全部记忆备份 (${bak.count} 条)` : `Full Clear Backup (${bak.count})`)
                          : bak.reason === 'edit-replace'
                            ? (lang === 'zh' ? `✏️ 编辑替换的前版本 (${bak.count} 条)` : `Pre-Edit Version (${bak.count})`)
                            : (lang === 'zh' ? `单条删除备份 (${bak.count} 条)` : `Single Delete Backup (${bak.count})`)}
                      </Tag>
                      <span className="dt-mono dt-hint">
                        {formatSmartTimestamp(bak.deletedAt, lang)} · {bak.id}
                      </span>
                    </div>
                    <div style={{ fontSize: 13 }}>
                      {bak.entries.map(e => `【${e.title}】${e.content.slice(0, 80)}${e.content.length > 80 ? '…' : ''}`).join(' ｜ ')}
                    </div>
                  </div>
                  <div className="dt-row-buttons">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => { void restoreBackup(bak.id) }}
                      data-testid={`restore-backup-${bak.id}`}
                    >
                      {lang === 'zh' ? '↩ 一键恢复 (反悔恢复)' : '↩ Restore Backup'}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
    </>}

    {section === 'siyuan' && plugins.some(p => p.id === 'dsh-personal-skills' && p.enabled) && <section className="dt-pipeline-card" aria-label={lang === 'zh' ? '思源双实例知识库' : 'SiYuan Dual-Instance Knowledge Base'}>
      <div className="dt-live-head">
        <div>
          <h2>
            {lang === 'zh'
              ? '思源双实例知识库 (SiYuan Knowledge Base · 🏠 共享库 siyuan + 🔒 私有库 siyuan_rh)'
              : 'SiYuan Dual-Instance Knowledge Base (siyuan + siyuan_rh)'}
          </h2>
          <span className="dt-hint">
            {lang === 'zh'
              ? '只读连接外部思源笔记实例作为唯一真实知识源（自动拦截私密笔记本并执行敏感字段脱敏），点击任意文档即可在网页 Markdown 阅读器中打开'
              : 'Read-only bridge to configured SiYuan instances with gateway-level privacy guardrails; click any note to open in the Markdown reader'}
          </span>
        </div>
        <div className="dt-row-buttons">
          <Button size="sm" variant="outline" disabled={siyuanLoading} onClick={loadSiyuanNotebooks}>
            {lang === 'zh' ? '↻ 刷新思源目录' : '↻ Refresh SiYuan'}
          </Button>
        </div>
      </div>

      <div className="dt-grid3">
        {siyuanInstances.map(inst => (
          <div key={inst.instance} className="dt-msg-receipt" data-active="true">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
              <div className="dt-msg-receipt-main">
                <Tag tone={inst.instance === 'siyuan' ? 'info' : 'success'}>
                  {inst.instance === 'siyuan' ? '🏠 家庭共用 (siyuan)' : '🔒 个人私有 (siyuan_rh)'}
                </Tag>
                <strong>{inst.notebooks.length} {lang === 'zh' ? '个笔记本' : 'notebooks'}</strong>
              </div>
              <div className="dt-row-buttons">
                {inst.notebooks.map(nb => (
                  <span key={nb.id} className="dt-mono dt-msg-receipt-branch">📁 {nb.name}</span>
                ))}
              </div>
              {inst.error && <span className="dt-error">{inst.error}</span>}
            </div>
          </div>
        ))}
      </div>

      <form className="dt-topic-switch" onSubmit={e => { void runSiyuanSearch(e) }}>
        <Input
          value={siyuanQuery}
          onChange={e => {
            setSiyuanQuery(e.target.value)
            if (!e.target.value.trim()) setSiyuanSearchResults(undefined)
          }}
          placeholder={lang === 'zh' ? '全文检索思源笔记标题或正文关键词…' : 'Search across SiYuan notes…'}
        />
        <select
          className="dt-select"
          style={{ maxWidth: 240 }}
          value={siyuanFilterInst}
          onChange={e => setSiyuanFilterInst(e.target.value as typeof siyuanFilterInst)}
        >
          <option value="all">{lang === 'zh' ? '全部实例 (siyuan + siyuan_rh)' : 'Both instances'}</option>
          <option value="siyuan">{lang === 'zh' ? '🏠 共享库 (siyuan)' : 'Shared (siyuan)'}</option>
          <option value="siyuan-rh">{lang === 'zh' ? '🔒 私有库 (siyuan_rh)' : 'Private (siyuan_rh)'}</option>
        </select>
        <Button type="submit" size="sm" variant="primary" disabled={siyuanLoading}>
          {lang === 'zh' ? '🔍 检索思源' : '🔍 Search'}
        </Button>
        {siyuanSearchResults !== undefined && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => { setSiyuanQuery(''); setSiyuanSearchResults(undefined) }}
          >
            {lang === 'zh' ? '返回最近文档' : 'Clear'}
          </Button>
        )}
      </form>

      {siyuanLoading && <p className="dt-hint">{lang === 'zh' ? '正在通过安全通道查询思源笔记…' : 'Querying SiYuan…'}</p>}

      <div className="dt-pipeline-list">
        {siyuanSearchResults !== undefined ? (
          <>
            {siyuanSearchResults.map(item => (
              <div key={`${item.instance}-${item.blockId}`} className="dt-msg-receipt" data-active="true">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
                  <div className="dt-msg-receipt-main">
                    <Tag tone={item.instance === 'siyuan' ? 'info' : 'success'}>{item.instanceLabel}</Tag>
                    <span className="dt-mono dt-msg-receipt-branch">📁 {item.notebookName}</span>
                    <strong>{item.hpath}</strong>
                  </div>
                  {item.snippet && <div className="dt-hint" style={{ fontSize: 12.5 }}>{item.snippet}</div>}
                </div>
                <div className="dt-row-buttons">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openMarkdownViewer(`siyuan/${item.instance}/${item.docId}.md`)}
                  >
                    {lang === 'zh' ? '📄 在阅读器打开全文' : '📄 Open Document'}
                  </Button>
                </div>
              </div>
            ))}
            {siyuanSearchResults.length === 0 && (
              <p className="dt-hint">{lang === 'zh' ? '未在思源笔记中找到匹配内容。' : 'No matching notes found in SiYuan.'}</p>
            )}
          </>
        ) : (
          siyuanInstances
            .filter(inst => siyuanFilterInst === 'all' || inst.instance === siyuanFilterInst)
            .flatMap(inst =>
              inst.recentDocs.map(doc => ({
                ...doc,
                instance: inst.instance,
                instanceLabel: inst.instance === 'siyuan' ? '🏠 家庭共用 (siyuan)' : '🔒 个人私有 (siyuan_rh)',
              })),
            )
            .map(doc => (
              <div key={`${doc.instance}-${doc.docId}`} className="dt-msg-receipt" data-active="true">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 0 }}>
                  <div className="dt-msg-receipt-main">
                    <Tag tone={doc.instance === 'siyuan' ? 'info' : 'success'}>{doc.instanceLabel}</Tag>
                    <span className="dt-mono dt-msg-receipt-branch">📁 {doc.notebookName}</span>
                    <strong>{doc.title}</strong>
                    <span className="dt-mono dt-hint">{doc.hpath}</span>
                  </div>
                </div>
                <div className="dt-row-buttons">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openMarkdownViewer(`siyuan/${doc.instance}/${doc.docId}.md`)}
                  >
                    {lang === 'zh' ? '📄 在阅读器打开全文' : '📄 Open Document'}
                  </Button>
                </div>
              </div>
            ))
        )}
      </div>
    </section>}
  </div>
}

function PipelineAuditSection({
  rows,
  lang,
  onInspectSession,
}: {
  rows: PipelineRow[]
  lang: Lang
  onInspectSession: (sessionId: string) => void
}) {
  if (!rows.length) {
    return <p className="dt-hint">{lang === 'zh' ? '暂无触发记录。在上方发送一条消息即可看到 4 阶段全链路流转。' : 'No triggers yet. Send a message above to see its 4-stage pipeline journey.'}</p>
  }
  return <div className="dt-pipeline-list" role="region" aria-label={lang === 'zh' ? '4 阶段全链路管线追踪' : '4-stage pipeline audit'}>
    {rows.map(row => {
      const intakeTone = row.intake.kind === 'created'
        ? 'success'
        : row.intake.kind === 'followup' || row.intake.kind === 'evaluating'
          ? 'info'
          : row.intake.kind === 'filtered'
            ? 'warning'
            : 'neutral'
      const delivTone = row.delivery.state === 'merged'
        ? 'success'
        : row.delivery.state === 'running'
          ? 'info'
          : 'neutral'
      const delivLabel = row.delivery.state === 'merged'
        ? (lang === 'zh' ? '已完成并合入 main' : 'Merged into main')
        : row.delivery.state === 'running'
          ? (lang === 'zh' ? '正在执行' : 'Running')
          : row.delivery.state === 'completed'
            ? (lang === 'zh' ? '已结束' : 'Ended')
            : (lang === 'zh' ? '无交付动作' : 'No delivery')
      return <div key={row.triggerId} className="dt-pipeline-row">
        <div className="dt-pipeline-cell">
          <span className="dt-pipeline-stage">{lang === 'zh' ? '1. 来源与触发 (Trigger)' : '1. Source & Trigger'}</span>
          <strong className="dt-pipeline-text">{row.text || (lang === 'zh' ? '（图片消息）' : '(Image message)')}</strong>
          <span className="dt-mono dt-hint">{row.threadKey} · {formatSmartTimestamp(row.at, lang)}</span>
        </div>
        <div className="dt-pipeline-cell">
          <span className="dt-pipeline-stage">{lang === 'zh' ? '2. 路由与评估 (Intake / Eval)' : '2. Intake & Eval'}</span>
          <div><Tag tone={intakeTone}>{lang === 'zh' ? row.intake.label.zh : row.intake.label.en}</Tag></div>
          <span className="dt-hint">{lang === 'zh' ? row.intake.detail.zh : row.intake.detail.en}</span>
        </div>
        <div className="dt-pipeline-cell">
          <span className="dt-pipeline-stage">{lang === 'zh' ? '3. 归属工单 (Ticket)' : '3. Ticket'}</span>
          {row.ticket ? <>
            <strong className="dt-pipeline-text">#{row.ticket.id.slice(0, 6)} · {row.ticket.title}</strong>
            <span className="dt-mono dt-hint">
              {row.ticket.nodeName ? `🖥 ${row.ticket.nodeName} · ` : ''}{row.ticket.branch ?? row.ticket.sessionId}
            </span>
          </> : <span className="dt-hint">{lang === 'zh' ? '未关联工单' : 'No ticket'}</span>}
        </div>
        <div className="dt-pipeline-cell">
          <span className="dt-pipeline-stage">{lang === 'zh' ? '4. 交付结果 (Outbox / Git)' : '4. Delivery & Git'}</span>
          <div className="dt-pipeline-deliv-head">
            <Tag tone={delivTone}>{delivLabel}</Tag>
            {row.ticket && <button
              type="button"
              className="dt-receipt-inspect-btn"
              onClick={() => onInspectSession(row.ticket!.sessionId)}
            >
              {lang === 'zh' ? '检视执行流' : 'Inspect'}
            </button>}
          </div>
          {row.delivery.summary && <span className="dt-hint dt-pipeline-summary">{row.delivery.summary}</span>}
        </div>
      </div>
    })}
  </div>
}

function SessionConsoleModal({ sessionId, lang, onClose, onSelectSession }: {
  sessionId: string | undefined; lang: 'zh' | 'en'; onClose: () => void; onSelectSession: (id: string) => void
}) {
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [toolName, setToolName] = useState('')
  const [toolArgs, setToolArgs] = useTextDraft(`session-console:${sessionId ?? 'none'}:tool-args`, '{}')
  const [replyText, setReplyText] = useTextDraft(`session-console:${sessionId ?? 'none'}:reply`)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const { detail, error, updated } = useLiveSession(sessionId, revision)
  useEffect(() => {
    epoch.current++
    setBusy(false)
    setToolName(''); setFeedback('')
    if (!sessionId) return
    const controller = new AbortController()
    void standaloneFetch<{ sessions: SessionSummary[] }>('sessions', 'GET', undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setSessions(result.sessions) })
      .catch(err => { if (!controller.signal.aborted) setFeedback(String(err)) })
    return () => controller.abort()
  }, [sessionId])
  const selectedTool = toolName || detail?.tools[0]?.name || ''
  const callTool = async (event: FormEvent) => {
    event.preventDefault()
    if (!sessionId || !selectedTool || busy) return
    const requestEpoch = epoch.current
    setBusy(true); setFeedback('')
    try {
      const output = await standaloneFetch<{ result: unknown }>(`sessions/${encodeURIComponent(sessionId)}/tool`, 'POST', {
        name: selectedTool, args: JSON.parse(toolArgs) as unknown,
      })
      if (epoch.current !== requestEpoch) return
      setFeedback(JSON.stringify(output.result, null, 2)); setRevision(value => value + 1)
    } catch (err) { if (epoch.current === requestEpoch) setFeedback(err instanceof Error ? err.message : String(err)) }
    finally { if (epoch.current === requestEpoch) setBusy(false) }
  }
  const sendReply = async () => {
    if (!sessionId || busy) return
    const requestEpoch = epoch.current
    setBusy(true); setFeedback('')
    try {
      await standaloneFetch(`sessions/${encodeURIComponent(sessionId)}/reply`, 'POST', { text: replyText, endTurn: true })
      if (epoch.current !== requestEpoch) return
      setReplyText(''); setRevision(value => value + 1)
    } catch (err) { if (epoch.current === requestEpoch) setFeedback(err instanceof Error ? err.message : String(err)) }
    finally { if (epoch.current === requestEpoch) setBusy(false) }
  }
  return <Modal className="dt-session-modal" open={!!sessionId} onClose={onClose}
    title={detail ? detail.title : (sessionId ?? '')} closeLabel={lang === 'zh' ? '关闭' : 'Close'}
    description={detail ? `${detail.model.provider} / ${detail.model.model} · ${updated} · ${detail.cwd}` : undefined}>
    <div className="dt-form">
      {sessions.length > 0 && <label className="dt-field"><span className="dt-field-head">{lang === 'zh' ? '切换会话' : 'Switch session'}</span>
        <select className="dt-select" value={sessionId ?? ''} onChange={event => onSelectSession(event.target.value)}>
          {sessions.map(session => <option key={session.id} value={session.id}>{session.title} · {session.status}</option>)}
        </select></label>}
      {error && <p className="dt-error" role="status">{error}</p>}
      {detail && <>
        <SessionActivity key={sessionId} detail={detail} lang={lang} />
        <details className="dt-console-debug"><summary>{lang === 'zh' ? '调试与人工操作' : 'Debug and human controls'}</summary>
          <form className="dt-field" onSubmit={event => { void callTool(event) }}>
            <label className="dt-field"><span className="dt-field-head">{lang === 'zh' ? '角色工具' : 'Role tool'}</span>
              <select className="dt-select" value={selectedTool} onChange={event => setToolName(event.target.value)}>
                {detail.tools.map(tool => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
              </select></label>
            {detail.tools.filter(tool => tool.name === selectedTool).map(tool => <details key={tool.name}><summary>{lang === 'zh' ? '工具定义' : 'Tool definition'} · {tool.plugin} · {tool.role} · {tool.version?.slice(0,8)}{tool.enabled === false ? (lang === 'zh' ? ' · 已停用' : ' · Disabled') : ''}</summary><p>{tool.description}</p><pre className="dt-raw-events">{JSON.stringify(tool.parameters,null,2)}</pre></details>)}
            {detail.id.startsWith('worker-') && <div className="dt-row-buttons">{(['progress', 'ready'] as const).map(state =>
              <Button key={state} size="sm" onClick={() => { setToolName('orchestrator_report'); setToolArgs(JSON.stringify({ state,
                summary: state === 'ready' ? '已完成实现并通过全部验证。' : '正在分析并实现改动…' }, null, 2)) }}>
                {state === 'ready' ? (lang === 'zh' ? '填入就绪报告' : 'Preset: ready') : (lang === 'zh' ? '填入进展报告' : 'Preset: progress')}</Button>)}</div>}
            <textarea className="dt-textarea dt-mono" rows={4} aria-label={lang === 'zh' ? '工具参数' : 'Tool arguments'}
              value={toolArgs} onChange={event => setToolArgs(event.target.value)} />
            <Button type="submit" variant="outline" size="sm" disabled={busy || !selectedTool}>{lang === 'zh' ? '执行工具' : 'Run tool'}</Button>
          </form>
          <label className="dt-field"><span className="dt-field-head">{lang === 'zh' ? '人工助手回复' : 'Human assistant reply'}</span>
            <textarea className="dt-textarea" rows={3} value={replyText} onChange={event => setReplyText(event.target.value)} /></label>
          <Button size="sm" disabled={busy} onClick={() => { void sendReply() }}>{lang === 'zh' ? '发送回复并结束回合' : 'Reply and end turn'}</Button>
          <details><summary>{lang === 'zh' ? '原始会话事件' : 'Raw session events'} ({detail.events.length})</summary>
            <pre className="dt-raw-events">{JSON.stringify(detail.events.slice(-20), null, 2)}</pre></details>
        </details>
      </>}
      {feedback && <pre className="dt-raw-events" role="status">{feedback}</pre>}
    </div>
  </Modal>
}

interface MarkdownCatalogItem {
  path: string
  title: string
  group: 'artifacts' | 'worktree' | 'docs'
  size: number
  updatedAt: string
  nodeName: string
}

interface MarkdownDocPayload {
  path: string
  resolvedPath: string
  title: string
  content: string
  size: number
  updatedAt: string
  sourceNode?: string
  focusLine?: number
}

function MarkdownReaderModal({
  open,
  target,
  lang,
  onClose,
  onSelectPath,
}: {
  open: boolean
  target: { path: string; line?: number; basePath?: string; sourceNode?: string } | undefined
  lang: Lang
  onClose: () => void
  onSelectPath: (path: string, line?: number, basePath?: string, sourceNode?: string) => void
}) {
  const [catalog, setCatalog] = useState<MarkdownCatalogItem[]>([])
  const [doc, setDoc] = useState<MarkdownDocPayload>()
  const [customPath, setCustomPath] = useTextDraft('markdown:custom-path')
  const [mode, setMode] = useState<'rendered' | 'raw'>('rendered')
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  // Load the document catalog when modal opens
  useEffect(() => {
    if (!open) return
    let cancelled = false
    standaloneFetch<{ items: MarkdownCatalogItem[] }>('markdown/list', 'GET')
      .then(res => {
        if (cancelled) return
        setCatalog(res.items ?? [])
        if (!target?.path && res.items?.length) {
          onSelectPath(res.items[0]!.path)
        }
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [open, target?.path, onSelectPath])

  // Load the requested `.md` file whenever `target.path` changes
  useEffect(() => {
    if (!open || !target?.path) return
    let cancelled = false
    setLoading(true)
    setError('')
    setCustomPath(target.path)
    const qPath = target.line ? `${target.path}:${target.line}` : target.path
    const qs = new URLSearchParams({ path: qPath })
    if (target.basePath) qs.set('base', target.basePath)
    if (target.sourceNode) qs.set('node', target.sourceNode)
    standaloneFetch<MarkdownDocPayload & { ext?: string }>(`markdown/read?${qs.toString()}`, 'GET')
      .then(res => {
        if (cancelled) return
        setDoc(res)
        setMode(/\.(?:md|markdown|html?)$/i.test(res.path) ? "rendered" : "raw")
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [open, target?.path, target?.line, target?.basePath, target?.sourceNode])

  const headings = useMemo(() => {
    if (!doc?.content || !/\.(?:md|markdown)$/i.test(doc.path)) return []
    const blocks = markdownTokens(doc.content)
    return blocks.flatMap((b, index) =>
      b.type === 'heading' ? [{ index, level: b.depth, text: b.text, id: headingAnchorId('md-reader', index) }] : [],
    )
  }, [doc?.content, doc?.path])

  const scrollToHeading = (id: string) => {
    const el = document.getElementById(id)
    el?.scrollIntoView?.({ behavior: 'instant' as ScrollBehavior, block: 'start' })
  }

  const copyContent = async () => {
    if (!doc?.content) return
    try {
      await navigator.clipboard.writeText(doc.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  const downloadMarkdown = () => {
    if (!doc?.content) return
    const blob = new Blob([doc.content], { type: /\.html?$/i.test(doc.path) ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = doc.path.split('/').at(-1) || 'document.md'
    a.click()
    URL.revokeObjectURL(url)
  }

  const lineCount = doc?.content ? doc.content.split('\n').length : 0
  const artifactsList = catalog.filter(c => c.group === 'artifacts' || c.group === 'worktree')
  const docsList = catalog.filter(c => c.group === 'docs')

  return (
    <Modal
      className="dt-fullscreen-modal"
      open={open}
      onClose={onClose}
      title={doc ? doc.title : (lang === 'zh' ? '文档阅读器' : 'Document viewer')}
      closeLabel={lang === 'zh' ? '关闭 (ESC)' : 'Close (ESC)'}
      description={
        doc
          ? `${doc.path}${doc.sourceNode ? ` · 节点 ${doc.sourceNode}` : ''} · ${lineCount} 行 · ${formatSmartTimestamp(doc.updatedAt, lang)}`
          : (lang === 'zh' ? '点击文档外、按 Esc 或使用关闭按钮退出' : 'Click outside the document or press Esc to close')
      }
      footer={
        <div className="dt-live-head" style={{ width: '100%' }}>
          <div className="dt-row-buttons">
            <div className="dt-mode-switcher" role="tablist" aria-label={lang === 'zh' ? '阅读视图模式' : 'Reader view mode'}>
              <button
                type="button"
                role="tab"
                className="dt-mode-tab"
                aria-selected={mode === 'rendered'}
                onClick={() => setMode('rendered')}
              >
                {lang === 'zh' ? '预览' : 'Preview'}
              </button>
              <button
                type="button"
                role="tab"
                className="dt-mode-tab"
                aria-selected={mode === 'raw'}
                onClick={() => setMode('raw')}
              >
                {lang === 'zh' ? '源码' : 'Source'}
              </button>
            </div>
            {doc && (
              <>
                <Button size="sm" variant="outline" onClick={() => { void copyContent() }}>
                  {copied ? (lang === 'zh' ? '✓ 已复制全文' : '✓ Copied') : (lang === 'zh' ? '复制全文' : 'Copy')}
                </Button>
                <Button size="sm" variant="outline" onClick={downloadMarkdown}>
                  {lang === 'zh' ? '下载' : 'Download'}
                </Button>
              </>
            )}
          </div>
          <Button size="sm" variant="primary" onClick={onClose}>
            {lang === 'zh' ? '关闭 (ESC)' : 'Close (ESC)'}
          </Button>
        </div>
      }
    >
      <div className="dt-form">
        <div className="dt-topic-switch">
          <select
            className="dt-select"
            style={{ maxWidth: 360 }}
            aria-label={lang === 'zh' ? '选择文档' : 'Select document'}
            value={doc?.path ?? target?.path ?? ''}
            onChange={e => { if (e.target.value) onSelectPath(e.target.value) }}
          >
            {artifactsList.length > 0 && (
              <optgroup label={lang === 'zh' ? '📦 调研与方案产物 (.artifacts / 工单)' : '📦 Artifacts & Plans'}>
                {artifactsList.map(item => (
                  <option key={item.path} value={item.path}>
                    {item.title} ({item.path})
                  </option>
                ))}
              </optgroup>
            )}
            {docsList.length > 0 && (
              <optgroup label={lang === 'zh' ? '项目与架构文档 (docs)' : 'Project & Architecture Docs'}>
                {docsList.map(item => (
                  <option key={item.path} value={item.path}>
                    {item.title} ({item.path})
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <Input
            value={customPath}
            onChange={e => setCustomPath(e.target.value)}
            placeholder={lang === 'zh' ? '输入 Markdown、HTML 或文本文件路径…' : 'Enter a document path…'}
            onKeyDown={e => {
              if (e.key === 'Enter' && customPath.trim()) {
                e.preventDefault()
                onSelectPath(customPath.trim())
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!customPath.trim() || loading}
            onClick={() => onSelectPath(customPath.trim())}
          >
            {lang === 'zh' ? '打开文档' : 'Open'}
          </Button>
        </div>

        {error && <p className="dt-error" role="status">{error}</p>}
        {loading && <p className="dt-hint">{lang === 'zh' ? '正在加载文档…' : 'Loading document…'}</p>}

        {doc && (
          <div className="dt-workbench-chat-grid" style={headings.length ? undefined : { gridTemplateColumns: "minmax(0, 1fr)" }}>
            {headings.length > 0 && <aside className="dt-topic-sidebar" aria-label={lang === 'zh' ? '章节目录大纲' : 'Table of contents'}>
              <div className="dt-topic-sidebar-head">
                <span>{lang === 'zh' ? '目录' : 'Contents'}</span>
                <span className="dt-mono">{headings.length}</span>
              </div>
              <div className="dt-topic-list" style={{ maxHeight: '62vh' }}>
                {headings.length === 0 ? (
                  <span className="dt-hint">{lang === 'zh' ? '无章节标题' : 'No headings'}</span>
                ) : (
                  headings.map(h => (
                    <button
                      key={h.id}
                      type="button"
                      className="dt-topic-card"
                      style={{ paddingLeft: `${Math.max(8, (h.level - 1) * 12 + 8)}px` }}
                      onClick={() => {
                        setMode('rendered')
                        setTimeout(() => scrollToHeading(h.id), 20)
                      }}
                    >
                      <span className="dt-topic-card-title">{h.text}</span>
                    </button>
                  ))
                )}
              </div>
            </aside>}

            <div className="dt-chat-stage">
              {mode === "rendered" && /\.html?$/i.test(doc.path) ? <HtmlPreview source={doc.content} /> : mode === 'raw' || (doc.path && !/\.(?:md|markdown)$/i.test(doc.path)) ? (
                <pre className="dt-raw-events" style={{ maxHeight: '66vh', fontSize: 13, lineHeight: '21px' }}>
                  {doc.content}
                </pre>
              ) : (
                <article className="dt-md-doc-sheet">
                  <MarkdownLite text={doc.content} idPrefix="md-reader" basePath={doc.resolvedPath} sourceNode={doc.sourceNode} />
                </article>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}

export function StandaloneRoot() {
  // Every text input on the page auto-saves its draft (refresh-safe); explicit useTextDraft
  // fields and [data-draft-managed] composers manage their own keys.
  useGlobalInputDrafts()
  useAppNavigation()
  const [lang, setLang] = useState<'zh' | 'en'>('zh')
  const [activeSession, setActiveSession] = useState<string>()
  const [inspectedSession, setInspectedSession] = useState<string>()
  const [nodesModalOpen, setNodesModalOpen] = useState(false)
  const [profilesModalOpen, setProfilesModalOpen] = useState(false)
  const [mdReaderTarget, setMdReaderTarget] = useState<{ path: string; line?: number; basePath?: string; sourceNode?: string }>()
  const [workspaceSelection, setWorkspaceSelection] = useState<string | null>(null)
  const inbox = useWorkspaceInbox(workspaceSelection !== null)
  const pendingApprovals = useMemo(() => inbox.items.filter(item => item.state === 'review'), [inbox.items])
  const approvals = useMemo(() => ({ cards: [...pendingApprovals, ...inbox.dismissed], open: setWorkspaceSelection }), [pendingApprovals, inbox.dismissed])
  const approvalButton = <WorkspaceApprovalButton count={pendingApprovals.length} lang={lang}
    onClick={() => setWorkspaceSelection(pendingApprovals[0]?.id ?? '')} />
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const runtimeMenuRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const el = runtimeMenuRef.current
      if (el?.open && !el.contains(e.target as Node)) el.open = false
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const el = runtimeMenuRef.current
      if (e.key === 'Escape' && el?.open) el.open = false
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [diagnostics, setDiagnostics] = useState<{ build: string; platform: string; nodeVersion: string; protocol: number; outbound?: 'connecting' | 'idle' | 'working' | 'retrying'; probes: Record<string, { provider: string; model: string; passed: boolean; ms: number }>; models: { role: string; provider?: string; model?: string; available: boolean }[]; browserConnected: boolean; browserPaused: boolean; lastReceipt: { state: string; at: string } | null; modelQueue: { running: number; queued: number; cooldownMs: number }[] }>()
  const diagnosticExport = diagnostics && JSON.stringify({
    build: diagnostics.build, platform: diagnostics.platform, nodeVersion: diagnostics.nodeVersion, protocol: diagnostics.protocol,
    capabilities: Object.fromEntries(Object.entries(diagnostics.probes ?? {}).map(([test, value]) => [test, { passed: value.passed, ms: value.ms }])),
    lastReceipt: diagnostics.lastReceipt?.state, outbound: diagnostics.outbound, modelQueue: diagnostics.modelQueue,
    browserConnected: diagnostics.browserConnected, browserPaused: diagnostics.browserPaused,
  }, null, 2)
  const [diagnosticError, setDiagnosticError] = useState('')
  const [diagnosticBusy, setDiagnosticBusy] = useState(false)
  const refreshDiagnostics = async () => {
    setDiagnosticBusy(true); setDiagnosticError('')
    try { setDiagnostics(await standaloneFetch<NonNullable<typeof diagnostics>>('diagnostics')) }
    catch (err) { setDiagnosticError(String(err)) }
    finally { setDiagnosticBusy(false) }
  }
  const [probeKind, setProbeKind] = useState('text')
  const checkModel = async (role: string) => {
    setDiagnosticBusy(true); setDiagnosticError('')
    try { await standaloneFetch('diagnostics/probe','POST',{ role, kind: probeKind }); await refreshDiagnostics() }
    catch (err) { setDiagnosticError(String(err)); setDiagnosticBusy(false) }
  }
  const takeoverBrowser = async () => {
    if (!diagnostics) return
    setDiagnosticBusy(true)
    try { await standaloneFetch('browser/control', 'POST', { paused: !diagnostics.browserPaused }); await refreshDiagnostics() }
    catch (err) { setDiagnosticError(String(err)); setDiagnosticBusy(false) }
  }
  const [mdReaderOpen, setMdReaderOpen] = useState(false)
  const [viewMode, selectView] = useState<MainViewSlotId>(() => {
    if (typeof window !== 'undefined') {
      if (/^#(?:federation|spaces|agents)(?:[/?]|$)/i.test(window.location.hash)) return 'federation'
      try {
        const saved = window.localStorage.getItem('rharness:standalone:view-mode-v1') as MainViewSlotId | null
        if (saved && BUILTIN_UI_VIEW_SLOTS.some(s => s.id === saved)) return saved
      } catch {}
    }
    return 'assistant'
  })
  const previousViews = useRef<MainViewSlotId[]>([])
  const currentView = useRef(viewMode)
  const setViewMode = useCallback((next: MainViewSlotId) => {
    const before = currentView.current
    if (before === next) return
    previousViews.current = [...previousViews.current.slice(-19), before]
    currentView.current = next
    selectView(next)
  }, [])
  useBackAction(previousViews.current.length > 0, 5, () => {
    currentView.current = previousViews.current.pop() ?? viewMode
    selectView(currentView.current)
  })
  useEffect(() => {
    try { window.localStorage.setItem('rharness:standalone:view-mode-v1', viewMode) } catch {}
    if (viewMode !== 'federation' && /^#(?:federation|spaces|agents)(?:[/?]|$)/i.test(window.location.hash)) {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    }
  }, [viewMode])
  const { layout, chooseLayout, mobile, moreOpen, setMoreOpen } = useWorkspaceLayout()
  useBackAction(moreOpen, 50, () => setMoreOpen(false))
  const [hasSnapshot, setHasSnapshot] = useState(false)
  const [snapshotError, setSnapshotError] = useState('')
  const [snapshotRetry, setSnapshotRetry] = useState(0)
  const [roleModels, setRoleModels] = useState<RoleModelsSummary>()
  const [modelProfiles, setModelProfiles] = useState<ModelProfilesState>()
  const [deviceGroup, setDeviceGroup] = useState<DeviceGroupSummary>()
  const [workerLoad, setWorkerLoad] = useState<{ running: number; maxWorkers: number }>()
  const [workerNodes, setWorkerNodes] = useState<WorkerNodeInfo[]>([])
  const [memories, setMemories] = useState<MemoryEntryInfo[]>([])
  const [memoryBackups, setMemoryBackups] = useState<MemoryBackupInfo[]>([])
  const [plugins, setPlugins] = useState<PluginDescriptorInfo[]>([])
  const [assistantMessages, setAssistantMessages] = useState<AssistantMessageInfo[]>([])
  const [assistantLiveRun, setAssistantLiveRun] = useState<LiveSessionRunInfo | null>(null)
  const [assistantAmbient, setAssistantAmbient] = useState<import('./standalone-api.ts').AmbientSnapshotInfo>()
  const [assistantChatBackups, setAssistantChatBackups] = useState<AssistantChatBackupInfo[]>([])
  const [assistantContextConfig, setAssistantContextConfig] = useState<AssistantContextConfigInfo>()
  const [clawfeedItems, setClawfeedItems] = useState<ClawFeedItemInfo[]>([])
  const [progressCards, setProgressCards] = useState<Record<string, SessionProgressCardInfo>>({})
  const [pendingQuestions, setPendingQuestions] = useState<PendingUserQuestionInfo[]>([])
  const [pipelineRows, setPipelineRows] = useState<PipelineRow[]>([])
  const [serverBuild, setServerBuild] = useState<ServerBuildInfo>()
  const initialBuildIdRef = useRef<string | null>(null)
  const lastTypingAtRef = useRef<number>(0)

  useEffect(() => {
    const markTyping = () => { lastTypingAtRef.current = Date.now() }
    document.addEventListener('keydown', markTyping, true)
    document.addEventListener('input', markTyping, true)
    document.addEventListener('compositionstart', markTyping, true)
    return () => {
      document.removeEventListener('keydown', markTyping, true)
      document.removeEventListener('input', markTyping, true)
      document.removeEventListener('compositionstart', markTyping, true)
    }
  }, [])

  const handleMetaUpdate = useCallback((meta: {
    roleModels?: RoleModelsSummary
    modelProfiles?: ModelProfilesState
    deviceGroup?: DeviceGroupSummary
    load?: { running: number; maxWorkers: number }
    nodes?: WorkerNodeInfo[]
    memories?: MemoryEntryInfo[]
    memoryBackups?: MemoryBackupInfo[]
    plugins?: PluginDescriptorInfo[]
    assistantMessages?: AssistantMessageInfo[]
    assistantLiveRun?: LiveSessionRunInfo | null
    assistantAmbient?: import('./standalone-api.ts').AmbientSnapshotInfo
    assistantChatBackups?: AssistantChatBackupInfo[]
    assistantContextConfig?: AssistantContextConfigInfo
    clawfeedItems?: ClawFeedItemInfo[]
    progressCards?: Record<string, SessionProgressCardInfo>
    pendingQuestions?: PendingUserQuestionInfo[]
    pipeline?: PipelineRow[]
    serverBuild?: ServerBuildInfo
  }) => {
    setHasSnapshot(true)
    setSnapshotError('')
    if (meta.roleModels) setRoleModels(meta.roleModels)
    if (meta.modelProfiles) setModelProfiles(meta.modelProfiles)
    if (meta.deviceGroup) setDeviceGroup(meta.deviceGroup)
    if (meta.load) setWorkerLoad(meta.load)
    if (meta.nodes) setWorkerNodes(meta.nodes)
    if (meta.memories) setMemories(meta.memories)
    if (meta.memoryBackups) setMemoryBackups(meta.memoryBackups)
    if (meta.plugins) setPlugins(meta.plugins)
    if (meta.assistantMessages) setAssistantMessages(meta.assistantMessages)
    if (meta.assistantLiveRun !== undefined) setAssistantLiveRun(meta.assistantLiveRun)
    if (meta.assistantAmbient) setAssistantAmbient(meta.assistantAmbient)
    if (meta.assistantChatBackups) setAssistantChatBackups(meta.assistantChatBackups)
    if (meta.assistantContextConfig) setAssistantContextConfig(meta.assistantContextConfig)
    if (meta.clawfeedItems) setClawfeedItems(meta.clawfeedItems)
    if (meta.progressCards) setProgressCards(meta.progressCards)
    if (meta.pendingQuestions) setPendingQuestions(meta.pendingQuestions)
    if (meta.pipeline) setPipelineRows(meta.pipeline)
    if (meta.serverBuild) {
      if (!initialBuildIdRef.current && meta.serverBuild.buildId && !meta.serverBuild.buildId.startsWith('unknown')) {
        initialBuildIdRef.current = meta.serverBuild.buildId
      }
      setServerBuild(meta.serverBuild)
    }
  }, [])

  const refreshAssistantMessages = useCallback(async () => {
    try {
      const res = await standaloneFetch<{
        messages: AssistantMessageInfo[]
        liveRun?: LiveSessionRunInfo | null
        chatBackups?: AssistantChatBackupInfo[]
        contextConfig?: AssistantContextConfigInfo
      }>('assistant/messages', 'GET')
      setAssistantMessages(res.messages)
      if (res.liveRun !== undefined) setAssistantLiveRun(res.liveRun)
      if (res.chatBackups) setAssistantChatBackups(res.chatBackups)
      if (res.contextConfig) setAssistantContextConfig(res.contextConfig)
    } catch {}
  }, [])

  const hasActiveAssistantOrHandoffRun = Boolean(
    assistantLiveRun ||
      assistantMessages.some(
        m => m.handoff && (m.handoff.state === 'evaluating' || m.handoff.ticketState === 'running'),
      ),
  )

  const frontendOutdated = Boolean(
    initialBuildIdRef.current &&
      serverBuild?.buildId &&
      !serverBuild.buildId.startsWith('unknown') &&
      serverBuild.buildId !== initialBuildIdRef.current,
  )

  // Idle-auto-reload: when the backend upgrades to a new buildId, reload seamlessly once the user
  // is not actively typing in an input (<8s) and no live reply stream / nodes modal is open.
  useEffect(() => {
    if (!frontendOutdated) return
    const attemptReloadIfIdle = () => {
      if (hasActiveAssistantOrHandoffRun || nodesModalOpen) return
      const active = document.activeElement
      const inEditable = Boolean(
        active && (
          active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          (active as HTMLElement).isContentEditable
        ),
      )
      if (inEditable && Date.now() - lastTypingAtRef.current < 8000) return
      try { window.location.reload() } catch {}
    }
    attemptReloadIfIdle()
    const timer = setInterval(attemptReloadIfIdle, 2000)
    return () => clearInterval(timer)
  }, [frontendOutdated, hasActiveAssistantOrHandoffRun, nodesModalOpen])

  useEffect(() => {
    if (viewMode !== 'assistant' || !hasActiveAssistantOrHandoffRun) return
    const timer = setInterval(() => {
      void refreshAssistantMessages()
    }, 650)
    return () => clearInterval(timer)
  }, [viewMode, hasActiveAssistantOrHandoffRun, refreshAssistantMessages])

  const enabledSlots = useMemo(() => getEnabledUIViewSlots(plugins), [plugins])
  const openFederation = useRef(/^#(?:federation|spaces|agents)(?:[/?]|$)/i.test(window.location.hash))
  const federationMemory = useRef<FederationMemory>({})
  const tabBarGroups = useMemo(() => groupUIViewSlotsIntoTabBars(enabledSlots), [enabledSlots])
  const [tabBarSelection, setTabBarSelection] = useState<Partial<Record<string, MainViewSlotId>>>({})
  const activeTabBar = tabBarGroups.find(g => g.members.some(m => m.id === viewMode))
  const slotCounts = hasSnapshot ? {
    assistantCount: assistantMessages.length,
    clawfeedCount: clawfeedItems.length,
    memoryCount: memories.length,
    enabledPlugins: plugins.filter(p => p.enabled).length,
    totalPlugins: plugins.length,
    pipelineCount: pipelineRows.length,
  } : undefined
  const selectTabBar = (groupId: string) => {
    const group = tabBarGroups.find(g => g.id === groupId)
    if (!group) return
    const remembered = tabBarSelection[groupId]
    const target = (remembered && group.members.some(m => m.id === remembered) ? remembered : group.members[0]?.id) ?? viewMode
    setViewMode(target)
  }
  useEffect(() => {
    if (openFederation.current && enabledSlots.some(s => s.id === 'federation')) {
      openFederation.current = false
      setViewMode('federation')
    } else if (!enabledSlots.some(s => s.id === viewMode)) {
      setViewMode(enabledSlots[0]?.id ?? 'memory-library')
    }
  }, [enabledSlots, viewMode])

  useEffect(() => {
    const onHash = () => {
      if (/^#(?:federation|spaces|agents)(?:[/?]|$)/i.test(window.location.hash) && enabledSlots.some(s => s.id === 'federation')) {
        setViewMode('federation')
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [enabledSlots])

  useEffect(() => {
    const onOpenMd = (event: Event) => {
      const detail = (event as CustomEvent<OpenMarkdownEventDetail>).detail
      if (detail?.path) {
        setMdReaderTarget({
          path: detail.path,
          ...(detail.line !== undefined ? { line: detail.line } : {}),
          ...(detail.basePath ? { basePath: detail.basePath } : {}),
          ...(detail.sourceNode ? { sourceNode: detail.sourceNode } : {}),
        })
        setMdReaderOpen(true)
      }
    }
    window.addEventListener('rharness:open-markdown', onOpenMd)
    return () => window.removeEventListener('rharness:open-markdown', onOpenMd)
  }, [])

  const quickSwitchProfile = async (profileId: string) => {
    try {
      const res = await standaloneFetch<ModelProfilesState>('model-profiles', 'PUT', {
        activeProfileId: profileId,
      })
      setModelProfiles(res)
      setRoleModels({
        ...(res.assistantModel ? { assistant: res.assistantModel } : {}),
        eval: res.evalModel,
        executor: res.executorModel,
      })
    } catch {}
  }

  const handleInspectSession = useCallback((sessionId: string) => {
    setInspectedSession(sessionId)
    // The Live Execution Inspector lives on its own dedicated tab now: jump straight to it.
    setViewMode('live-inspector')
    setTimeout(() => {
      document.getElementById('live-execution')?.scrollIntoView?.({ behavior: 'instant' as ScrollBehavior, block: 'nearest' })
    }, 60)
  }, [])

  const t = useMemo(() => makeTranslator(lang === 'zh' ? zh : en), [lang])
  const activeAsstModel = roleModels?.assistant ?? roleModels?.eval
  const asstLabel = activeAsstModel ? `${activeAsstModel.model}${activeAsstModel.reasoningEffort ? ` (${activeAsstModel.reasoningEffort})` : ''}` : 'default'
  const evalLabel = roleModels?.eval ? `${roleModels.eval.model}${roleModels.eval.reasoningEffort ? ` (${roleModels.eval.reasoningEffort})` : ''}` : 'default'
  const workerLabel = roleModels?.executor ? `${roleModels.executor.model}${roleModels.executor.reasoningEffort ? ` (${roleModels.executor.reasoningEffort})` : ''}` : 'default'
  const profilesList = modelProfiles?.config?.profiles ?? []
  const isProfilesPluginEnabled = plugins.find(p => p.id === 'dsh-model-profiles')?.enabled !== false
  const isDeviceGroupPluginEnabled = plugins.find(p => p.id === 'dsh-device-group')?.enabled !== false
  const { health: nodeHealth, failed: healthFailed, observe: observeNodeHealth } = useNodeHealth(isDeviceGroupPluginEnabled)
  const onlineNodes = 1 + (nodeHealth?.row.links.filter(l => l.state === 'online').length ?? 0)

  const moreLabel = lang === 'zh' ? '更多' : 'More'
  const secondaryActive = activeTabBar && !primaryViews.has(activeTabBar.id)
  const nodeLabel = lang === 'zh' ? '节点' : 'Nodes'
  const nodeStatus = nodeHealth
    ? `${onlineNodes}/${nodeHealth.nodes.length} ${lang === 'zh' ? '在线' : 'online'}`
    : healthFailed ? (lang === 'zh' ? '状态未知' : 'Unknown') : (lang === 'zh' ? '检测中' : 'Checking')
  const utilities = <>
    {clientSettingsLink() && <a className="dt-btn dt-btn-outline dt-btn-sm" href={clientSettingsLink()}>{lang === 'zh' ? '客户端设置' : 'Client settings'}</a>}
    <Button variant="outline" size="sm" onClick={() => { setMoreOpen(false); setMdReaderOpen(true) }} data-testid="open-markdown-reader-btn">
      {lang === 'zh' ? '文档' : 'Documents'}
    </Button>
    <Button variant="outline" size="sm" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>{lang === 'zh' ? 'English' : '中文'}</Button>
  </>
  const renderView = (group: typeof tabBarGroups[number], inDialog = false) => {
    const label = group.label(lang, slotCounts).replace(/^[^\p{Letter}\p{Number}]+/u, '')
    const count = label.match(/ \(([\d/]+)\)$/)
    const selected = activeTabBar?.id === group.id
    return <button
      key={group.id}
      type="button"
      role={inDialog ? undefined : 'tab'}
      className="dt-mode-tab"
      data-primary={primaryViews.has(group.id)}
      aria-selected={inDialog ? undefined : selected}
      aria-pressed={inDialog ? selected : undefined}
      tabIndex={inDialog || selected || (mobile && secondaryActive) ? 0 : -1}
      aria-controls="workspace-content"
      title={label}
      aria-label={label}
      onClick={() => { setMoreOpen(false); selectTabBar(group.id) }}
      data-testid={`view-tab-${group.id}`}
    >
      <Icon name={workspaceIcons[group.id] ?? 'queue'} size={19} />
      <span>{count ? label.slice(0, count.index) : label}</span>
      {count && <small>{count[0]}</small>}
    </button>
  }

  return <WorkspaceApprovals.Provider value={approvals}><div className="dt-standalone-root" data-view-mode={viewMode} data-layout={layout}>
    <div className="dt-standalone-bar">
      <div className="dt-standalone-brand">
        <div className="dt-brand-lockup"><RHarnessLogo size={32} />
        <strong>RHarness</strong>
        </div>
        <div className="dt-workspace-tabs" role="tablist" aria-orientation={mobile ? 'horizontal' : 'vertical'} onKeyDown={moveTabFocus} aria-label={lang === 'zh' ? '工作台视图模式' : 'Workspace view mode'}>
          {tabBarGroups.filter(group => !mobile || primaryViews.has(group.id)).map(group => renderView(group))}
        </div>
        {mobile && <button type="button" className="dt-nav-more" aria-haspopup="dialog" aria-expanded={moreOpen} data-active={secondaryActive} onClick={() => setMoreOpen(v => !v)}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">{[4, 10, 16].map(cx => <circle key={cx} cx={cx} cy="10" r="1.6" />)}</svg>
          {moreLabel}
        </button>}
      </div>
      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title={moreLabel} closeLabel={lang === 'zh' ? '关闭' : 'Close'}>
        <div className="dt-nav-tools">
          {tabBarGroups.filter(group => !primaryViews.has(group.id)).map(group => renderView(group, true))}
          {utilities}
        </div>
      </Modal>
      <div className="dt-standalone-actions">
        <div className="dt-layout-switch" role="group" aria-label={lang === 'zh' ? '页面布局' : 'Page layout'}>
          {(['focus', 'studio'] as const).map(value => <button key={value} type="button" aria-pressed={layout === value}
            data-testid={`layout-${value}`} onClick={() => chooseLayout(value)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <rect x="1.5" y="2" width="13" height="12" rx="2" />
              <path d={value === 'focus' ? 'M5 2v12' : 'M5 2v12M11 2v12M5 6h6'} />
            </svg>
            {value === 'focus' ? (lang === 'zh' ? '简洁' : 'Focus') : (lang === 'zh' ? '工作台' : 'Studio')}
          </button>)}
        </div>
        <PalettePicker layout={layout} lang={lang} />
        <details ref={runtimeMenuRef} className="dt-runtime-menu">
          <summary aria-label={lang === 'zh' ? '运行配置' : 'Runtime'}><Icon name="settings" />{!mobile && (lang === 'zh' ? '运行配置' : 'Runtime')}</summary>
          <div className="dt-model-pills" aria-label={lang === 'zh' ? '当前模型与并发状态' : 'Active models and concurrency'}>
          {isProfilesPluginEnabled && profilesList.length > 0 && <div className="dt-mode-switcher" role="group" aria-label={lang === 'zh' ? '快速切换模型配置组' : 'Quick switch model profile'}>
            {profilesList.map((p, idx) => <button
              key={p.id}
              type="button"
              className="dt-mode-tab"
              title={p.name}
              aria-selected={modelProfiles?.activeProfile.id === p.id}
              onClick={() => { void quickSwitchProfile(p.id) }}
            >
              {lang === 'zh' ? `组${idx + 1}` : `P${idx + 1}`}
            </button>)}
          </div>}
          <span className="dt-model-pill" title={modelProfiles?.matchedAssistantSlot ? `${modelProfiles.matchedAssistantSlot.label} (${modelProfiles.matchedAssistantSlot.startTime}-${modelProfiles.matchedAssistantSlot.endTime})` : (lang === 'zh' ? '个人助理模型' : 'Personal Assistant model')}>
            <span className="dt-pill-dot" />{lang === 'zh' ? '助理' : 'Assistant'}: <strong className="dt-mono">{asstLabel}</strong>
            {modelProfiles?.matchedAssistantSlot && <span className="dt-mono">({modelProfiles.matchedAssistantSlot.label})</span>}
          </span>
          <span className="dt-model-pill" title={modelProfiles?.matchedEvalSlot ? `${modelProfiles.matchedEvalSlot.label} (${modelProfiles.matchedEvalSlot.startTime}-${modelProfiles.matchedEvalSlot.endTime})` : (lang === 'zh' ? '主控评估模型 (Eval)' : 'Eval model')}>
            <span className="dt-pill-dot" data-tone="eval" />Eval: <strong className="dt-mono">{evalLabel}</strong>
            {modelProfiles?.matchedEvalSlot && <span className="dt-mono">({modelProfiles.matchedEvalSlot.label})</span>}
          </span>
          <span className="dt-model-pill" title={modelProfiles?.matchedExecutorSlot ? `${modelProfiles.matchedExecutorSlot.label} (${modelProfiles.matchedExecutorSlot.startTime}-${modelProfiles.matchedExecutorSlot.endTime})` : (lang === 'zh' ? '工单执行器模型 (Executor)' : 'Executor model')}>
            <span className="dt-pill-dot" data-tone="worker" />Worker: <strong className="dt-mono">{workerLabel}</strong>
            {modelProfiles?.matchedExecutorSlot && <span className="dt-mono">({modelProfiles.matchedExecutorSlot.label})</span>}
          </span>
          {workerLoad && <span className="dt-model-pill">
            {lang === 'zh' ? `槽位 ${workerLoad.running}/${workerLoad.maxWorkers}` : `Slots ${workerLoad.running}/${workerLoad.maxWorkers}`}
          </span>}
          {isProfilesPluginEnabled && <Button variant="outline" size="sm" onClick={() => setProfilesModalOpen(true)}>
            {lang === 'zh' ? '配置组' : 'Profiles'}
          </Button>}
          <Button size="sm" variant="outline" onClick={() => setScheduleOpen(true)}>{lang === 'zh' ? '定时研判' : 'Scheduled reviews'}</Button>
          <Button size="sm" variant="outline" onClick={() => { setDiagnosticsOpen(true); void refreshDiagnostics() }}>{lang === 'zh' ? '节点诊断' : 'Node diagnostics'}</Button>
          <nav className="dt-workspace-nav" aria-label={lang === 'zh' ? '工作台区域' : 'Workspace sections'}>
            <a href="#local-chat" onClick={() => setViewMode('workbench')}>{lang === 'zh' ? '工程对话' : 'Local chat'}</a>
            <a href="#management" onClick={() => setViewMode('management')}>{lang === 'zh' ? '管理面板' : 'Management'}</a>
            <a href="#live-execution" onClick={() => setViewMode('live-inspector')}>{lang === 'zh' ? '实时执行' : 'Live execution'}</a>
          </nav>
          </div>
        </details>
          {approvalButton}
          {isDeviceGroupPluginEnabled && <Button variant="outline" size="sm" aria-label={`${nodeLabel} · ${nodeStatus}`} onClick={() => setNodesModalOpen(true)} data-testid="open-nodes-modal-btn">
            <span className="dt-health-dot" data-ok={!!nodeHealth && onlineNodes === nodeHealth.nodes.length} />
            {mobile && nodeHealth ? `${onlineNodes}/${nodeHealth.nodes.length}` : `${nodeLabel} · ${nodeStatus}`}
          </Button>}
          {frontendOutdated && serverBuild && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => { try { window.location.reload() } catch {} }}
              data-testid="frontend-update-ready-btn"
            >
              {lang === 'zh' ? `✨ 新版 #${serverBuild.shortCommit} 已就绪（停手自动刷新 / 点此立刷）` : `✨ Update #${serverBuild.shortCommit} ready`}
            </Button>
          )}
          {serverBuild?.pendingUpdate && !frontendOutdated && (
            <span className="dt-model-pill" data-testid="backend-pending-update-pill">
              {lang === 'zh' ? `⏳ 后端待空闲更新 #${serverBuild.pendingUpdate.shortCommit}` : `⏳ Draining for #${serverBuild.pendingUpdate.shortCommit}`}
            </span>
          )}
          {pendingQuestions.length > 0 && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                const first = pendingQuestions[0]
                if (first?.role === 'claw') setViewMode('assistant')
                else setViewMode('workbench')
              }}
              data-testid="topbar-pending-questions-btn"
            >
              {lang === 'zh' ? `🔔 待您拍板 (${pendingQuestions.length})` : `🔔 Decisions (${pendingQuestions.length})`}
            </Button>
          )}
          {!mobile && utilities}
      </div>
    </div>

    <main id="workspace-content" className="dt-workbench-grid" role="tabpanel" aria-label={activeTabBar?.label(lang, slotCounts)}>
      <PanelConversation
        lang={lang}
        visible={viewMode === 'workbench'}
        pendingQuestions={pendingQuestions}
        onQuestionsUpdated={setPendingQuestions}
        inspectedSessionId={inspectedSession}
        onInspectSession={handleInspectSession}
      />
      <div id="management" className="dt-standalone-management">
        {activeTabBar && activeTabBar.members.length > 1 && (
          <div className="dt-view-subtabs" role="tablist" onKeyDown={moveTabFocus} aria-label={lang === 'zh' ? '标签栏内视图' : 'Views in this tab bar'} data-testid={`view-subtabs-${activeTabBar.id}`}>
            {activeTabBar.members.map(member => <button
              key={member.id}
              type="button"
              role="tab"
              className="dt-mode-tab"
              aria-selected={viewMode === member.id}
              tabIndex={viewMode === member.id ? 0 : -1}
              onClick={() => { setTabBarSelection(prev => ({ ...prev, [activeTabBar.id]: member.id })); setViewMode(member.id) }}
              data-testid={`view-subtab-${member.id}`}
            >
              {member.label(lang, slotCounts)}
            </button>)}
          </div>
        )}
        {['assistant', 'memory-library', 'clawfeed'].includes(viewMode) && (!hasSnapshot || snapshotError) && (
          <div className="dt-pipeline-card" role="status">
            {snapshotError ? <>
              {lang === 'zh' ? '暂时无法读取本机记录，正在自动重试。' : 'Could not load the records from this node. Retrying automatically.'}
              <Button size="sm" variant="outline" onClick={() => setSnapshotRetry(n => n + 1)}>{lang === 'zh' ? '立即重试' : 'Retry now'}</Button>
            </> : (lang === 'zh' ? '正在读取本机记录…' : 'Loading records from this node…')}
          </div>
        )}
        {viewMode === 'assistant' && hasSnapshot && <div className="dt-assistant-page"><PersonalAssistantSlotView
          lang={lang}
          pendingApprovalsButton={pendingApprovals.length > 0 ? approvalButton : null}
          messages={assistantMessages}
          liveRun={assistantLiveRun}
          ambient={assistantAmbient}
          chatBackups={assistantChatBackups}
          memories={memories}
          pendingQuestions={pendingQuestions}
          progressCard={progressCards['claw-assistant-main']}
          contextConfig={assistantContextConfig}
          activeAssistantModel={activeAsstModel}
          matchedAssistantSlot={modelProfiles?.matchedAssistantSlot}
          onRefresh={refreshAssistantMessages}
          onQuestionsUpdated={setPendingQuestions}
          onChatBackupsUpdated={setAssistantChatBackups}
          onMemoriesUpdated={setMemories}
          onContextConfigUpdated={setAssistantContextConfig}
          onJumpToEngineeringTicket={ticketId => {
            setViewMode('workbench')
            if (ticketId) handleInspectSession(`worker-${ticketId}`)
          }}
          onSwitchToMemoryTab={() => setViewMode('memory-library')}
          onOpenAssistantSession={() => setActiveSession('claw-assistant-main')}
        />
          <PersonalNotices lang={lang} />
        </div>}
        {viewMode === 'clawfeed' && hasSnapshot && <ClawFeedNotificationsSlotView
          lang={lang}
          items={clawfeedItems}
          onItemsUpdated={setClawfeedItems}
        />}
        {viewMode === 'rhtoolkit' && <RHToolkitSlotView lang={lang} />}
        {viewMode === 'plugin-center' && <MemoryAndPluginsSection
          lang={lang}
          section="plugins"
          memories={memories}
          memoryBackups={memoryBackups}
          plugins={plugins}
          onMemoriesUpdated={setMemories}
          onMemoryBackupsUpdated={setMemoryBackups}
          onPluginsUpdated={setPlugins}
        />}
        {viewMode === 'memory-library' && hasSnapshot && <MemoryAndPluginsSection
          lang={lang}
          section="memory"
          messages={assistantMessages}
          memories={memories}
          memoryBackups={memoryBackups}
          plugins={plugins}
          onMemoriesUpdated={setMemories}
          onMemoryBackupsUpdated={setMemoryBackups}
          onPluginsUpdated={setPlugins}
        />}
        {viewMode === 'siyuan-kb' && <MemoryAndPluginsSection
          lang={lang}
          section="siyuan"
          memories={memories}
          memoryBackups={memoryBackups}
          plugins={plugins}
          onMemoriesUpdated={setMemories}
          onMemoryBackupsUpdated={setMemoryBackups}
          onPluginsUpdated={setPlugins}
        />}
        {viewMode === 'persona-ambient' && <PersonaAmbientWorkbench
          lang={lang}
          open
          embedded
          onClose={() => setViewMode('memory-library')}
          onAmbientChanged={setAssistantAmbient}
        />}
        {viewMode === 'pipeline' && <section className="dt-pipeline-card" aria-label={lang === 'zh' ? '全链路管线与审计' : 'End-to-end pipeline audit'}>
          <div className="dt-live-head">
            <div>
              <h2>{lang === 'zh' ? '全链路管线追踪 (Source → Eval → Ticket → Git)' : 'End-to-End Pipeline Audit'}</h2>
              <span className="dt-hint">{lang === 'zh' ? '按横截面展示每条消息从触发、准入研判、分布式节点分配到代码合入的完整路径' : 'Cross-section of every request from trigger intake to node assignment and branch merge'}</span>
            </div>
          </div>
          <PipelineAuditSection rows={pipelineRows} lang={lang} onInspectSession={id => { handleInspectSession(id) }} />
        </section>}
        {viewMode === 'federation' && <FederationView lang={lang} memory={federationMemory.current} />}
        <div className="dt-management-suite" hidden={viewMode === 'federation' || viewMode === 'pipeline' || viewMode === 'memory-library' || viewMode === 'siyuan-kb' || viewMode === 'persona-ambient' || viewMode === 'plugin-center' || viewMode === 'live-inspector' || viewMode === 'assistant' || viewMode === 'clawfeed' || viewMode === 'rhtoolkit'}>
          <App t={t} openSession={async id => setActiveSession(id)} deploymentForm={undefined}
            renderSessionActivity={id => <TicketActivity key={id} sessionId={id} lang={lang} />} />
        </div>
      </div>
      <LiveWorkspace
        lang={lang}
        active={viewMode === 'live-inspector'}
        onOpenSession={setActiveSession}
        inspectedSessionId={inspectedSession}
        preferredSessionId={viewMode === 'assistant' ? 'claw-assistant-main' : undefined}
        onSelectSession={setInspectedSession}
        onMetaUpdate={handleMetaUpdate}
        onMetaError={setSnapshotError}
        retryKey={snapshotRetry}
      />
    </main>
    <ReviewSchedule open={scheduleOpen} close={() => setScheduleOpen(false)} lang={lang} />
    <Modal open={diagnosticsOpen} onClose={() => setDiagnosticsOpen(false)} title={lang === 'zh' ? '本机诊断' : 'Local diagnostics'} closeLabel={lang === 'zh' ? '关闭' : 'Close'}>
      <div className="dt-form">
        {diagnosticError && <p role="alert">{diagnosticError}</p>}
        {diagnostics && <>
          <strong>{diagnostics.platform} · Node {diagnostics.nodeVersion} · #{diagnostics.build}</strong>
          <label>{lang === 'zh' ? '实测能力 ' : 'Test capability '}<select value={probeKind} onChange={e => setProbeKind(e.target.value)}>{Object.entries({ text: '文本', tools: '工具调用', vision: '识图' }).map(([key, label]) => <option key={key} value={key}>{lang === 'zh' ? label : key}</option>)}</select></label>
          {diagnostics.models.map(m => {
            const result = diagnostics.probes?.[m.role + '/' + probeKind]
            return <div className="dt-record-meta" key={m.role}><strong>{m.role}</strong><span>{m.provider} / {m.model} · {m.available ? (lang === 'zh' ? '已发现' : 'Discovered') : (lang === 'zh' ? '未发现' : 'Unavailable')}
              {result && result.model === m.model && result.provider === m.provider && ' · ' + (result.passed ? '✓' : '×') + ' ' + result.ms + ' ms'}</span>
              <Button size="sm" disabled={diagnosticBusy} onClick={() => void checkModel(m.role)}>{lang === 'zh' ? '实测' : 'Test'}</Button></div>
          })}
          <div>{lang === 'zh' ? '排队' : 'Queued'} · {diagnostics.modelQueue.reduce((n,p) => n + p.queued, 0)}</div>
          {diagnostics.outbound && <div>{lang === 'zh' ? '出站派工' : 'Outbound worker'} · {lang === 'zh' ? { connecting: '连接中', idle: '等待工单', working: '执行中', retrying: '正在重连' }[diagnostics.outbound] : diagnostics.outbound}</div>}
          <div>{lang === 'zh' ? '最近派工回执' : 'Last dispatch receipt'} · {diagnostics.lastReceipt ? diagnostics.lastReceipt.state + ' · ' + formatSmartTimestamp(diagnostics.lastReceipt.at, lang) : '—'}</div>
          <div>{lang === 'zh' ? '浏览器' : 'Browser'} · {diagnostics.browserConnected ? (lang === 'zh' ? '已连接' : 'Connected') : (lang === 'zh' ? '离线' : 'Offline')}</div>
          <Button variant="outline" disabled={diagnosticBusy} onClick={() => void takeoverBrowser()}>{diagnostics.browserPaused ? (lang === 'zh' ? '交还浏览器控制' : 'Release browser control') : (lang === 'zh' ? '接管浏览器' : 'Take browser control')}</Button>
        </>}
        {diagnosticExport && <details><summary>{lang === 'zh' ? '预览诊断导出' : 'Preview diagnostic export'}</summary>
          <pre>{diagnosticExport}</pre><a download="rharness-diagnostics.json" href={'data:application/json;charset=utf-8,' + encodeURIComponent(diagnosticExport)}>{lang === 'zh' ? '下载此 JSON' : 'Download this JSON'}</a></details>}
        <Button disabled={diagnosticBusy} onClick={() => void refreshDiagnostics()}>{diagnosticBusy ? (lang === 'zh' ? '检测中…' : 'Checking…') : (lang === 'zh' ? '重新检测' : 'Refresh')}</Button>
      </div>
    </Modal>
    {workspaceSelection !== null && <WorkspaceDocuments initialId={workspaceSelection} close={() => setWorkspaceSelection(null)} lang={lang} inbox={inbox} />}
    <ModelProfilesModal
      open={profilesModalOpen}
      lang={lang}
      profilesState={modelProfiles}
      onClose={() => setProfilesModalOpen(false)}
      onUpdated={next => {
        setModelProfiles(next)
        setRoleModels({
          ...(next.assistantModel ? { assistant: next.assistantModel } : {}),
          eval: next.evalModel,
          executor: next.executorModel,
        })
      }}
    />
    <WorkerNodesModal
      storageEnabled={plugins.find(p => p.id === 'dsh-storage-health')?.enabled !== false}
      open={nodesModalOpen}
      health={nodeHealth}
      observe={observeNodeHealth}
      lang={lang}
      nodes={workerNodes}
      deviceGroup={deviceGroup}
      onClose={() => setNodesModalOpen(false)}
      onNodesUpdated={setWorkerNodes}
    />
    <SessionConsoleModal sessionId={activeSession} lang={lang} onClose={() => setActiveSession(undefined)} onSelectSession={setActiveSession} />
    <MarkdownReaderModal
      open={mdReaderOpen}
      target={mdReaderTarget}
      lang={lang}
      onClose={() => setMdReaderOpen(false)}
      onSelectPath={(path, line, basePath, sourceNode) => {
        setMdReaderTarget({
          path,
          ...(line !== undefined ? { line } : {}),
          ...(basePath ? { basePath } : {}),
          ...(sourceNode ? { sourceNode } : {}),
        })
        setMdReaderOpen(true)
      }}
    />
    <GlobalContextMenu lang={lang} onOpenDocuments={() => setMdReaderOpen(true)} />
    <style>{workspaceStyles}</style>
  </div></WorkspaceApprovals.Provider>
}

const container = document.getElementById('root')
if (container) createRoot(container).render(<StandaloneRoot />)
