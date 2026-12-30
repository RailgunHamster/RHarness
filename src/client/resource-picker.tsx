import { useBackAction } from './app-back.ts'
/** Cross-node media/file resource picker with image/video thumbnails, Android/mobile file upload, attachment chips, and rich Markdown sub-goal editor. */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DeviceFileEntry, DeviceFileKind, DirectoryListing } from '../app/federation-fs.ts'
import type { NativeDeviceInfo, NativeSession, RuntimeId } from '../app/federation-types.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { buildAssetUrl, MarkdownText, openMarkdownViewer } from './markdown-view.tsx'
import { SelectMenu } from './select-menu.tsx'
import { SessionPickerModal } from './session-picker.tsx'
import { formatSmartTimestamp, type Lang } from './node-api.ts'
import { standaloneFetch } from './node-api.ts'
import { CustomVideoPlayer, VideoThumbnail } from './video-player.tsx'

export interface ResourceAttachment {
  path: string
  name: string
  kind: DeviceFileKind
  size?: number
  deviceId?: string
  deviceName?: string
}

interface RemoteResourceListing extends DirectoryListing {
  deviceId: string
  deviceName: string
}

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Grok Build (Cursor)',
  claude: 'Claude Code',
  chatgpt: 'ChatGPT',
}

type ResourceTypeFilter = 'all' | 'image' | 'video' | 'doc'

function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function splitBreadcrumbs(dirPath: string, platform: string): Array<{ label: string; path: string }> {
  const trimmed = dirPath.trim()
  if (!trimmed) return []
  if (platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const norm = trimmed.replaceAll('/', '\\')
    const driveMatch = /^([a-zA-Z]:\\)(.*)$/.exec(norm)
    if (!driveMatch) return [{ label: norm, path: norm }]
    const root = driveMatch[1]!
    const rest = driveMatch[2]!.split('\\').filter(Boolean)
    const crumbs = [{ label: root, path: root }]
    let acc = root
    for (const seg of rest) {
      acc = acc.endsWith('\\') ? `${acc}${seg}` : `${acc}\\${seg}`
      crumbs.push({ label: seg, path: acc })
    }
    return crumbs
  }
  const norm = trimmed.replaceAll('\\', '/')
  const parts = norm.split('/').filter(Boolean)
  const crumbs = [{ label: '/', path: '/' }]
  let acc = ''
  for (const seg of parts) {
    acc += `/${seg}`
    crumbs.push({ label: seg, path: acc })
  }
  return crumbs
}

function kindIcon(kind: DeviceFileKind): string {
  if (kind === 'image') return '🖼'
  if (kind === 'video') return '🎬'
  if (kind === 'audio') return '🎵'
  if (kind === 'doc') return '📄'
  return '📎'
}

export function formatResourceMarkdown(att: ResourceAttachment): string {
  const label = att.name.replace(/[\[\]\r\n]/g, '') || 'file'
  return att.kind === 'image' ? `![${label}](<${att.path}>)` : `[${label}](<${att.path}>)`
}

export function formatSessionRefMarkdown(session: NativeSession): string {
  const rt = RUNTIME_LABELS[session.runtime ?? 'dsh']
  const nativeId = session.nativeSessionId || session.id
  const title = (session.title?.trim() || nativeId).replace(/[\[\]\r\n]/g, '')
  const meta = [rt, session.deviceName?.trim(), nativeId].filter(Boolean).join(' · ')
  return `[@${title} (${meta})](#federation?session=${encodeURIComponent(session.id)})`
}

