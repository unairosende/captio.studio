'use client'

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'

import { cueAt } from '@/lib/subtitles'
import type { Playback } from '@/types/media'
import type { Subtitle } from '@/types/subtitle'

import Caption from './Caption'

/**
 * The picture with the words under it, for people who are not editing.
 *
 * The browser's own controls: a client reviewing a translation gets play,
 * pause and a scrubber they already know, and nothing JKL-shaped to learn. The
 * cue on screen is read off the element every frame while it plays — the
 * `timeupdate` event fires four times a second, which is a quarter-second late
 * for a subtitle — and reported upwards only when it changes, so the sheet can
 * follow along without re-rendering per frame.
 *
 * The element itself is the parent's, through the ref: the sheet seeks it
 * when a row is clicked, and that is the whole of the coupling. It may live in
 * another window (components/video/popout.ts), so the clock is that window's:
 * a page hidden behind its own popup gets no frames, and the line would stop.
 */
interface Props {
  playback: Playback
  /** The track whose line goes under the picture. */
  cues: Subtitle[]
  videoRef: RefObject<HTMLVideoElement | null>
  onActive?: (index: number | null) => void
  /** Where a player that replaces another picks up — moved to its own window, or back. */
  resume?: { time: number; playing: boolean } | null
}

export default function Player({ playback, cues, videoRef, onActive, resume }: Props) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const activeRef = useRef<number | null>(null)
  const [playing, setPlaying] = useState(false)

  const show = useCallback(
    (t: number) => {
      const index = cueAt(cues, t)?.index ?? null
      if (index === activeRef.current) return
      activeRef.current = index
      setActiveIndex(index)
      onActive?.(index)
    },
    [cues, onActive],
  )

  // Follow the clock while it runs; the cleanup stops it on pause and unmount.
  useEffect(() => {
    if (!playing) return
    const win = videoRef.current?.ownerDocument.defaultView ?? window
    let frame = 0
    const loop = () => {
      const video = videoRef.current
      if (video) show(video.currentTime)
      frame = win.requestAnimationFrame(loop)
    }
    frame = win.requestAnimationFrame(loop)
    return () => win.cancelAnimationFrame(frame)
  }, [playing, show, videoRef])

  const active = activeIndex === null ? null : (cues.find(c => c.index === activeIndex) ?? null)

  return (
    <div className="picture player" data-playing={playing || undefined}>
      <video
        ref={videoRef}
        src={playback.url}
        controls
        playsInline
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onLoadedMetadata={e => {
          if (!resume) return
          e.currentTarget.currentTime = resume.time
          // Sound without a press of this window's own may be refused; then it waits on its play button.
          if (resume.playing) e.currentTarget.play().catch(() => {})
        }}
        // A seek while paused still moves the line under the picture.
        onSeeked={e => show(e.currentTarget.currentTime)}
      />
      {/* Above the native controls' strip while they show (paused, or the pointer on it); down at the editor's place while it plays. */}
      <div className="player-caption">
        <Caption text={active?.text} />
      </div>
    </div>
  )
}
