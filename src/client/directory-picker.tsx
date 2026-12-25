/** Cross-machine Web GUI directory browser modal & input for selecting local or remote device working directories. */
import { useEffect, useState } from 'react'
import type { DirectoryListing } from '../app/federation-fs.ts'
import type { NativeDeviceInfo } from '../app/federation-types.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { standaloneFetch } from './standalone-api.ts'

interface RemoteDirectoryListing extends DirectoryListing {
  deviceId: string
  deviceName: string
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

export function DirectoryPickerModal({
  open,
  zh,
  initialPath,
  deviceId,
  devices,
  onSelect,
  onClose,
}: {
  open: boolean
  zh: boolean
  initialPath?: string
  deviceId?: string
  devices?: NativeDeviceInfo[]
  onSelect: (path: string, deviceId: string) => void
  onClose: () => void
}) {
  const onlineDevices = (devices ?? []).filter(d => d.online)
  const [selectedDevice, setSelectedDevice] = useState(deviceId || onlineDevices.find(d => d.local)?.deviceId || onlineDevices[0]?.deviceId || '')
  const [currentPath, setCurrentPath] = useState(initialPath?.trim() || '')
  const [pathInput, setPathInput] = useState(initialPath?.trim() || '')
  const [filter, setFilter] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [listing, setListing] = useState<RemoteDirectoryListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [busyMkdir, setBusyMkdir] = useState(false)

  useEffect(() => {
    if (!open) return
    const dev = deviceId || onlineDevices.find(d => d.local)?.deviceId || onlineDevices[0]?.deviceId || ''
    setSelectedDevice(dev)
    setCurrentPath(initialPath?.trim() || '')
    setPathInput(initialPath?.trim() || '')
    setFilter('')
    setCreatingFolder(false)
    setNewFolderName('')
  }, [open, deviceId, initialPath])

  const load = async (targetDev: string, targetPath: string, hidden = showHidden) => {
    setLoading(true)
    setError('')
    try {
      const qs = new URLSearchParams()
      if (targetDev) qs.set('deviceId', targetDev)
      if (targetPath.trim()) qs.set('path', targetPath.trim())
      if (hidden) qs.set('showHidden', '1')
      const res = await standaloneFetch<RemoteDirectoryListing>(`federation/fs/list?${qs.toString()}`, 'GET', undefined, AbortSignal.timeout(15000))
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
  const entries = (listing?.entries ?? []).filter(e =>
    !filter.trim() || e.name.toLowerCase().includes(filter.trim().toLowerCase()),
  )
  const effectivePath = listing?.path || pathInput.trim()

  const handleCreateFolder = async () => {
    const name = newFolderName.trim()
    if (!name || !effectivePath || busyMkdir) return
    setBusyMkdir(true)
    setError('')
    try {
      const res = await standaloneFetch<{ path: string; deviceId: string }>('federation/fs/mkdir', 'POST', {
        ...(selectedDevice ? { deviceId: selectedDevice } : {}),
        parent: effectivePath,
        name,
      }, AbortSignal.timeout(15000))
      setNewFolderName('')
      setCreatingFolder(false)
      await load(selectedDevice, res.path, showHidden)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyMkdir(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      className="rf-dialog rf-dir-modal"
      title={zh ? `选择工作目录${listing?.deviceName ? ` · ${listing.deviceName}` : ''}` : `Browse directory${listing?.deviceName ? ` · ${listing.deviceName}` : ''}`}
      closeLabel={zh ? '关闭' : 'Close'}
      footer={
        <div className="rf-row" style={{ width: '100%' }}>
          <small style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
            {effectivePath || (zh ? '未选择路径' : 'No path selected')}
          </small>
          <div className="rf-actions">
            <Button onClick={onClose}>{zh ? '取消' : 'Cancel'}</Button>
            <Button
              variant="primary"
              disabled={!effectivePath || loading}
              onClick={() => {
                onSelect(effectivePath, listing?.deviceId || selectedDevice)
                onClose()
              }}
            >
              {zh ? '选择此目录' : 'Select folder'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="rf-dir-browser">
        <div className="rf-row" style={{ flexWrap: 'wrap' }}>
          {onlineDevices.length > 1 && (
            <select
              aria-label={zh ? '目标设备' : 'Target device'}
              className="rf-dir-device-select"
              value={selectedDevice}
              onChange={e => {
                const nextDev = e.target.value
                setSelectedDevice(nextDev)
                setCurrentPath('')
                setPathInput('')
                setFilter('')
              }}
            >
              {onlineDevices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>
                  🖥 {d.deviceName}{d.local ? (zh ? '（本机）' : ' (Local)') : ''}
                </option>
              ))}
            </select>
          )}
          <div className="rf-dir-pathbar">
            <Input
              aria-label={zh ? '目录路径' : 'Directory path'}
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
            {listing?.quickPaths?.map(q => (
              <button
                key={`quick:${q.path}`}
                type="button"
                className="rf-dir-chip"
                title={q.path}
                data-active={effectivePath.toLowerCase() === q.path.toLowerCase()}
                onClick={() => void load(selectedDevice, q.path, showHidden)}
              >
                ⚡ {q.label}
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

        <div className="rf-dir-toolbar">
          <Button
            size="sm"
            variant="outline"
            disabled={!listing?.parent || loading}
            onClick={() => listing?.parent && void load(selectedDevice, listing.parent, showHidden)}
          >
            ↑ {zh ? '上级目录' : 'Up'}
          </Button>
          <div className="rf-actions">
            <Button size="sm" variant="outline" onClick={() => setCreatingFolder(v => !v)}>
              {zh ? '+ 新建文件夹' : '+ New folder'}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setShowHidden(v => !v)}>
              {showHidden ? (zh ? '隐藏点目录' : 'Hide hidden') : (zh ? '显示隐藏' : 'Show hidden')}
            </Button>
            <Button size="sm" icon={<Icon name="refresh" />} disabled={loading} onClick={() => void load(selectedDevice, effectivePath, showHidden)}>
              {zh ? '刷新' : 'Refresh'}
            </Button>
          </div>
        </div>

        {creatingFolder && (
          <div className="rf-row rf-dir-mkdir">
            <Input
              placeholder={zh ? '输入新文件夹名称…' : 'New folder name…'}
              value={newFolderName}
              onChange={e => setNewFolderName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleCreateFolder()
                }
              }}
            />
            <Button size="sm" variant="primary" disabled={!newFolderName.trim() || busyMkdir} onClick={() => void handleCreateFolder()}>
              {zh ? '创建' : 'Create'}
            </Button>
          </div>
        )}

        <Input
          type="search"
          icon={<Icon name="search" />}
          placeholder={zh ? '过滤当前目录下的文件夹…' : 'Filter folders in current directory…'}
          value={filter}
          onChange={e => setFilter(e.target.value)}
        />

        {error && <p role="alert">{error}</p>}

        <div className="rf-dir-list" role="listbox" aria-label={zh ? '文件夹列表' : 'Folders'}>
          {loading && <p className="rf-dir-empty">{zh ? '正在读取目录…' : 'Loading directory…'}</p>}
          {!loading && !entries.length && (
            <p className="rf-dir-empty">
              {filter.trim() ? (zh ? '没有匹配的子文件夹' : 'No matching folders') : (zh ? '此目录下暂无子文件夹，可直接点击下方「选择此目录」' : 'No subfolders here. Click "Select folder" to use this directory.')}
            </p>
          )}
          {!loading && entries.map(entry => (
            <button
              key={entry.path}
              type="button"
              className="rf-dir-row"
              title={entry.path}
              onClick={() => {
                setFilter('')
                void load(selectedDevice, entry.path, showHidden)
              }}
            >
              <span className="rf-dir-icon">{entry.isGitRepo ? '📦' : '📁'}</span>
              <span className="rf-dir-name">{entry.name}</span>
              {entry.isGitRepo && <span className="rf-badge" data-rt="codex">git</span>}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  )
}

export function DirectoryInput({
  value,
  onChange,
  placeholder,
  zh,
  deviceId,
  devices,
  onDeviceChange,
}: {
  value: string
  onChange: (next: string) => void
  placeholder?: string
  zh: boolean
  deviceId?: string
  devices?: NativeDeviceInfo[]
  onDeviceChange?: (deviceId: string) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="rf-dir-input-row">
        <Input value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
          📁 {zh ? '浏览…' : 'Browse…'}
        </Button>
      </div>
      <DirectoryPickerModal
        open={open}
        zh={zh}
        initialPath={value}
        deviceId={deviceId}
        devices={devices}
        onSelect={(picked, pickedDev) => {
          onChange(picked)
          if (pickedDev && onDeviceChange) onDeviceChange(pickedDev)
        }}
        onClose={() => setOpen(false)}
      />
    </>
  )
}
