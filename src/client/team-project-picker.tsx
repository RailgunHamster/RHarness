import { useEffect, useId, useState } from 'react'
import type { ProjectDirectoryPage } from '../app/bridge-repository.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { standaloneFetch } from './standalone-api.ts'

type Location = { path?: string; locations?: boolean }

function ProjectDirectoryPicker({ initial, zh, select, close }: {
  initial: string; zh: boolean; select: (path: string) => void; close: () => void
}) {
  const [location, setLocation] = useState<Location>({ path: initial.trim() || undefined })
  const [page, setPage] = useState<ProjectDirectoryPage & { node: string }>()
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(100)
  useEffect(() => {
    const abort = new AbortController()
    const query = new URLSearchParams()
    if (location.path) query.set('path', location.path)
    if (location.locations) query.set('locations', '1')
    standaloneFetch<ProjectDirectoryPage & { node: string }>('bridge/directories?' + query, 'GET', undefined, abort.signal)
      .then(result => { if (!abort.signal.aborted) setPage(result) })
      .catch(err => { if (!abort.signal.aborted) setError(String(err)) })
    return () => abort.abort()
  }, [location])

  function browse(next: Location) {
    setPage(undefined)
    setError('')
    setFilter('')
    setLimit(100)
    setLocation(next)
  }
  const folders = page?.folders.filter(f => f.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase())) ?? []
  return <Modal open title={zh ? '选择项目文件夹' : 'Choose project folder'} closeLabel={zh ? '关闭' : 'Close'}
    onClose={close} className="tw-picker" footer={<>
      <Button variant="outline" onClick={close}>{zh ? '取消' : 'Cancel'}</Button>
      <Button variant="primary" disabled={!page?.repository} onClick={() => { if (page?.repository) select(page.repository) }}>
        {zh ? '选择此仓库' : 'Select this repository'}
      </Button>
    </>}>
    <div className="tw-picker-nav">
      <Button size="sm" variant="outline" disabled={!!location.locations && !error} onClick={() => browse({ locations: true })}>
        {zh ? '位置' : 'Locations'}
      </Button>
      <Button size="sm" icon={<Icon name="chevron-up" />} disabled={!page?.path && !error}
        onClick={() => browse(error ? {} : page?.parent ? { path: page.parent } : { locations: true })}>
        {error ? (zh ? '返回项目位置' : 'Back to projects') : (zh ? '上一级' : 'Up one level')}
      </Button>
      {page && <small>{zh ? '节点 · ' : 'Node · '}{page.node}</small>}
    </div>
    <div className="tw-picker-path">{page?.path ?? location.path ?? (location.locations ? (zh ? '位置' : 'Locations') : '')}</div>
    {page && page.folders.length > 12 && <Input type="search" icon={<Icon name="search" />} value={filter}
      aria-label={zh ? '筛选文件夹' : 'Filter folders'} placeholder={zh ? '筛选文件夹' : 'Filter folders'}
      onChange={e => { setFilter(e.target.value); setLimit(100) }} />}
    {error ? <div role="alert" className="tw-picker-error">{error} <Button size="sm" onClick={() => browse(location)}>
      {zh ? '重试' : 'Retry'}</Button></div> : !page ? <p role="status">{zh ? '正在读取目录…' : 'Loading folders…'}</p> :
      <>
        <div className="tw-picker-list" aria-label={zh ? '文件夹' : 'Folders'} role="group">
          {folders.slice(0, limit).map(f => <button type="button" key={f.path} onClick={() => browse({ path: f.path })}>
            <Icon name="folder" size={17} /><span>{f.name}</span><Icon name="chevron-right" size={14} />
          </button>)}
          {!folders.length && <p>{filter ? (zh ? '没有匹配的文件夹' : 'No matching folders') : (zh ? '没有子文件夹' : 'No subfolders')}</p>}
          {folders.length > limit && <Button size="sm" onClick={() => setLimit(n => n + 100)}>{zh ? '显示更多' : 'Show more'}</Button>}
        </div>
        {page.path && !page.repository && <p className="tw-muted" role="status">{page.hasGitMarker
          ? (zh ? 'Git 无法读取此仓库的当前提交。' : 'Git could not read the current commit of this repository.')
          : (zh ? '请打开 Git 项目的根目录。' : 'Open the root folder of a Git project.')}</p>}
      </>}
  </Modal>
}

export function TeamProjectField({ path, onChange, zh, disabled }: {
  path: string; onChange: (value: string) => void; zh: boolean; disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const inputId = useId()
  return <div className="tw-project-field">
    <label htmlFor={inputId}>{zh ? '项目 Git 根目录' : 'Project Git directory'}</label>
    <div className="tw-project-path">
      <Input id={inputId} value={path} onChange={e => onChange(e.target.value)} spellCheck={false} disabled={disabled}
        placeholder={zh ? '选择文件夹或输入绝对路径' : 'Choose a folder or enter an absolute path'} />
      <Button variant="outline" disabled={disabled} icon={<Icon name="folder" />} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {zh ? '选择文件夹' : 'Choose folder'}
      </Button>
    </div>
    {open && <ProjectDirectoryPicker initial={path} zh={zh} close={() => setOpen(false)}
      select={value => { onChange(value); setOpen(false) }} />}
  </div>
}
