import { useEffect, useMemo, useRef, useState } from 'react'
import type { NativeDeviceInfo, NativeSession, RuntimeId } from '../app/federation-types.ts'
import { Button, Icon, Input, Modal, StateDot } from './controls.tsx'
import { usePersistedState } from './panel-draft.ts'
import { sessionComparator, sessionSortOptions, type SessionSort } from './session-sort.ts'
import { SelectMenu } from './select-menu.tsx'
import { formatSmartTimestamp, type Lang } from './node-api.ts'

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Grok Build (Cursor)',
  claude: 'Claude Code',
  chatgpt: 'ChatGPT',
}

type TimeFilter = 'all' | 'running' | '24h' | '7d'

function formatFullTime(at: number | undefined, zh: boolean): string {
  if (!at || !Number.isFinite(at) || at <= 0) return zh ? '未知' : 'Unknown'
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function relativeTime(at: number | undefined, lang: Lang): string {
  if (!at || !Number.isFinite(at) || at <= 0) return ''
  return formatSmartTimestamp(new Date(at).toISOString(), lang)
}

function sessionTitle(s: NativeSession): string {
  return s.title?.trim() || s.id
}

function shortNativeId(s: NativeSession): string {
  const id = s.nativeSessionId || s.id
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function folderBasename(cwd: string): string {
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts.at(-1) || cwd
}

export function SessionPathButton({ session, zh, onInsert, convert = false }: {
  session: NativeSession
  zh: boolean
  onInsert: (session: NativeSession) => void
  convert?: boolean
}) {
  const path = session.cwd?.trim() ? session.cwd : ''
  const action = convert ? (zh ? '改为路径' : 'Use path') : (zh ? '仅路径' : 'Path only')
  const missing = zh ? '未提供工作目录' : 'No working directory'
  return <button type="button" className="rf-path-only" disabled={!path}
    title={path ? [zh ? '仅插入工作目录，不引用对话' : 'Insert the working directory without the chat', session.deviceName, path].filter(Boolean).join(' · ') : missing}
    aria-label={[(path ? action : missing), sessionTitle(session), session.deviceName, path].filter(Boolean).join(' · ')}
    onMouseDown={e => e.preventDefault()} onClick={() => onInsert(session)}>
    {path ? action : zh ? '无路径' : 'No path'}
  </button>
}

interface BaseProps {
  open: boolean
  onClose: () => void
  sessions: NativeSession[]
  devices?: NativeDeviceInfo[]
  title: string
  zh: boolean
  lang: Lang
  excludeIds?: string[]
  onCreateNew?: () => void
  createNewLabel?: string
}

interface SingleModeProps extends BaseProps {
  mode: 'single'
  value: string
  onSelect: (sessionRef: string) => void
  allowEmpty?: boolean
  emptyLabel?: string
}

interface MultiModeProps extends BaseProps {
  mode: 'multi'
  values: string[]
  maxSelect?: number
  onConfirm: (sessionRefs: string[]) => void
  onInsertPath?: (session: NativeSession) => void
}

export type SessionPickerModalProps = SingleModeProps | MultiModeProps

/**
 * Dedicated, filterable, timestamp-rich modal for picking one or multiple native conversations
 * across all runtimes and devices (used for @ references, executors, auditors, roles, and agents).
 */
export function SessionPickerModal(props: SessionPickerModalProps) {
  const {
    open,
    onClose,
    sessions,
    devices,
    title,
    zh,
    lang,
    excludeIds,
    onCreateNew,
    createNewLabel,
  } = props

  const [query, setQuery] = useState('')
  const [deviceFilter, setDeviceFilter] = useState('')
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeId | ''>('')
  const [folderFilter, setFolderFilter] = useState('')
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [sortBy, setSortBy] = usePersistedState<SessionSort>('fed:sp-sort', 'runningFirst')
  const [draftMulti, setDraftMulti] = useState<string[]>([])
  const searchRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setDeviceFilter('')
    setRuntimeFilter('')
    setFolderFilter('')
    setTimeFilter('all')
    if (props.mode === 'multi') setDraftMulti([...props.values])
    requestAnimationFrame(() => {
      searchRef.current?.querySelector<HTMLInputElement>('input')?.focus()
    })
  }, [open])

  const excluded = useMemo(() => new Set(excludeIds ?? []), [excludeIds])
  const pool = useMemo(() => {
    const map = new Map<string, NativeSession>()
    for (const s of sessions) {
      if (excluded.has(s.id) || map.has(s.id)) continue
      map.set(s.id, s)
    }
    return [...map.values()]
  }, [sessions, excluded])

  const deviceOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const d of devices ?? []) map.set(d.deviceId, d.deviceName)
    for (const s of pool) {
      if (s.deviceId && !map.has(s.deviceId)) map.set(s.deviceId, s.deviceName || s.deviceId)
    }
    return [...map.entries()].map(([deviceId, deviceName]) => ({ deviceId, deviceName }))
  }, [devices, pool])

  const runtimeOptions = useMemo(() => {
    const counts = new Map<RuntimeId, number>()
    for (const s of pool) {
      const rt = s.runtime ?? 'dsh'
      counts.set(rt, (counts.get(rt) ?? 0) + 1)
    }
    return (['dsh', 'codex', 'antigravity', 'cursor', 'claude', 'chatgpt'] as RuntimeId[])
      .filter(rt => counts.has(rt))
      .map(rt => ({ rt, count: counts.get(rt) ?? 0 }))
  }, [pool])

  const folderOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of pool) {
      const cwd = s.cwd?.trim()
      if (!cwd) continue
      counts.set(cwd, (counts.get(cwd) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 40)
  }, [pool])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const now = Date.now()
    const list = pool.filter(s => {
      if (deviceFilter && s.deviceId !== deviceFilter) return false
      if (runtimeFilter && (s.runtime ?? 'dsh') !== runtimeFilter) return false
      if (folderFilter && (s.cwd?.trim() || '') !== folderFilter) return false
      if (timeFilter === 'running' && !s.running) return false
      if (timeFilter === '24h' && ((s.updatedAt ?? s.createdAt ?? 0) < now - 86_400_000)) return false
      if (timeFilter === '7d' && ((s.updatedAt ?? s.createdAt ?? 0) < now - 7 * 86_400_000)) return false
      if (!q) return true
      return [
        s.title,
        s.cwd,
        s.model,
        s.deviceName,
        s.runtime,
        s.nativeSessionId,
        s.id,
      ].join(' ').toLowerCase().includes(q)
    })
    return list.sort(sessionComparator(sortBy, zh))
  }, [pool, query, deviceFilter, runtimeFilter, folderFilter, timeFilter, sortBy, zh])

  if (!open) return null
  const isMulti = props.mode === 'multi'
  const insertPath = props.mode === 'multi' ? props.onInsertPath : undefined
  const maxSelect = props.mode === 'multi' ? (props.maxSelect ?? 5) : 1
  const selectedSet = new Set(isMulti ? draftMulti : (props.value ? [props.value] : []))

  const toggleMulti = (id: string) => {
    setDraftMulti(prev => {
      if (prev.includes(id)) return prev.filter(x => x !== id)
      if (prev.length >= maxSelect) return prev
      return [...prev, id]
    })
  }

  return (
    <Modal
      open
      title={title}
      closeLabel={zh ? '关闭' : 'Close'}
      className={'rf-dialog rf-sp-modal' + (insertPath ? ' rf-sp-reference' : '')}
      onClose={onClose}
      footer={(
        <div className="rf-sp-footer">
          <div className="rf-actions">
            {onCreateNew && (
              <Button size="sm" variant="outline" icon={<Icon name="plus" size={14} />} onClick={() => { onClose(); onCreateNew() }}>
                {createNewLabel ?? (zh ? '新建会话' : 'New session')}
              </Button>
            )}
            {!isMulti && props.allowEmpty && (
              <Button size="sm" variant="ghost" onClick={() => { props.onSelect(''); onClose() }}>
                {props.emptyLabel ?? (zh ? '暂不选择 / 清空' : 'Clear selection')}
              </Button>
            )}
            {isMulti && draftMulti.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setDraftMulti([])}>
                {zh ? '清空已选' : 'Clear'}
              </Button>
            )}
          </div>
          <div className="rf-actions">
            {isMulti && (
              <small>{zh ? `已选 ${draftMulti.length} / ${maxSelect}` : `${draftMulti.length} / ${maxSelect} selected`}</small>
            )}
            <Button size="sm" onClick={onClose}>{zh ? '取消' : 'Cancel'}</Button>
            {isMulti && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => { props.onConfirm(draftMulti); onClose() }}
              >
                {zh ? `确认引用 (${draftMulti.length})` : `Confirm (${draftMulti.length})`}
              </Button>
            )}
          </div>
        </div>
      )}
    >
      <div className="rf-sp-toolbar">
        <div ref={searchRef}>
          <Input
            type="search"
            icon={<Icon name="search" size={14} />}
            aria-label={zh ? '搜索对话' : 'Search sessions'}
            placeholder={zh ? '搜索标题、工作目录、模型、设备或会话 ID…' : 'Search title, folder, model, device or ID…'}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </div>

        <div className="rf-sp-filters">
          {deviceOptions.length > 1 && (
            <SelectMenu
              ariaLabel={zh ? '按设备筛选' : 'Filter by device'}
              value={deviceFilter}
              onChange={setDeviceFilter}
              options={[
                { value: '', label: zh ? '全部设备' : 'All devices' },
                ...deviceOptions.map(d => ({ value: d.deviceId, label: d.deviceName })),
              ]}
            />
          )}
          {folderOptions.length > 0 && (
            <SelectMenu
              ariaLabel={zh ? '按目录筛选' : 'Filter by folder'}
              value={folderFilter}
              onChange={setFolderFilter}
              options={[
                { value: '', label: zh ? '全部目录' : 'All folders' },
                ...folderOptions.map(([cwd, count]) => ({ value: cwd, label: `${folderBasename(cwd)} (${count})`, title: cwd })),
              ]}
            />
          )}
          <SelectMenu
            ariaLabel={zh ? '排序方式' : 'Sort order'}
            value={sortBy}
            onChange={v => setSortBy(v as SessionSort)}
            minMenuWidth={zh ? 172 : 185}
            options={sessionSortOptions(zh).filter(item => item.value !== 'default')}
          />
        </div>

        <div className="rf-sp-pills">
          <button type="button" className="rf-sp-pill" data-active={runtimeFilter === '' ? 'true' : undefined} onClick={() => setRuntimeFilter('')}>
            {zh ? '全部平台' : 'All'} ({pool.length})
          </button>
          {runtimeOptions.map(({ rt, count }) => (
            <button
              key={rt}
              type="button"
              className="rf-sp-pill"
              data-active={runtimeFilter === rt ? 'true' : undefined}
              onClick={() => setRuntimeFilter(prev => prev === rt ? '' : rt)}
            >
              {RUNTIME_LABELS[rt]} ({count})
            </button>
          ))}
          {([
            ['running', zh ? '运行中' : 'Running'],
            ['24h', zh ? '近 24h' : '24h'],
            ['7d', zh ? '近 7 天' : '7d'],
          ] as Array<[TimeFilter, string]>).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className="rf-sp-pill"
              data-active={timeFilter === val ? 'true' : undefined}
              onClick={() => setTimeFilter(prev => prev === val ? 'all' : val)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="rf-sp-status">
          <small>{zh ? `共匹配 ${filtered.length} / ${pool.length} 个对话` : `Showing ${filtered.length} / ${pool.length} sessions`}</small>
          {(query || deviceFilter || runtimeFilter || folderFilter || timeFilter !== 'all') && (
            <button
              type="button"
              className="rf-sp-pill"
              onClick={() => { setQuery(''); setDeviceFilter(''); setRuntimeFilter(''); setFolderFilter(''); setTimeFilter('all') }}
            >
              {zh ? '重置筛选' : 'Reset filters'}
            </button>
          )}
        </div>
      </div>

      <div className="rf-sp-list" role={isMulti ? 'group' : 'listbox'} aria-label={title}>
        {!filtered.length ? (
          <div className="rf-dir-empty">{zh ? '没有符合条件的对话' : 'No matching conversations'}</div>
        ) : filtered.map(s => {
          const rt = s.runtime ?? 'dsh'
          const selected = selectedSet.has(s.id)
          const disabledMulti = isMulti && !selected && draftMulti.length >= maxSelect
          const bestRecent = s.updatedAt ?? s.createdAt
          const item = (
            <button
              key={s.id}
              type="button"
              role="option"
              aria-selected={selected}
              data-selected={selected ? 'true' : undefined}
              disabled={disabledMulti}
              className="rf-sp-item"
              onClick={() => {
                if (isMulti) toggleMulti(s.id)
                else { props.onSelect(s.id); onClose() }
              }}
            >
              <span className="rf-sp-check" aria-hidden="true">
                {selected ? '✓' : <StateDot state={s.running ? 'ongoing' : 'idle'} />}
              </span>
              <div className="rf-sp-item-main">
                <div className="rf-sp-item-head">
                  <span className="rf-badge" data-rt={rt}>{RUNTIME_LABELS[rt]}</span>
                  <strong className="rf-sp-title">{sessionTitle(s)}</strong>
                  {bestRecent ? <time>{relativeTime(bestRecent, lang)}</time> : null}
                </div>
                <div className="rf-sp-meta">
                  {s.deviceName && <span>{s.deviceName}</span>}
                  {s.model && <span>{s.model}</span>}
                  {s.cwd && <span title={s.cwd}>📁 {s.cwd}</span>}
                  <span>#{shortNativeId(s)}</span>
                </div>
                <div className="rf-sp-times">
                  <span>{zh ? `创建：${formatFullTime(s.createdAt, zh)}` : `Created: ${formatFullTime(s.createdAt, zh)}`}</span>
                  <span>{zh ? `最近修改：${formatFullTime(s.updatedAt, zh)}` : `Updated: ${formatFullTime(s.updatedAt, zh)}`}</span>
                </div>
              </div>
            </button>
          )
          return insertPath ? <div className="rf-path-row" key={s.id}>
            {item}
            <SessionPathButton session={s} zh={zh} onInsert={session => { insertPath(session); onClose() }} />
          </div> : item
        })}
      </div>
    </Modal>
  )
}

