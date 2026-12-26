import { usePlaybackVisibility } from './video-visibility.ts'
/**
 * Themed custom HTML5 video player for Markdown media in RHarness.
 * Replaces inconsistent browser-native `<video controls>` with direct, first-class controls
 * (global default volume, direct speed switcher, loop toggle, one-click download, PiP, fullscreen)
 * styled with RHarness design tokens.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

export const VIDEO_PREFS_STORAGE_KEY = 'rharness:video-prefs-v1'
const VIDEO_PREFS_EVENT = 'rharness:video-prefs-change'
export const VIDEO_SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const

export interface VideoPlayerPrefs {
  volume: number
  muted: boolean
  playbackRate: number
  loop: boolean
}

const DEFAULT_VIDEO_PREFS: VideoPlayerPrefs = {
  volume: 0.35,
  muted: false,
  playbackRate: 1,
  loop: false,
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

export function readVideoPrefs(): VideoPlayerPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_VIDEO_PREFS }
  try {
    const raw = window.localStorage.getItem(VIDEO_PREFS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_VIDEO_PREFS }
    const parsed = JSON.parse(raw) as Partial<VideoPlayerPrefs>
    const volume = typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
      ? clamp(parsed.volume, 0, 1)
      : DEFAULT_VIDEO_PREFS.volume
    const playbackRate = typeof parsed.playbackRate === 'number' && Number.isFinite(parsed.playbackRate)
      ? clamp(parsed.playbackRate, 0.25, 4)
      : DEFAULT_VIDEO_PREFS.playbackRate
    return {
      volume,
      muted: Boolean(parsed.muted),
      playbackRate,
      loop: Boolean(parsed.loop),
    }
  } catch {
    return { ...DEFAULT_VIDEO_PREFS }
  }
}

export function writeVideoPrefs(patch: Partial<VideoPlayerPrefs>): VideoPlayerPrefs {
  const next: VideoPlayerPrefs = { ...readVideoPrefs(), ...patch }
  next.volume = clamp(Number.isFinite(next.volume) ? next.volume : DEFAULT_VIDEO_PREFS.volume, 0, 1)
  next.playbackRate = clamp(Number.isFinite(next.playbackRate) ? next.playbackRate : 1, 0.25, 4)
  if (typeof window !== 'undefined') {
    try { window.localStorage.setItem(VIDEO_PREFS_STORAGE_KEY, JSON.stringify(next)) } catch {}
    window.dispatchEvent(new CustomEvent<VideoPlayerPrefs>(VIDEO_PREFS_EVENT, { detail: next }))
  }
  return next
}

export function formatVideoTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}

function formatRate(rate: number): string {
  return `${Number.isInteger(rate) ? rate : Number(rate.toFixed(2))}×`
}

function downloadFileName(src: string, title: string): string {
  const trimmed = title.trim()
  if (trimmed && /\.[a-z0-9]{2,5}$/i.test(trimmed)) return trimmed
  try {
    const u = new URL(src, 'http://localhost')
    const pathParam = u.searchParams.get('path')
    const base = (pathParam || u.pathname).replaceAll('\\', '/').split('/').at(-1)
    if (base) return base
  } catch {}
  return trimmed ? `${trimmed}.mp4` : 'video.mp4'
}

function PlayerSvg({ path, size = 15 }: { path: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

// A long chat or file grid can contain hundreds of videos. Let the browser
// discover metadata near the viewport, and never reset a player on scroll.
function useVideoVisibility() {
  const ref = useRef<HTMLVideoElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (visible || !ref.current) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        setVisible(true)
      }
    }, { rootMargin: '200px 0px' })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [visible])
  return { ref, visible }
}

export function VideoThumbnail({ src }: { src: string }) {
  const { ref, visible } = useVideoVisibility()
  return <video ref={ref} src={visible ? src : undefined} preload="metadata" muted playsInline />
}

export function CustomVideoPlayer({
  src,
  title,
  filePath,
}: {
  src: string
  title: string
  filePath?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const { ref: videoRef, visible } = useVideoVisibility()
  usePlaybackVisibility(visible ? videoRef : undefined)
  const dragPointer = useRef<number | null>(null)
  const scrubRef = useRef<HTMLDivElement>(null)
  const speedWrapRef = useRef<HTMLDivElement>(null)

  const [prefs, setPrefs] = useState<VideoPlayerPrefs>(() => readVideoPrefs())
  const [playing, setPlaying] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [ended, setEnded] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedEnd, setBufferedEnd] = useState(0)
  const [aspectRatio, setAspectRatio] = useState<number | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [speedOpen, setSpeedOpen] = useState(false)
  const [hoverFrac, setHoverFrac] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)

  const syncVideoElement = useCallback((p: VideoPlayerPrefs) => {
    const v = videoRef.current
    if (!v) return
    try {
      if (Math.abs(v.volume - p.volume) > 0.005) v.volume = p.volume
      if (v.muted !== p.muted) v.muted = p.muted
      if (Math.abs(v.playbackRate - p.playbackRate) > 0.005) v.playbackRate = p.playbackRate
      if (v.loop !== p.loop) v.loop = p.loop
    } catch {}
  }, [])

  // Subscribe to global preference updates across all players & tabs
  useEffect(() => {
    syncVideoElement(prefs)
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<VideoPlayerPrefs>).detail
      if (!detail) return
      setPrefs(detail)
      syncVideoElement(detail)
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key !== VIDEO_PREFS_STORAGE_KEY) return
      const next = readVideoPrefs()
      setPrefs(next)
      syncVideoElement(next)
    }
    window.addEventListener(VIDEO_PREFS_EVENT, onCustom)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(VIDEO_PREFS_EVENT, onCustom)
      window.removeEventListener('storage', onStorage)
    }
  }, [prefs, syncVideoElement])

  useEffect(() => {
    const onFs = () => {
      setFullscreen(document.fullscreenElement === rootRef.current)
    }
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  useEffect(() => {
    if (!speedOpen) return
    const dismiss = (e: globalThis.PointerEvent) => {
      if (!speedWrapRef.current?.contains(e.target as Node)) setSpeedOpen(false)
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setSpeedOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [speedOpen])

  const updatePrefs = (patch: Partial<VideoPlayerPrefs>) => {
    const next = writeVideoPrefs(patch)
    setPrefs(next)
    syncVideoElement(next)
  }

  const togglePlay = () => {
    const v = videoRef.current
    if (!v) return
    setErrorMsg('')
    if (v.paused || v.ended) {
      syncVideoElement(prefs)
      void v.play().catch(err => {
        setErrorMsg(err instanceof Error ? err.message : '播放失败')
      })
    } else {
      v.pause()
    }
  }

  const seekToFraction = (frac: number) => {
    const v = videoRef.current
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return
    const target = clamp(frac, 0, 1) * v.duration
    v.currentTime = target
    setCurrentTime(target)
  }

  const fracFromClientX = (clientX: number): number => {
    const bar = scrubRef.current
    if (!bar) return 0
    const rect = bar.getBoundingClientRect()
    if (rect.width <= 0) return 0
    return clamp((clientX - rect.left) / rect.width, 0, 1)
  }

  const onScrubPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (dragPointer.current !== null) return
    dragPointer.current = e.pointerId
    e.currentTarget.setPointerCapture?.(e.pointerId)
    setDragging(true)
    setHoverFrac(fracFromClientX(e.clientX))
  }

  const onScrubPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragPointer.current === null || dragPointer.current === e.pointerId) setHoverFrac(fracFromClientX(e.clientX))
  }

  const onScrubPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (dragPointer.current !== e.pointerId) return
    dragPointer.current = null
    // A currentTime assignment can initiate a remote Range request. Only commit
    // the final position, never the intermediate pointer positions.
    if (e.type === 'pointerup') seekToFraction(fracFromClientX(e.clientX))
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    setDragging(false)
    setHoverFrac(null)
  }

  const toggleFullscreen = async () => {
    const host = rootRef.current
    if (!host) return
    try {
      if (document.fullscreenElement === host) {
        await document.exitFullscreen()
      } else if (host.requestFullscreen) {
        await host.requestFullscreen()
      }
    } catch {}
  }

  const togglePip = async () => {
    const v = videoRef.current
    if (!v || typeof document === 'undefined') return
    try {
      if (document.pictureInPictureElement === v) {
        await document.exitPictureInPicture()
      } else if ('requestPictureInPicture' in v && typeof v.requestPictureInPicture === 'function') {
        await v.requestPictureInPicture()
      }
    } catch {}
  }

  const stepSpeed = (dir: 1 | -1) => {
    const idx = VIDEO_SPEED_OPTIONS.findIndex(r => Math.abs(r - prefs.playbackRate) < 0.01)
    const cur = idx >= 0 ? idx : 2
    const next = VIDEO_SPEED_OPTIONS[clamp(cur + dir, 0, VIDEO_SPEED_OPTIONS.length - 1)]!
    updatePrefs({ playbackRate: next })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    const v = videoRef.current
    if (!v) return
    if (e.key === ' ' || e.key.toLowerCase() === 'k') {
      e.preventDefault()
      togglePlay()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      v.currentTime = Math.max(0, v.currentTime - 5)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      v.currentTime = Math.min(v.duration || v.currentTime + 5, v.currentTime + 5)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      updatePrefs({ volume: clamp(Math.round((prefs.volume + 0.1) * 100) / 100, 0, 1), muted: false })
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      updatePrefs({ volume: clamp(Math.round((prefs.volume - 0.1) * 100) / 100, 0, 1) })
    } else if (e.key.toLowerCase() === 'm') {
      e.preventDefault()
      updatePrefs({ muted: !prefs.muted })
    } else if (e.key.toLowerCase() === 'f') {
      e.preventDefault()
      void toggleFullscreen()
    } else if (e.key === '>' || e.key === '.') {
      e.preventDefault()
      stepSpeed(1)
    } else if (e.key === '<' || e.key === ',') {
      e.preventDefault()
      stepSpeed(-1)
    }
  }

  const shownTime = dragging && hoverFrac !== null ? hoverFrac * duration : currentTime
  const progressPct = duration > 0 ? clamp((shownTime / duration) * 100, 0, 100) : 0
  const bufferedPct = duration > 0 ? clamp((bufferedEnd / duration) * 100, 0, 100) : 0
  const effectiveVolume = prefs.muted ? 0 : prefs.volume
  const volumePct = Math.round(effectiveVolume * 100)
  const canPip = typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled)
  const dlName = downloadFileName(src, title)

  return (
    <div
      ref={rootRef}
      className="dt-vp"
      data-playing={playing ? 'true' : 'false'}
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-ctx-file-path={filePath || src}
      tabIndex={0}
      role="region"
      aria-label={`视频播放器：${title}`}
      onKeyDown={onKeyDown}
    >
      <div
        className="dt-vp-stage"
        style={!fullscreen && aspectRatio ? { aspectRatio: `${aspectRatio}` } : undefined}
        onClick={togglePlay}
        onDoubleClick={() => void toggleFullscreen()}
      >
        <video
          ref={videoRef}
          className="dt-vp-video"
          src={src}
          playsInline
          preload={playing ? 'auto' : visible ? 'metadata' : 'none'}
          loop={prefs.loop}
          onLoadedMetadata={e => {
            const v = e.currentTarget
            setDuration(Number.isFinite(v.duration) ? v.duration : 0)
            if (v.videoWidth > 0 && v.videoHeight > 0) {
              setAspectRatio(clamp(v.videoWidth / v.videoHeight, 0.5, 2.6))
            }
            syncVideoElement(prefs)
          }}
          onDurationChange={e => {
            const d = e.currentTarget.duration
            if (Number.isFinite(d)) setDuration(d)
          }}
          onTimeUpdate={e => {
            const v = e.currentTarget
            setCurrentTime(v.currentTime)
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1))
            }
          }}
          onProgress={e => {
            const v = e.currentTarget
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1))
            }
          }}
          onPlay={() => { setPlaying(true); setEnded(false); setErrorMsg(''); syncVideoElement(prefs) }}
          onPause={() => { setPlaying(false); setBuffering(false) }}
          onEnded={() => { setPlaying(false); setEnded(true); setBuffering(false) }}
          onWaiting={e => setBuffering(!e.currentTarget.paused)}
          onCanPlay={() => setBuffering(false)}
          onPlaying={() => setBuffering(false)}
          onError={() => {
            setPlaying(false)
            setBuffering(false)
            setErrorMsg('视频加载失败或浏览器不支持该编码')
          }}
        />
        {!playing && !errorMsg && (
          <button
            type="button"
            className="dt-vp-center-play"
            aria-label={ended ? '重新播放' : '播放视频'}
            onClick={e => { e.stopPropagation(); togglePlay() }}
          >
            {ended ? (
              <PlayerSvg size={22} path="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5" />
            ) : (
              <svg width={22} height={22} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.86-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z" />
              </svg>
            )}
          </button>
        )}
        {buffering && playing && <span className="dt-vp-status-pill">缓冲中…</span>}
        {errorMsg && (
          <div className="dt-vp-error" onClick={e => e.stopPropagation()}>
            <span>{errorMsg}</span>
            <a className="dt-vp-error-link" href={src} target="_blank" rel="noopener noreferrer">直接打开原视频 ↗</a>
          </div>
        )}
      </div>

      <div className="dt-vp-chrome" onClick={e => e.stopPropagation()}>
        <div
          ref={scrubRef}
          className="dt-vp-scrub"
          role="slider"
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(shownTime)}
          tabIndex={0}
          onPointerDown={onScrubPointerDown}
          onPointerMove={onScrubPointerMove}
          onPointerUp={onScrubPointerUp}
          onPointerCancel={onScrubPointerUp}
          onLostPointerCapture={onScrubPointerUp}
          onPointerLeave={() => { if (!dragging) setHoverFrac(null) }}
        >
          <div className="dt-vp-track">
            <div className="dt-vp-buffered" style={{ width: `${bufferedPct}%` }} />
            <div className="dt-vp-played" style={{ width: `${progressPct}%` }} />
            <span className="dt-vp-thumb" style={{ left: `${progressPct}%` }} />
          </div>
          {hoverFrac !== null && duration > 0 && (
            <span className="dt-vp-tip" style={{ left: `${hoverFrac * 100}%` }}>
              {formatVideoTime(hoverFrac * duration)}
            </span>
          )}
        </div>

        <div className="dt-vp-controls">
          <div className="dt-vp-group">
            <button
              type="button"
              className="dt-vp-btn dt-vp-btn-primary"
              aria-label={playing ? '暂停' : '播放'}
              title={playing ? '暂停 (Space)' : '播放 (Space)'}
              onClick={togglePlay}
            >
              {playing ? (
                <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="5" width="4.5" height="14" rx="1" />
                  <rect x="13.5" y="5" width="4.5" height="14" rx="1" />
                </svg>
              ) : (
                <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.86-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z" />
                </svg>
              )}
            </button>

            <span className="dt-vp-time">
              {formatVideoTime(shownTime)} <small>/</small> {formatVideoTime(duration)}
            </span>

            <div className="dt-vp-volume" title={`全局默认音量 ${volumePct}%（修改后对所有视频生效）`}>
              <button
                type="button"
                className="dt-vp-btn"
                aria-label={prefs.muted || prefs.volume === 0 ? '取消静音' : '静音'}
                onClick={() => updatePrefs({ muted: !prefs.muted })}
              >
                {effectiveVolume === 0 ? (
                  <PlayerSvg path="M11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6" />
                ) : effectiveVolume < 0.5 ? (
                  <PlayerSvg path="M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07" />
                ) : (
                  <PlayerSvg path="M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
                )}
              </button>
              <input
                type="range"
                className="dt-vp-vol-slider"
                aria-label="全局音量"
                min={0}
                max={1}
                step={0.01}
                value={effectiveVolume}
                onChange={e => {
                  const val = Number(e.target.value)
                  updatePrefs({ volume: val, muted: val === 0 })
                }}
              />
              <span className="dt-vp-vol-pct">{volumePct}%</span>
            </div>
          </div>

          <div className="dt-vp-group dt-vp-group-right">
            <div className="dt-vp-speed-wrap" ref={speedWrapRef}>
              <button
                type="button"
                className="dt-vp-btn dt-vp-pill"
                data-active={prefs.playbackRate !== 1 ? 'true' : undefined}
                aria-expanded={speedOpen}
                aria-label={`播放速度 ${formatRate(prefs.playbackRate)}`}
                title="调整播放倍速（全局记忆；快捷键 < / >）"
                onClick={() => setSpeedOpen(v => !v)}
              >
                {formatRate(prefs.playbackRate)}
              </button>
              {speedOpen && (
                <div className="dt-vp-speed-menu" role="menu" aria-label="播放倍速">
                  {VIDEO_SPEED_OPTIONS.map(rate => (
                    <button
                      key={rate}
                      type="button"
                      role="menuitemradio"
                      aria-checked={Math.abs(prefs.playbackRate - rate) < 0.01}
                      className="dt-vp-speed-item"
                      data-active={Math.abs(prefs.playbackRate - rate) < 0.01 ? 'true' : undefined}
                      onClick={() => { updatePrefs({ playbackRate: rate }); setSpeedOpen(false) }}
                    >
                      {formatRate(rate)}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              className="dt-vp-btn"
              data-active={prefs.loop ? 'true' : undefined}
              aria-pressed={prefs.loop}
              aria-label="循环播放"
              title={prefs.loop ? '已开启循环播放（全局记忆）' : '循环播放（全局记忆）'}
              onClick={() => updatePrefs({ loop: !prefs.loop })}
            >
              <PlayerSvg path="M17 2l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3" />
            </button>

            <a
              className="dt-vp-btn dt-vp-download"
              href={src}
              download={dlName}
              title={`下载视频 (${dlName})`}
              aria-label={`下载 ${dlName}`}
            >
              <PlayerSvg path="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />
              <span>下载</span>
            </a>

            <a
              className="dt-vp-btn"
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              title="在新标签页打开原视频"
              aria-label="在新标签页打开原视频"
            >
              <PlayerSvg path="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </a>

            {canPip && (
              <button
                type="button"
                className="dt-vp-btn"
                aria-label="画中画"
                title="画中画"
                onClick={() => void togglePip()}
              >
                <PlayerSvg path="M3 5h18v14H3zM12 12h7v5h-7z" />
              </button>
            )}

            <button
              type="button"
              className="dt-vp-btn"
              aria-label={fullscreen ? '退出全屏' : '全屏'}
              title={fullscreen ? '退出全屏 (F)' : '全屏 (F)'}
              onClick={() => void toggleFullscreen()}
            >
              {fullscreen ? (
                <PlayerSvg path="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" />
              ) : (
                <PlayerSvg path="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />
              )}
            </button>
          </div>
        </div>

        <div className="dt-vp-meta">
          <span className="dt-vp-title" title={title}>🎬 {title}</span>
          <span className="dt-vp-hint">全局音量 {volumePct}% · {formatRate(prefs.playbackRate)}{prefs.loop ? ' · 循环' : ''}</span>
        </div>
      </div>
    </div>
  )
}