/** Uploads a desktop or mobile/Android file to the target cluster node via raw binary POST. */
export async function uploadResourceFile(
  file: File,
  opts: { deviceId?: string; targetDir?: string } = {},
): Promise<ResourceAttachment> {
  const qs = new URLSearchParams({ name: file.name || 'upload.bin' })
  if (opts.deviceId?.trim()) qs.set('deviceId', opts.deviceId.trim())
  if (opts.targetDir?.trim()) qs.set('targetDir', opts.targetDir.trim())
  const res = await fetch(`/orchestrator/standalone/federation/fs/upload?${qs.toString()}`, {
    method: 'POST',
    headers: {
      'x-orchestrator-request': '1',
      'content-type': 'application/octet-stream',
    },
    body: file,
    signal: AbortSignal.timeout(90_000),
  })
  const payload = await res.json().catch(() => ({})) as Partial<ResourceAttachment> & { error?: string }
  if (!res.ok || !payload.path) {
    throw new Error(payload.error || `上传失败 (${res.status})`)
  }
  return {
    path: payload.path,
    name: payload.name || file.name,
    kind: payload.kind ?? 'file',
    size: payload.size ?? file.size,
    deviceId: payload.deviceId,
    deviceName: payload.deviceName,
  }
}

export function AttachmentChips({
  attachments,
  onRemove,
  zh,
}: {
  attachments: ResourceAttachment[]
  onRemove: (path: string) => void
  zh: boolean
}) {
  if (!attachments.length) return null
  return (
    <div className="rf-attach-bar" aria-label={zh ? '已附加资源' : 'Attached resources'}>
      {attachments.map(att => {
        const thumbUrl = att.kind === 'image' || att.kind === 'video'
          ? buildAssetUrl(att.path, undefined, att.deviceName)
          : ''
        return (
          <span key={att.path} className="rf-attach-chip" title={[att.name, att.deviceName, att.path].filter(Boolean).join('\n')}>
            {att.kind === 'image' && thumbUrl ? (
              <img className="rf-attach-chip-thumb" src={thumbUrl} alt={att.name} loading="lazy" />
            ) : att.kind === 'video' && thumbUrl ? (
              <span className="rf-attach-chip-thumb rf-attach-chip-video" aria-hidden="true">
                <VideoThumbnail src={thumbUrl} />
                <span>▶</span>
              </span>
            ) : (
              <span aria-hidden="true">{kindIcon(att.kind)}</span>
            )}
            <span className="rf-attach-chip-name">{att.name}</span>
            {att.deviceName && <small className="rf-attach-chip-node">{att.deviceName}</small>}
            <button
              type="button"
              aria-label={zh ? `移除 ${att.name}` : `Remove ${att.name}`}
              onClick={() => onRemove(att.path)}
            >
              ×
            </button>
          </span>
        )
      })}
    </div>
  )
}

