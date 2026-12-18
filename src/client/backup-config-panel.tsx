/** Interactive layered backup configuration editor & override-chain (provenance) inspector. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Input, Switch, Tag } from './controls.tsx'
import {
  formatSmartTimestamp,
  standaloneFetch,
  type ConfigAuditEntryInfo,
  type ConfigFieldTraceInfo,
  type ConfigScopeName,
  type ConfigScopeSummaryInfo,
  type Lang,
  type WritableConfigScopeName,
} from './standalone-api.ts'

const SCOPE_LABELS: Record<ConfigScopeName, { zh: string; en: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }> = {
  default: { zh: '默认', en: 'default', tone: 'neutral' },
  global: { zh: '全局 JSON', en: 'global', tone: 'info' },
  cluster: { zh: '集群同步', en: 'cluster', tone: 'success' },
  local: { zh: '本机局部', en: 'local', tone: 'warning' },
  env: { zh: '环境变量', en: 'env', tone: 'danger' },
  runtime: { zh: '运行期临时', en: 'runtime', tone: 'danger' },
}

const SECTION_GROUPS: { id: string; zh: string; en: string; match: (path: string) => boolean }[] = [
  {
    id: 'schedule',
    zh: '定时调度与存储目录',
    en: 'Schedule & Storage',
    match: p =>
      p.startsWith('backup.datacenter.auto.') ||
      p === 'backup.datacenter.enabled' ||
      p === 'backup.datacenter.dir' ||
      p === 'backup.datacenter.filePrefix' ||
      p === 'backup.datacenter.compressionLevel' ||
      p === 'backup.datacenter.includeSecrets' ||
      p === 'backup.datacenter.preImportSnapshot' ||
      p === 'backup.datacenter.ui.listLimit',
  },
  {
    id: 'retention',
    zh: '保留与淘汰策略（数量 / 天数 / 空间 / GFS / 分类保护）',
    en: 'Retention & Pruning',
    match: p => p.startsWith('backup.datacenter.retention.'),
  },
  {
    id: 'trash',
    zh: '回收站与附带快照保留',
    en: 'Trash & Auxiliary Retention',
    match: p =>
      p.startsWith('backup.memoryTrash.') ||
      p.startsWith('backup.assistantChatTrash.') ||
      p.startsWith('backup.stickerTrash.') ||
      p.startsWith('backup.storageSnapshots.') ||
      p.startsWith('backup.clusterReleases.'),
  },
  {
    id: 'include',
    zh: '全量包内容裁剪（按模块勾选）',
    en: 'Archive Content Filters',
    match: p => p.startsWith('backup.datacenter.include.'),
  },
]

function formatVal(v: unknown): string {
  if (v === null) return 'null'
  if (v === undefined) return '<unset>'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  return String(v)
}

function formatReadableHint(trace: ConfigFieldTraceInfo): string {
  const v = trace.effectiveValue
  if (v === null) return '不限'
  if (typeof v === 'number' && trace.unit === 'ms') {
    if (v >= 86_400_000 && v % 86_400_000 === 0) return `${v / 86_400_000} 天`
    if (v >= 3_600_000 && v % 3_600_000 === 0) return `${v / 3_600_000} 小时`
    if (v >= 60_000 && v % 60_000 === 0) return `${v / 60_000} 分钟`
    return `${v} ms`
  }
  if (typeof v === 'number' && trace.unit === 'mb') {
    return v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${v} MB`
  }
  return ''
}

export function LayeredBackupConfigPanel({
  lang,
  traces,
  scopes,
  disabled,
  onMutated,
}: {
  lang: Lang
  traces: ConfigFieldTraceInfo[]
  scopes: ConfigScopeSummaryInfo[]
  disabled?: boolean
  onMutated: (feedbackMessage: string) => Promise<void> | void
}) {
  const [targetScope, setTargetScope] = useState<WritableConfigScopeName>('local')
  const [changeNote, setChangeNote] = useState('')
  const [activeGroup, setActiveGroup] = useState<string>('retention')
  const [onlyOverridden, setOnlyOverridden] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [expandedTracePath, setExpandedTracePath] = useState<string | null>(null)
  const [savingPath, setSavingPath] = useState<string | null>(null)
  const [localError, setLocalError] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [historyItems, setHistoryItems] = useState<ConfigAuditEntryInfo[]>([])

  const loadHistory = useCallback(async () => {
    try {
      const res = await standaloneFetch<{ entries: ConfigAuditEntryInfo[] }>('config/history?path=backup&limit=30', 'GET')
      setHistoryItems(res.entries ?? [])
    } catch {}
  }, [])

  useEffect(() => {
    if (showHistory) void loadHistory()
  }, [showHistory, loadHistory])

  const filteredTraces = useMemo(() => {
    const group = SECTION_GROUPS.find(g => g.id === activeGroup)
    return traces.filter(t => {
      if (onlyOverridden && !t.isOverridden) return false
      if (onlyOverridden) return true
      return group ? group.match(t.path) : true
    })
  }, [traces, activeGroup, onlyOverridden])

  const overriddenCount = useMemo(() => traces.filter(t => t.isOverridden).length, [traces])

  const saveField = async (path: string, value: unknown) => {
    setSavingPath(path)
    setLocalError('')
    try {
      const res = await standaloneFetch<{
        ok: boolean
        value: unknown
        shadowedBy?: ConfigScopeName
      }>('config/set', 'POST', {
        path,
        value,
        scope: targetScope,
        via: 'ui',
        ...(changeNote.trim() ? { note: changeNote.trim() } : {}),
      })
      setDrafts(prev => {
        const next = { ...prev }
        delete next[path]
        return next
      })
      const shadowWarn = res.shadowedBy
        ? (lang === 'zh' ? `（注意：当前被更高优先级的 ${res.shadowedBy} 层覆盖）` : ` (shadowed by ${res.shadowedBy})`)
        : ''
      await onMutated(`✅ 已更新 ${path} = ${formatVal(res.value)}（写入层级：${targetScope}）${shadowWarn}`)
      if (showHistory) void loadHistory()
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingPath(null)
    }
  }

  const unsetField = async (path: string, scopeToClear: WritableConfigScopeName = targetScope) => {
    setSavingPath(path)
    setLocalError('')
    try {
      await standaloneFetch<{ ok: boolean; removed: boolean }>('config/unset', 'POST', {
        path,
        scope: scopeToClear,
        via: 'ui',
        ...(changeNote.trim() ? { note: changeNote.trim() } : {}),
      })
      setDrafts(prev => {
        const next = { ...prev }
        delete next[path]
        return next
      })
      await onMutated(`↩ 已撤销 ${path} 在 ${scopeToClear} 层的覆盖，已回落至下层配置`)
      if (showHistory) void loadHistory()
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingPath(null)
    }
  }

  return (
    <details className="dt-conversation-settings" data-testid="layered-backup-config-panel">
      <summary>
        {lang === 'zh'
          ? `⚙️ 动态分层备份配置与覆盖关系链（已自定义 ${overriddenCount} / ${traces.length} 项 · default → global → cluster → local → env → runtime）`
          : `⚙️ Layered Backup Config & Override Chain (${overriddenCount}/${traces.length} overridden)`}
      </summary>

      <div className="dt-form" style={{ marginTop: 10, gap: 10 }}>
        {/* Scope overview pills */}
        <div className="dt-row-buttons" style={{ flexWrap: 'wrap', gap: 6 }} data-testid="config-scopes-bar">
          {scopes.map(s => {
            const meta = SCOPE_LABELS[s.scope]
            return (
              <Tag key={s.scope} tone={s.fieldCount > 0 && s.scope !== 'default' ? meta.tone : 'neutral'} title={s.location}>
                {lang === 'zh' ? meta.zh : meta.en}: {s.fieldCount}
              </Tag>
            )
          })}
        </div>

        {/* Target write scope & note bar */}
        <div className="dt-row-buttons" style={{ flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <span>{lang === 'zh' ? '写入层级：' : 'Write scope:'}</span>
            <select
              className="dt-select"
              style={{ width: 230 }}
              value={targetScope}
              onChange={e => setTargetScope(e.target.value as WritableConfigScopeName)}
              data-testid="config-target-scope-select"
            >
              <option value="local">{lang === 'zh' ? 'local（当前节点 <stateDir>/config.json）' : 'local (<stateDir>/config.json)'}</option>
              <option value="cluster">{lang === 'zh' ? 'cluster（数据中心集群共享）' : 'cluster (Data Center KV)'}</option>
              <option value="global">{lang === 'zh' ? 'global（本机全局 ~/.rharness/config.json）' : 'global (~/.rharness/config.json)'}</option>
              <option value="runtime">{lang === 'zh' ? 'runtime（运行期内存临时覆盖）' : 'runtime (in-memory ephemeral)'}</option>
            </select>
          </label>
          <Input
            value={changeNote}
            onChange={e => setChangeNote(e.target.value)}
            placeholder={lang === 'zh' ? '可选变更备注（写入覆盖链与审计日志）' : 'Optional change note'}
            style={{ width: 240 }}
            data-testid="config-change-note-input"
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={onlyOverridden}
              onChange={e => setOnlyOverridden(e.target.checked)}
              data-testid="config-only-overridden-checkbox"
            />
            {lang === 'zh' ? `仅看已覆盖项 (${overriddenCount})` : `Overridden only (${overriddenCount})`}
          </label>
          <Button size="sm" variant="ghost" onClick={() => setShowHistory(h => !h)} data-testid="config-history-toggle-btn">
            {showHistory ? (lang === 'zh' ? '收起历史' : 'Hide history') : (lang === 'zh' ? '🕒 变更历史' : '🕒 History')}
          </Button>
        </div>

        {/* Category tabs */}
        {!onlyOverridden && (
          <div className="dt-row-buttons" style={{ flexWrap: 'wrap', gap: 6 }}>
            {SECTION_GROUPS.map(g => (
              <Button
                key={g.id}
                size="sm"
                variant={activeGroup === g.id ? 'primary' : 'outline'}
                onClick={() => setActiveGroup(g.id)}
                data-testid={`config-group-tab-${g.id}`}
              >
                {lang === 'zh' ? g.zh : g.en}
              </Button>
            ))}
          </div>
        )}

        {localError && <div className="dt-error">{localError}</div>}

        {/* Field editor list with inline provenance & override chain inspector */}
        <div className="dt-pipeline-list" data-testid="config-fields-list">
          {filteredTraces.length === 0 && (
            <span className="dt-hint">
              {onlyOverridden
                ? (lang === 'zh' ? '当前全部备份配置均处于内置默认值（无任何层级覆盖）。' : 'All backup settings are at built-in defaults.')
                : (lang === 'zh' ? '暂无配置项。' : 'No fields.')}
            </span>
          )}
          {filteredTraces.map(trace => {
            const effMeta = SCOPE_LABELS[trace.effectiveScope]
            const targetLayer = trace.layers.find(l => l.scope === targetScope)
            const isSaving = savingPath === trace.path
            const readable = formatReadableHint(trace)
            const draftVal = drafts[trace.path] ?? (trace.effectiveValue === null ? '' : String(trace.effectiveValue))
            const isExpanded = expandedTracePath === trace.path
            const isShadowingTarget = Boolean(targetLayer?.present && targetLayer.shadowedBy)

            return (
              <div
                key={trace.path}
                className="dt-msg-receipt"
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}
                data-testid={`config-field-${trace.path}`}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 220, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong className="dt-mono" style={{ fontSize: 12 }}>{trace.path.replace(/^backup\./, '')}</strong>
                      <span data-testid={`config-scope-tag-${trace.path}`}>
                        <Tag tone={effMeta.tone}>
                          {lang === 'zh' ? effMeta.zh : effMeta.en}
                        </Tag>
                      </span>
                      {readable && <span className="dt-hint">({readable})</span>}
                      {isShadowingTarget && (
                        <Tag tone="warning">
                          {lang === 'zh' ? `${targetScope} 被 ${targetLayer?.shadowedBy} 覆盖` : `${targetScope} shadowed by ${targetLayer?.shadowedBy}`}
                        </Tag>
                      )}
                    </div>
                    <span className="dt-hint" style={{ fontSize: 11 }}>
                      {lang === 'zh' ? trace.descriptionZh : trace.description}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {trace.valueType === 'boolean' ? (
                      <Switch
                        checked={Boolean(trace.effectiveValue)}
                        disabled={disabled || isSaving}
                        onChange={checked => { void saveField(trace.path, checked) }}
                        label={Boolean(trace.effectiveValue) ? (lang === 'zh' ? '开启' : 'On') : (lang === 'zh' ? '关闭' : 'Off')}
                      />
                    ) : (
                      <>
                        <Input
                          value={draftVal}
                          disabled={disabled || isSaving}
                          onChange={e => setDrafts(prev => ({ ...prev, [trace.path]: e.target.value }))}
                          placeholder={trace.valueType.endsWith('|null') ? 'null（不限）' : String(trace.defaultValue)}
                          style={{ width: trace.path.endsWith('.dir') ? 220 : 120 }}
                          data-testid={`config-input-${trace.path}`}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled || isSaving}
                          onClick={() => {
                            const val = draftVal.trim() === '' && trace.valueType.endsWith('|null') ? null : draftVal
                            void saveField(trace.path, val)
                          }}
                          data-testid={`config-save-${trace.path}`}
                        >
                          {lang === 'zh' ? '应用' : 'Set'}
                        </Button>
                      </>
                    )}

                    {targetLayer?.present && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={disabled || isSaving}
                        onClick={() => { void unsetField(trace.path, targetScope) }}
                        data-testid={`config-unset-${trace.path}`}
                        title={lang === 'zh' ? `撤销 ${targetScope} 层覆盖` : `Unset in ${targetScope}`}
                      >
                        {lang === 'zh' ? `撤回 ${targetScope}` : `Unset`}
                      </Button>
                    )}

                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setExpandedTracePath(isExpanded ? null : trace.path)}
                      data-testid={`config-trace-btn-${trace.path}`}
                    >
                      {isExpanded ? (lang === 'zh' ? '收起覆盖链' : 'Hide chain') : (lang === 'zh' ? '🔍 覆盖链' : '🔍 Chain')}
                    </Button>
                  </div>
                </div>

                {/* Expanded provenance / override chain */}
                {isExpanded && (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-subtle, rgba(127,127,127,0.08))',
                      fontSize: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                    data-testid={`config-trace-detail-${trace.path}`}
                  >
                    <div className="dt-hint" style={{ fontSize: 11 }}>
                      CLI: <code className="dt-mono">rharness config set {trace.path} &lt;value&gt; --scope {targetScope}</code>
                      {' · '}Env: <code className="dt-mono">{trace.envAliases[0] ?? trace.envVar}</code>
                    </div>
                    {trace.layers.map(layer => {
                      const sm = SCOPE_LABELS[layer.scope]
                      const canUnsetThis = layer.present && (layer.scope === 'global' || layer.scope === 'cluster' || layer.scope === 'local' || layer.scope === 'runtime')
                      return (
                        <div
                          key={layer.scope}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            opacity: layer.present ? 1 : 0.55,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className="dt-mono" style={{ width: 22 }}>{layer.active ? '[*]' : layer.present ? '[x]' : '[-]'}</span>
                            <Tag tone={layer.active ? sm.tone : 'neutral'}>{layer.scope}</Tag>
                            <strong className="dt-mono">{layer.present ? formatVal(layer.value) : '<unset>'}</strong>
                            {layer.present && (
                              <span className="dt-hint" style={{ fontSize: 11 }}>
                                {layer.location}
                                {layer.manuallyEdited ? ' · 手动编辑 JSON' : layer.via && layer.via !== 'default' && layer.via !== 'env' ? ` · via ${layer.via}` : ''}
                                {layer.updatedBy ? ` · by ${layer.updatedBy}` : ''}
                                {layer.updatedAt ? ` · ${formatSmartTimestamp(layer.updatedAt, lang)}` : ''}
                                {layer.note ? ` · 备注: ${layer.note}` : ''}
                                {layer.shadowedBy ? ` · 被 ${layer.shadowedBy} 覆盖` : ''}
                              </span>
                            )}
                          </div>
                          {canUnsetThis && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={disabled || isSaving}
                              onClick={() => { void unsetField(trace.path, layer.scope as WritableConfigScopeName) }}
                            >
                              {lang === 'zh' ? '清除此层' : 'Unset'}
                            </Button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/* Recent audit trail */}
        {showHistory && (
          <div className="dt-pipeline-list" data-testid="config-history-list">
            <strong style={{ fontSize: 12 }}>{lang === 'zh' ? '最近配置变更审计记录' : 'Recent config change audit log'}</strong>
            {historyItems.length === 0 ? (
              <span className="dt-hint">{lang === 'zh' ? '暂无变更记录。' : 'No config changes recorded yet.'}</span>
            ) : (
              historyItems.slice(0, 15).map((item, idx) => (
                <div key={`${item.at}-${idx}`} className="dt-msg-receipt" style={{ fontSize: 11 }}>
                  <div className="dt-msg-receipt-main">
                    <Tag tone={SCOPE_LABELS[item.scope].tone}>{item.scope}</Tag>
                    <strong className="dt-mono">{item.action.toUpperCase()} {item.path}</strong>
                    <span className="dt-hint">
                      {' '}
                      {item.action === 'unset'
                        ? `${formatVal(item.oldValue)} → <unset>`
                        : item.action === 'reset'
                          ? '<cleared>'
                          : `${item.oldValue !== undefined ? `${formatVal(item.oldValue)} → ` : ''}${formatVal(item.newValue)}`}
                      {' · '}by {item.updatedBy} ({item.via}) · {formatSmartTimestamp(item.at, lang)}
                      {item.note ? ` · ${item.note}` : ''}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </details>
  )
}
