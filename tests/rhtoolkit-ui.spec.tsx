// @vitest-environment jsdom
/** RHToolkit Cloud Media Library thumbnails, RHVideo-style fullscreen player, and backup folder history UI tests. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RHToolkitSlotView } from '../src/client/ui-slots.tsx'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}

const SAMPLE_STATE = {
  hostedLocally: false,
  nodeHost: 'cloud-node',
  rootDir: '/srv/toolkit',
  diskFreeGb: 42.5,
  diskTotalGb: 100,
  memFreeMb: 1200,
  memTotalMb: 4096,
  toolsAvailable: { bbdown: true, ytdlp: true, sevenZip: true },
  downloadTask: { running: false, progress: 0, command: '', error: null, outputTail: '', recentFiles: [] },
  backupTask: { running: false, progress: 0, currentFolder: null, filename: null, sizeMb: null, error: null },
  folders: [
    {
      folder: '(根目录 Root)',
      fileCount: 2,
      totalSizeMb: 12.5,
      files: [
        {
          name: '第一支视频.mp4',
          relativePath: '第一支视频.mp4',
          sizeBytes: 8_000_000,
          sizeMb: 7.63,
          modifiedAt: '2026-11-22T10:00:00.000Z',
          isMedia: true,
          isVideo: true,
          folder: '(根目录 Root)',
        },
        {
          name: '第二支视频.mp4',
          relativePath: '第二支视频.mp4',
          sizeBytes: 5_100_000,
          sizeMb: 4.86,
          modifiedAt: '2026-11-22T09:00:00.000Z',
          isMedia: true,
          isVideo: true,
          folder: '(根目录 Root)',
        },
      ],
    },
  ],
  totalDownloadFiles: 2,
  totalDownloadSizeMb: 12.5,
  backups: [
    {
      filename: 'data_20261122.7z',
      sizeBytes: 10_485_760,
      sizeMb: 10,
      createdAt: '2026-11-22T08:00:00.000Z',
    },
  ],
  folderHistory: [
    {
      path: '/srv/workspace/data',
      name: 'data',
      lastUsed: '2026-11-22T08:00:00.000Z',
      count: 3,
    },
    {
      path: '/srv/workspace/archive',
      name: 'archive',
      lastUsed: '2026-11-20T06:00:00.000Z',
      count: 1,
    },
  ],
  recentHistory: [],
  activeZipJob: null,
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 15))
  })
}

describe('RHToolkitSlotView media thumbnails, fullscreen player, and backup history', () => {
  let host: HTMLDivElement
  let root: Root
  const calls: { url: string; method: string; body?: unknown }[] = []

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    calls.length = 0
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve())
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        calls.push({ url, method, body })
        if (url.includes('rhtoolkit/state')) {
          return new Response(JSON.stringify(SAMPLE_STATE), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('rhtoolkit/backup-history-delete')) {
          return new Response(JSON.stringify({ ok: true, message: '已移除历史记录' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.includes('rhtoolkit/backup')) {
          return new Response(JSON.stringify({ ok: true, message: '已启动 7z 压缩备份' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    document.body.style.overflow = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders first-frame thumbnails and opens a fullscreen portal player with navigation and controls', async () => {
    await act(async () => {
      root.render(<RHToolkitSlotView lang="zh" />)
    })
    await flushUi()

    // Switch to Library sub-tab
    const libraryBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('媒体库点播'))
    expect(libraryBtn).toBeTruthy()
    await act(async () => {
      libraryBtn!.click()
    })

    // First-frame thumbnail images point to rhtoolkit/thumb with cache-busting version param
    const thumbs = [...host.querySelectorAll<HTMLImageElement>('img.dt-tk-thumb-img')]
    expect(thumbs).toHaveLength(2)
    expect(thumbs[0]!.getAttribute('src')).toContain('/orchestrator/standalone/rhtoolkit/thumb?path=')
    expect(thumbs[0]!.getAttribute('src')).toContain('&v=')

    // Clicking the thumbnail mounts the fullscreen overlay in document.body
    const firstThumbBtn = host.querySelector<HTMLButtonElement>('button.dt-tk-thumb-wrap')
    expect(firstThumbBtn).toBeTruthy()
    await act(async () => {
      firstThumbBtn!.click()
    })

    const viewer = document.body.querySelector('.dt-tk-viewer')
    expect(viewer).toBeTruthy()
    expect(document.body.style.overflow).toBe('hidden')
    const video = viewer!.querySelector<HTMLVideoElement>('video.dt-tk-viewer-video')
    expect(video).toBeTruthy()
    expect(video!.getAttribute('poster')).toContain('/orchestrator/standalone/rhtoolkit/thumb?path=')
    expect(video!.getAttribute('src')).toContain('/orchestrator/standalone/rhtoolkit/stream?kind=download&path=')
    expect(viewer!.querySelector('.dt-tk-viewer-counter')?.textContent).toBe('1 / 2')

    // Next video navigation updates active video
    const nextBtn = viewer!.querySelector<HTMLButtonElement>('.dt-tk-viewer-nav-next')
    await act(async () => {
      nextBtn!.click()
    })
    expect(document.body.querySelector('.dt-tk-viewer-counter')?.textContent).toBe('2 / 2')
    expect(document.body.querySelector('.dt-tk-viewer-title')?.textContent).toContain('第二支视频.mp4')

    // Speed & loop & rotate toggles work
    const speedBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dt-tk-viewer-btn')].find(b => b.textContent === '1x')
    expect(speedBtn).toBeTruthy()
    await act(async () => {
      speedBtn!.click()
    })
    expect(speedBtn!.textContent).toBe('1.25x')

    const rotateBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.dt-tk-viewer-btn')].find(b => b.textContent === '↻')
    expect(rotateBtn).toBeTruthy()
    await act(async () => {
      rotateBtn!.click()
    })
    expect(document.body.querySelector('video.dt-tk-viewer-video')?.classList.contains('is-rotated')).toBe(true)

    // Escape closes the fullscreen overlay and restores body scroll
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('.dt-tk-viewer')).toBeNull()
    expect(document.body.style.overflow).toBe('')
  })

  it('defaults the backup folder input to the most recent history path and lets users pick, run, or remove history items', async () => {
    await act(async () => {
      root.render(<RHToolkitSlotView lang="zh" />)
    })
    await flushUi()

    const backupBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('7z 目录备份'))
    expect(backupBtn).toBeTruthy()
    await act(async () => {
      backupBtn!.click()
    })

    // Defaults source folder input to most recent history entry
    const inputs = [...host.querySelectorAll<HTMLInputElement>('input')]
    expect(inputs[0]!.value).toBe('/srv/workspace/data')

    // Shows both historical directories
    const historyItems = [...host.querySelectorAll('.dt-tk-history-item')]
    expect(historyItems).toHaveLength(2)

    // Clicking the second history entry updates the input
    const secondSelectBtn = historyItems[1]!.querySelector<HTMLButtonElement>('.dt-tk-history-select')
    expect(secondSelectBtn).toBeTruthy()
    await act(async () => {
      secondSelectBtn!.click()
    })
    expect(inputs[0]!.value).toBe('/srv/workspace/archive')

    // Clicking "▶ 立即备份" on the second item posts to rhtoolkit/backup
    const quickBackupBtn = [...historyItems[1]!.querySelectorAll<HTMLButtonElement>('button')].find(b =>
      b.textContent?.includes('立即备份'),
    )
    expect(quickBackupBtn).toBeTruthy()
    await act(async () => {
      quickBackupBtn!.click()
    })
    await flushUi()
    expect(calls.some(c => c.url.includes('rhtoolkit/backup') && (c.body as { sourceFolder?: string })?.sourceFolder === '/srv/workspace/archive')).toBe(true)

    // Clicking "移除" calls rhtoolkit/backup-history-delete
    const removeBtn = [...historyItems[1]!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '移除')
    expect(removeBtn).toBeTruthy()
    await act(async () => {
      removeBtn!.click()
    })
    await flushUi()
    expect(calls.some(c => c.url.includes('rhtoolkit/backup-history-delete') && (c.body as { path?: string })?.path === '/srv/workspace/archive')).toBe(true)
  })
})
