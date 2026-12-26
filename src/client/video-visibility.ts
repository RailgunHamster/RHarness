import { useEffect, type RefObject } from 'react'

// The metadata loader uses a generous margin. Playback needs the real clipping rectangle.
export function watchPlayback(video: HTMLVideoElement) {
  let outside = false
  const check = () => {
    if (video.paused || document.pictureInPictureElement === video) return
    if (document.hidden || (outside && !document.fullscreenElement?.contains(video))) video.pause()
  }
  const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
    const last = entries.at(-1)
    if (!last) return
    outside = !last.isIntersecting || last.intersectionRatio === 0
    check()
  }, { threshold: [0, 1e-10] })
  observer?.observe(video)
  video.addEventListener('play', check)
  video.addEventListener('leavepictureinpicture', check)
  document.addEventListener('visibilitychange', check)
  document.addEventListener('fullscreenchange', check)
  return () => {
    observer?.disconnect()
    video.removeEventListener('play', check)
    video.removeEventListener('leavepictureinpicture', check)
    document.removeEventListener('visibilitychange', check)
    document.removeEventListener('fullscreenchange', check)
  }
}

export function usePlaybackVisibility(ref: RefObject<HTMLVideoElement | null> | undefined, key?: string) {
  useEffect(() => ref?.current ? watchPlayback(ref.current) : undefined, [ref, key])
}