export function ResourcePickerModal({
  open,
  zh,
  lang,
  devices,
  initialDeviceId,
  initialPath,
  multiple = true,
  selected = [],
  maxSelect = 12,
  title,
  onConfirm,
  onClose,
}: {
  open: boolean
  zh: boolean
  lang: Lang
  devices?: NativeDeviceInfo[]
  initialDeviceId?: string
  initialPath?: string
  multiple?: boolean
  selected?: ResourceAttachment[]
  maxSelect?: number
  title?: string
  onConfirm: (items: ResourceAttachment[]) => void
  onClose: () => void
}) {
  const onlineDevices = (devices ?? []).filter(d => d.online)
  const [selectedDevice, setSelectedDevice] = useState(
    initialDeviceId || onlineDevices.find(d => d.local)?.deviceId || onlineDevices[0]?.deviceId || '',
  )
  const [currentPath, setCurrentPath] = useState(initialPath?.trim() || '')
  const [pathInput, setPathInput] = useState(initialPath?.trim() || '')
  const [filter, setFilter] = useState('')
  const [typeFilter, setTypeFilter] = useState<ResourceTypeFilter>('all')
  const [showHidden, setShowHidden] = useState(false)
  const [listing, setListing] = useState<RemoteResourceListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<ResourceAttachment[]>(selected)
  const [uploadIntoCurrentDir, setUploadIntoCurrentDir] = useState(false)
  const [uploadingText, setUploadingText] = useState('')
  const [preview, setPreview] = useState<ResourceAttachment | null>(null)
  useBackAction(!!preview, 150, () => setPreview(null))
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    const dev = initialDeviceId || onlineDevices.find(d => d.local)?.deviceId || onlineDevices[0]?.deviceId || ''
    setSelectedDevice(dev)
    setCurrentPath(initialPath?.trim() || '')
    setPathInput(initialPath?.trim() || '')
    setFilter('')
    setTypeFilter('all')
    setDraft(selected)
    setError('')
    setPreview(null)
    setUploadingText('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialDeviceId, initialPath])

  const load = async (targetDev: string, targetPath: string, hidden = showHidden) => {
    setLoading(true)
    setError('')
    try {
      const qs = new URLSearchParams({ includeFiles: '1' })
      if (targetDev) qs.set('deviceId', targetDev)
      if (targetPath.trim()) qs.set('path', targetPath.trim())
      if (hidden) qs.set('showHidden', '1')
      const res = await standaloneFetch<RemoteResourceListing>(
        `federation/fs/list?${qs.toString()}`,
        'GET',
        undefined,
        AbortSignal.timeout(15_000),
      )
      setListing(res)
      setCurrentPath(res.path)
      setPathInput(res.path)
      if (res.error) setError(res.error)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    void load(selectedDevice, currentPath, showHidden)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedDevice, showHidden])

  if (!open) return null

  const crumbs = splitBreadcrumbs(listing?.path ?? currentPath, listing?.platform ?? '')
  const effectivePath = listing?.path || pathInput.trim()
  const q = filter.trim().toLowerCase()
  const folders = (listing?.entries ?? []).filter(e => !q || e.name.toLowerCase().includes(q))
  const files = (listing?.files ?? []).filter(f => {
    if (typeFilter === 'image' && f.kind !== 'image') return false
    if (typeFilter === 'video' && f.kind !== 'video') return false
    if (typeFilter === 'doc' && f.kind !== 'doc' && f.kind !== 'audio' && f.kind !== 'file') return false
    if (q && !f.name.toLowerCase().includes(q)) return false
    return true
  })

  const isSelected = (path: string) => draft.some(x => x.path === path)
  const toAttachment = (file: DeviceFileEntry): ResourceAttachment => ({
    path: file.path,
    name: file.name,
    kind: file.kind,
    size: file.size,
    deviceId: listing?.deviceId || selectedDevice,
    deviceName: listing?.deviceName,
  })
  const toggleFile = (file: DeviceFileEntry) => {
    const att = toAttachment(file)
    if (!multiple) {
      setDraft([att])
      return
    }
    setDraft(prev => {
      if (prev.some(x => x.path === att.path)) return prev.filter(x => x.path !== att.path)
      if (prev.length >= maxSelect) return prev
      return [...prev, att]
    })
  }

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || !fileList.length) return
    const items = Array.from(fileList)
    setError('')
    const added: ResourceAttachment[] = []
    try {
      for (let i = 0; i < items.length; i++) {
        const file = items[i]!
        setUploadingText(zh ? `正在上传 (${i + 1}/${items.length})：${file.name}…` : `Uploading (${i + 1}/${items.length}): ${file.name}…`)
        const saved = await uploadResourceFile(file, {
          deviceId: selectedDevice || listing?.deviceId,
          targetDir: uploadIntoCurrentDir ? effectivePath : undefined,
        })
        added.push(saved)
      }
      setDraft(prev => {
        if (!multiple) return added.slice(-1)
        const next = [...prev]
        for (const item of added) {
          if (!next.some(x => x.path === item.path) && next.length < maxSelect) next.push(item)
        }
        return next
      })
      if (uploadIntoCurrentDir) {
        await load(selectedDevice, effectivePath, showHidden)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setUploadingText('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        className="rf-dialog rf-res-modal"
        title={title || (zh ? `选择节点文件 / 图片 / 视频${listing?.deviceName ? ` · ${listing.deviceName}` : ''}` : `Pick files or media${listing?.deviceName ? ` · ${listing.deviceName}` : ''}`)}
        closeLabel={zh ? '关闭' : 'Close'}
        footer={
          <div className="rf-res-footer">
            <div className="rf-res-footer-selected">
              {draft.length === 0 ? (
                <small>{zh ? '点击文件缩略图选中，或点击上方上传手机/本机资源' : 'Select files or upload from your device'}</small>
              ) : (
                <AttachmentChips
                  attachments={draft}
                  onRemove={path => setDraft(prev => prev.filter(x => x.path !== path))}
                  zh={zh}
                />
              )}
            </div>
            <div className="rf-actions">
              <Button onClick={onClose}>{zh ? '取消' : 'Cancel'}</Button>
              <Button
                variant="primary"
                disabled={draft.length === 0 || Boolean(uploadingText)}
                onClick={() => {
                  onConfirm(draft)
                  onClose()
                }}
              >
                {zh ? `确认添加${draft.length ? ` (${draft.length})` : ''}` : `Attach${draft.length ? ` (${draft.length})` : ''}`}
              </Button>
            </div>
          </div>
        }
      >
        <div className="rf-dir-browser">
          <div className="rf-row" style={{ flexWrap: 'wrap' }}>
            {onlineDevices.length > 1 && (
              <SelectMenu
                ariaLabel={zh ? '资源目标设备' : 'Resource target device'}
                className="rf-dir-device-select"
                value={selectedDevice}
                options={onlineDevices.map(d => ({
                  value: d.deviceId,
                  label: `🖥 ${d.deviceName}${d.local ? (zh ? '（本机）' : ' (Local)') : ''}`,
                }))}
                onChange={nextDev => {
                  setSelectedDevice(nextDev)
                  setCurrentPath('')
                  setPathInput('')
                  setFilter('')
                }}
              />
            )}
            <div className="rf-dir-pathbar">
              <Input
                aria-label={zh ? '资源目录路径' : 'Resource path'}
                value={pathInput}
                placeholder={zh ? '输入路径并回车跳转…' : 'Enter path and press Enter…'}
                onChange={e => setPathInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void load(selectedDevice, pathInput, showHidden)
                  }
                }}
              />
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(selectedDevice, pathInput, showHidden)}>
                {zh ? '跳转' : 'Go'}
              </Button>
            </div>
          </div>

          <div className="rf-res-upload-bar">
            <input
              ref={fileInputRef}
              type="file"
              multiple={multiple}
              accept="image/*,video/*,audio/*,.pdf,.md,.html,.htm,.txt,.json,.log,*/*"
              style={{ display: 'none' }}
              onChange={e => void handleUploadFiles(e.target.files)}
            />
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={Boolean(uploadingText)}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploadingText ? uploadingText : (zh ? '📱 上传本机 / 手机文件' : '📱 Upload from device')}
            </Button>
            <label className="rf-res-upload-target">
              <input
                type="checkbox"
                checked={uploadIntoCurrentDir}
                onChange={e => setUploadIntoCurrentDir(e.target.checked)}
              />
              <span>
                {uploadIntoCurrentDir
                  ? (zh ? '保存到当前目录' : 'Save into current folder')
                  : (zh ? '保存到默认上传目录 (federation-uploads)' : 'Save to federation-uploads')}
              </span>
            </label>
          </div>

          {(!!listing?.roots?.length || !!listing?.quickPaths?.length) && (
            <div className="rf-dir-shortcuts">
              {listing?.roots?.map(r => (
                <button
                  key={`root:${r}`}
                  type="button"
                  className="rf-dir-chip"
                  data-active={effectivePath.toLowerCase() === r.toLowerCase()}
                  onClick={() => void load(selectedDevice, r, showHidden)}
                >
                  💾 {r}
                </button>
              ))}
              {listing?.quickPaths?.map(qPath => (
                <button
                  key={`quick:${qPath.path}`}
                  type="button"
                  className="rf-dir-chip"
                  title={qPath.path}
                  data-active={effectivePath.toLowerCase() === qPath.path.toLowerCase()}
                  onClick={() => void load(selectedDevice, qPath.path, showHidden)}
                >
                  ⚡ {qPath.label}
                </button>
              ))}
            </div>
          )}

          {crumbs.length > 0 && (
            <div className="rf-dir-crumbs" aria-label={zh ? '当前路径层级' : 'Current path'}>
              {crumbs.map((c, idx) => (
                <span key={c.path} className="rf-dir-crumb-item">
                  {idx > 0 && <span className="rf-dir-crumb-sep">/</span>}
                  <button type="button" onClick={() => void load(selectedDevice, c.path, showHidden)}>
                    {c.label}
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="rf-res-filters">
            <div className="rf-sp-pills" role="tablist" aria-label={zh ? '资源类型筛选' : 'Filter by type'}>
              {([
                ['all', zh ? '全部' : 'All'],
                ['image', zh ? '🖼 图片' : '🖼 Images'],
                ['video', zh ? '🎬 视频' : '🎬 Videos'],
                ['doc', zh ? '📄 文档 / 其他' : '📄 Docs / Other'],
              ] as Array<[ResourceTypeFilter, string]>).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  role="tab"
                  aria-selected={typeFilter === val}
                  className="rf-sp-pill"
                  data-active={typeFilter === val ? 'true' : undefined}
                  onClick={() => setTypeFilter(val)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="rf-actions">
              <Button size="sm" variant="outline" disabled={!listing?.parent || loading} onClick={() => listing?.parent && void load(selectedDevice, listing.parent, showHidden)}>
                ↑ {zh ? '上级' : 'Up'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setShowHidden(v => !v)}>
                {showHidden ? (zh ? '隐藏点文件' : 'Hide hidden') : (zh ? '显示隐藏' : 'Hidden')}
              </Button>
              <Button size="sm" icon={<Icon name="refresh" />} disabled={loading} onClick={() => void load(selectedDevice, effectivePath, showHidden)}>
                {zh ? '刷新' : 'Refresh'}
              </Button>
            </div>
          </div>

          <Input
            type="search"
            icon={<Icon name="search" />}
            placeholder={zh ? '搜索当前目录下的文件夹或文件名…' : 'Filter folders and files…'}
            value={filter}
            onChange={e => setFilter(e.target.value)}
          />

          {error && <p role="alert">{error}</p>}

          <div className="rf-res-browser-body">
            {loading && <p className="rf-dir-empty">{zh ? '正在读取节点文件…' : 'Loading files…'}</p>}
            {!loading && folders.length > 0 && (
              <div className="rf-res-folder-strip">
                {folders.map(entry => (
                  <button
                    key={entry.path}
                    type="button"
                    className="rf-res-folder-chip"
                    title={entry.path}
                    onClick={() => {
                      setFilter('')
                      void load(selectedDevice, entry.path, showHidden)
                    }}
                  >
                    <span>{entry.isGitRepo ? '📦' : '📁'}</span>
                    <span>{entry.name}</span>
                  </button>
                ))}
              </div>
            )}
            {!loading && !files.length && !folders.length && (
              <p className="rf-dir-empty">{zh ? '此目录下暂无可显示的资源，可切换文件夹或直接上传本机/手机文件。' : 'No files or folders here.'}</p>
            )}
            {!loading && files.length > 0 && (
              <div className="rf-res-grid" role="listbox" aria-label={zh ? '文件与媒体缩略图' : 'Files and media'}>
                {files.map(file => {
                  const active = isSelected(file.path)
                  const mediaUrl = file.kind === 'image' || file.kind === 'video'
                    ? buildAssetUrl(file.path, undefined, listing?.deviceName)
                    : ''
                  const att = toAttachment(file)
                  return (
                    <div
                      key={file.path}
                      role="option"
                      aria-selected={active}
                      className="rf-res-card"
                      data-selected={active ? 'true' : undefined}
                      tabIndex={0}
                      onClick={() => toggleFile(file)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          toggleFile(file)
                        }
                      }}
                    >
                      <div className="rf-res-thumb">
                        {file.kind === 'image' && mediaUrl ? (
                          <img src={mediaUrl} alt={file.name} loading="lazy" />
                        ) : file.kind === 'video' && mediaUrl ? (
                          <>
                            <VideoThumbnail src={mediaUrl} />
                            <span className="rf-res-video-badge" aria-hidden="true">▶</span>
                          </>
                        ) : (
                          <div className="rf-res-file-icon">
                            <span>{kindIcon(file.kind)}</span>
                            <small>{file.ext || 'FILE'}</small>
                          </div>
                        )}
                        <span className="rf-res-check" aria-hidden="true">{active ? '✓' : ''}</span>
                        {(file.kind === 'image' || file.kind === 'video' || /\.html?$/i.test(file.name)) && (
                          <button
                            type="button"
                            className="rf-res-preview-btn"
                            title={zh ? '预览' : 'Preview'}
                            aria-label={zh ? `预览 ${file.name}` : `Preview ${file.name}`}
                            onClick={e => {
                              e.stopPropagation()
                              if (/\.html?$/i.test(file.name)) openMarkdownViewer(att.path, { sourceNode: att.deviceName })
                              else setPreview(att)
                            }}
                          >
                            <Icon name="expand" size={14} />
                          </button>
                        )}
                      </div>
                      <div className="rf-res-meta">
                        <strong title={file.name}>{file.name}</strong>
                        <small>{[formatFileSize(file.size), file.mtimeMs ? formatSmartTimestamp(new Date(file.mtimeMs).toISOString(), lang) : ''].filter(Boolean).join(' · ')}</small>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            {!loading && !files.length && folders.length > 0 && (
              <p className="rf-dir-empty">{zh ? '当前目录暂无匹配文件，请进入子文件夹或切换筛选条件。' : 'No matching files in this folder.'}</p>
            )}
          </div>
        </div>
      </Modal>
      {preview && typeof document !== 'undefined' && createPortal(
        <div className="dt-md-lightbox" role="dialog" aria-modal="true" aria-label={preview.name} onClick={() => setPreview(null)}>
          <div className="dt-md-lightbox-inner" onClick={e => e.stopPropagation()}>
            {preview.kind === 'video' ? (
              <CustomVideoPlayer src={buildAssetUrl(preview.path, undefined, preview.deviceName)} title={preview.name} filePath={preview.path} />
            ) : (
              <img src={buildAssetUrl(preview.path, undefined, preview.deviceName)} alt={preview.name} />
            )}
            <div className="dt-md-lightbox-bar">
              <span>{preview.name}{preview.deviceName ? ` · ${preview.deviceName}` : ''}</span>
              <button type="button" className="dt-btn dt-btn-sm" onClick={() => setPreview(null)}>{zh ? '关闭' : 'Close'}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

/** Rich Markdown editor for Track sub-goals and Space goals supporting @ session links, cross-node media/file picker, mobile upload, paste/drop, and live preview. */
export function RichGoalEditor({
  value,
  onChange,
  placeholder,
  rows = 3,
  required,
  zh,
  lang,
  sessions,
  devices,
  defaultDeviceId,
  defaultCwd,
  ariaLabel,
}: {
  value: string
  onChange: (next: string) => void
  placeholder?: string
  rows?: number
  required?: boolean
  zh: boolean
  lang: Lang
  sessions: NativeSession[]
  devices?: NativeDeviceInfo[]
  defaultDeviceId?: string
  defaultCwd?: string
  ariaLabel?: string
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [sessionOpen, setSessionOpen] = useState(false)
  const [resourceOpen, setResourceOpen] = useState(false)
  const [previewMode, setPreviewMode] = useState(false)
  const [uploading, setUploading] = useState('')
  const [uploadError, setUploadError] = useState('')

  const insertSnippet = (snippet: string) => {
    const trimmed = snippet.trim()
    if (!trimmed) return
    const el = textareaRef.current
    if (!el || previewMode) {
      onChange(value ? `${value.replace(/\s*$/, '')}\n${trimmed}` : trimmed)
      return
    }
    const start = el.selectionStart ?? value.length
    const end = el.selectionEnd ?? value.length
    const before = value.slice(0, start)
    const after = value.slice(end)
    const prefix = before && !/[\s\n]$/.test(before) ? '\n' : ''
    const suffix = after && !/^[\s\n]/.test(after) ? '\n' : ''
    const next = `${before}${prefix}${trimmed}${suffix}${after}`
    onChange(next)
    const caret = before.length + prefix.length + trimmed.length
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      try { textareaRef.current?.setSelectionRange(caret, caret) } catch {}
    })
  }

  const handleFilesUpload = async (fileList: File[] | FileList | null) => {
    const files = fileList ? Array.from(fileList) : []
    if (!files.length) return
    setUploadError('')
    const snippets: string[] = []
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i]!
        setUploading(zh ? `上传中 ${i + 1}/${files.length}: ${f.name}` : `Uploading ${i + 1}/${files.length}`)
        const saved = await uploadResourceFile(f, { deviceId: defaultDeviceId })
        snippets.push(formatResourceMarkdown(saved))
      }
      insertSnippet(snippets.join('\n'))
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err))
    } finally {
      setUploading('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return (
    <div className="rf-rich-editor">
      <div className="rf-rich-toolbar">
        <Button type="button" size="sm" variant="ghost" onClick={() => setSessionOpen(true)}>
          {zh ? '@ 引用对话' : '@ Ref chat'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setResourceOpen(true)}>
          {zh ? '🖼 节点资源' : '🖼 Node media'}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,video/*,audio/*,.pdf,.md,.html,.htm,.txt,.json,.log,*/*"
          style={{ display: 'none' }}
          onChange={e => void handleFilesUpload(e.target.files)}
        />
        <Button type="button" size="sm" variant="ghost" disabled={Boolean(uploading)} onClick={() => fileInputRef.current?.click()}>
          {uploading ? uploading : (zh ? '📱 上传' : '📱 Upload')}
        </Button>
        <div className="rf-actions">
          <Button type="button" size="sm" variant={previewMode ? 'primary' : 'ghost'} onClick={() => setPreviewMode(v => !v)}>
            {previewMode ? (zh ? '✏️ 编辑' : '✏️ Edit') : (zh ? '👁 预览' : '👁 Preview')}
          </Button>
        </div>
      </div>

      {previewMode ? (
        <div className="rf-rich-preview rf-goal-md">
          {value.trim() ? (
            <MarkdownText text={value} idPrefix="rich-goal-preview" basePath={defaultCwd} />
          ) : (
            <small>{placeholder || (zh ? '暂无内容' : 'Empty')}</small>
          )}
        </div>
      ) : (
        <textarea
          ref={textareaRef}
          aria-label={ariaLabel}
          rows={rows}
          required={required}
          placeholder={placeholder}
          value={value}
          onChange={e => onChange(e.target.value)}
          onPaste={e => {
            const files = Array.from(e.clipboardData?.files ?? [])
            if (files.length > 0) {
              e.preventDefault()
              void handleFilesUpload(files)
            }
          }}
          onDragOver={e => {
            if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
          }}
          onDrop={e => {
            const files = Array.from(e.dataTransfer?.files ?? [])
            if (files.length > 0) {
              e.preventDefault()
              void handleFilesUpload(files)
            }
          }}
        />
      )}

      {uploadError && <small role="alert" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{uploadError}</small>}

      <SessionPickerModal
        mode="multi"
        open={sessionOpen}
        onClose={() => setSessionOpen(false)}
        sessions={sessions}
        devices={devices}
        values={[]}
        maxSelect={8}
        title={zh ? '插入参考对话链接' : 'Insert conversation links'}
        zh={zh}
        lang={lang}
        onConfirm={refs => {
          const lines = refs
            .map(ref => sessions.find(s => s.id === ref || s.aliases?.includes(ref)))
            .filter((s): s is NativeSession => Boolean(s))
            .map(formatSessionRefMarkdown)
          if (lines.length) insertSnippet(lines.join('\n'))
        }}
      />

      <ResourcePickerModal
        open={resourceOpen}
        onClose={() => setResourceOpen(false)}
        zh={zh}
        lang={lang}
        devices={devices}
        initialDeviceId={defaultDeviceId}
        initialPath={defaultCwd}
        multiple
        title={zh ? '从任意节点选择图片 / 视频 / 文件' : 'Pick image, video or file from any node'}
        onConfirm={items => {
          if (items.length) insertSnippet(items.map(formatResourceMarkdown).join('\n'))
        }}
      />
    </div>
  )
}