export function SessionPickerField({
  sessions,
  devices,
  value,
  onChange,
  placeholder,
  modalTitle,
  zh,
  lang,
  allowEmpty,
  emptyLabel,
  excludeIds,
  disabled,
  onCreateNew,
  ariaLabel,
}: {
  sessions: NativeSession[]
  devices?: NativeDeviceInfo[]
  value: string
  onChange: (next: string) => void
  placeholder: string
  modalTitle: string
  zh: boolean
  lang: Lang
  allowEmpty?: boolean
  emptyLabel?: string
  excludeIds?: string[]
  disabled?: boolean
  onCreateNew?: () => void
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const selected = useMemo(
    () => sessions.find(s => s.id === value || s.aliases?.includes(value)),
    [sessions, value],
  )
  const fallbackRef = useMemo(() => {
    if (!value || selected) return undefined
    const first = value.indexOf(':')
    if (first > 0) {
      const second = value.indexOf(':', first + 1)
      if (second > first + 1) {
        const rtPart = value.slice(first + 1, second)
        const nativePart = value.slice(second + 1)
        if (rtPart in RUNTIME_LABELS) {
          return {
            rt: rtPart as RuntimeId,
            shortId: nativePart.replace(/^(?:session|agy)-/, '').slice(0, 12),
          }
        }
      }
    }
    return { rt: undefined, shortId: value.length > 24 ? `${value.slice(0, 12)}…` : value }
  }, [value, selected])
  const rt = selected?.runtime ?? 'dsh'

  return (
    <div className="rf-sp-field-wrap">
      <button
        type="button"
        className="rf-sp-field"
        aria-label={ariaLabel ?? modalTitle}
        aria-haspopup="dialog"
        disabled={disabled}
        data-has-value={value ? 'true' : undefined}
        onClick={() => setOpen(true)}
      >
        {selected ? (
          <span className="rf-sp-field-main">
            <span className="rf-badge" data-rt={rt}>{RUNTIME_LABELS[rt]}</span>
            <strong>{sessionTitle(selected)}</strong>
            <small>{[selected.deviceName, selected.cwd ? folderBasename(selected.cwd) : selected.model, relativeTime(selected.updatedAt ?? selected.createdAt, lang)].filter(Boolean).join(' · ')}</small>
          </span>
        ) : fallbackRef ? (
          <span className="rf-sp-field-main">
            {fallbackRef.rt && <span className="rf-badge" data-rt={fallbackRef.rt}>{RUNTIME_LABELS[fallbackRef.rt]}</span>}
            <strong title={value}>{fallbackRef.rt ? `${RUNTIME_LABELS[fallbackRef.rt]} · ${fallbackRef.shortId}` : fallbackRef.shortId}</strong>
          </span>
        ) : (
          <span className="rf-sp-field-main"><small>{placeholder}</small></span>
        )}
        <Icon name="chevron-down" size={13} />
      </button>
      {allowEmpty && value && !disabled && (
        <button
          type="button"
          className="rf-sp-field-clear"
          aria-label={zh ? '清空所选对话' : 'Clear selected session'}
          title={zh ? '清空' : 'Clear'}
          onClick={() => onChange('')}
        >
          ×
        </button>
      )}
      <SessionPickerModal
        mode="single"
        open={open}
        onClose={() => setOpen(false)}
        sessions={sessions}
        devices={devices}
        value={value}
        onSelect={onChange}
        title={modalTitle}
        zh={zh}
        lang={lang}
        allowEmpty={allowEmpty}
        emptyLabel={emptyLabel}
        excludeIds={excludeIds}
        onCreateNew={onCreateNew}
      />
    </div>
  )
}
