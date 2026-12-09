'use client'

import {
  type CSSProperties,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'

import { PanelBottomIcon } from '@/components/editor/icons'
import { type RecutJob, uploadMedia, usePortalImport, useRecut } from '@/components/editor/useJobs'
import Caption from '@/components/video/Caption'
import { api } from '@/lib/api'
import { decodeAudio, mediaType } from '@/lib/audio/decode'
import { packPeaks, peakBetween } from '@/lib/audio/peaks'
import { DEFAULT_FPS, cueAt, srtToSec } from '@/lib/subtitles'
import { type Grab, cuesBetween, cuesWithin, hitTest, moveBlock, moveEdge, moveWhole } from '@/lib/timeline/drag'
import { publishLoad, publishPlayhead, publishSeek } from '@/lib/timeline/playhead'
import { clockLabel, rulerLabel, tickEvery } from '@/lib/timeline/ruler'
import {
  type Direction,
  type Transport,
  nextTransport,
  speedLabel,
} from '@/lib/timeline/transport'
import { anchoredStart, clampZoom, scrollToShow, visibleWindow, wheelZoom } from '@/lib/timeline/view'
import { dropImport, linkedImport, readImportHash, type PortalImport } from '@/lib/portalImport'
import { MAX_UPLOAD_BYTES } from '@/lib/upload'
import { qualityOf, useSubtitleStore } from '@/store/useSubtitleStore'
import type { Playback } from '@/types/media'
import type { Subtitle } from '@/types/subtitle'

import s from './timeline.module.css'

/**
 * The waveform, the cues, and where we are in the audio.
 *
 * This is the difference between a subtitling tool and a text editor with a
 * timecode column: it is how somebody sees that a cue starts a beat before the
 * line is spoken — invisible in a list, obvious here.
 *
 * The canvas is always the width of the viewport and only the visible seconds
 * are drawn. Widening the canvas with the zoom is the obvious approach and it
 * collapses on real work: placing a boundary to the frame wants roughly 125
 * pixels per second, which over a feature is a canvas hundreds of thousands of
 * pixels wide. Scrolling is a real scrollbar over an empty spacer, so the
 * browser supplies the affordance and we supply only the arithmetic.
 *
 * Playback is a <video> element, whatever the file: it decodes what the platform
 * decodes, plays audio-only files as happily, and reads a file in the bucket
 * through a signed URL with range requests, so nothing is downloaded that is
 * not watched. The element is also the clock — the playhead is read off it
 * every frame rather than accumulated, so it cannot drift from what is heard.
 *
 * The waveform comes from peaks, not from the bytes: computed once when the
 * file was uploaded and saved with it, or here and now for a file somebody
 * hands the timeline from disk. That second path still exists on purpose:
 * somebody correcting an SRT against a screener should not have to upload
 * their video first — and a file loaded here is the one Transcribir sends.
 *
 * The picture is drawn in the editor's viewer, to the right of the table,
 * through a portal: the element stays this component's, because it is the
 * clock, and goes where the screen has room for it.
 */

/** The load button on the wave's bar, which the Transcribir step presses when it has nothing to send. */
export const LOAD_MEDIA = 'Cargar el vídeo o el audio de la secuencia'

const RULER_H = 18
const BLOCK_H = 38
// The waveform is the instrument timing depends on — direction B's own words
// for it — so it gets the room to read as one, not a thin strip under the
// ruler and the cue blocks. Somebody can give it more or less, or fold it
// away; everything drawn (amplitude, hit-testing bands) derives from the one
// height in force.
const DEFAULT_HEIGHT = 196
const MIN_HEIGHT = 96
const MAX_HEIGHT = 480

const clampHeight = (h: number) =>
  Number.isFinite(h) ? Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, h))) : DEFAULT_HEIGHT

interface Layout {
  height: number
  folded: boolean
}

/**
 * The wave's height and whether it is folded.
 *
 * The viewer's layout, not the sequence's, so kept in this browser rather
 * than saved with the work. Read through useSyncExternalStore so the server's
 * render and the first client one agree on the default, and the stored layout
 * follows straight after. A browser that refuses storage still folds and
 * resizes; it only forgets on reload.
 */
const LAYOUT_KEY = 'captio.wave'
let lastLayout = ''
const layoutListeners = new Set<() => void>()

function readLayout(): string {
  if (lastLayout) return lastLayout
  try {
    return localStorage.getItem(LAYOUT_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeLayout(layout: Layout) {
  lastLayout = JSON.stringify({ height: clampHeight(layout.height), folded: layout.folded })
  try {
    localStorage.setItem(LAYOUT_KEY, lastLayout)
  } catch {}
  layoutListeners.forEach(l => l())
}

function subscribeLayout(listener: () => void) {
  layoutListeners.add(listener)
  return () => {
    layoutListeners.delete(listener)
  }
}

function parseLayout(raw: string): Layout {
  try {
    const saved = JSON.parse(raw) as Partial<Layout>
    return { height: clampHeight(Number(saved.height)), folded: saved.folded === true }
  } catch {
    return { height: DEFAULT_HEIGHT, folded: false }
  }
}

/** Roughly one label per this many pixels, before rounding to a tidy interval. */
const PX_PER_TICK = 78

const ZOOM_STEP = 1.6

/** How far a press travels before it is a drag rather than a click. */
const DRAG_PX = 4

interface Palette {
  bg: string
  ruler: string
  rulerText: string
  wave: string
  waveActive: string
  block: string
  blockActive: string
  warn: string
  error: string
  text: string
  playhead: string
  ghost: string
  /** The interface's own typefaces, so the canvas does not read as a different program. */
  font: string
  mono: string
}

/**
 * Colours from the stylesheet rather than a second copy here.
 *
 * A canvas cannot use CSS variables directly, and reading them with
 * getPropertyValue hands back the token unresolved — with the redesign's
 * light-dark() pairs, literally the text "light-dark(…)". So each token is
 * assigned to a probe element's colour and read back computed, which is the
 * one place the browser resolves it for the theme in force.
 */
/** The transport's clock, set on the element itself (see clockRef). */
function writeClock(el: HTMLElement | null, t: number) {
  if (el) el.textContent = clockLabel(t)
}

function readPalette(el: HTMLElement): Palette {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  el.appendChild(probe)
  const v = (name: string, fallback: string) => {
    probe.style.color = `var(${name}, ${fallback})`
    return getComputedStyle(probe).color || fallback
  }
  const mix = (name: string, pct: number, fallback: string) => {
    probe.style.color = `color-mix(in srgb, var(${name}, ${fallback}) ${pct}%, transparent)`
    return getComputedStyle(probe).color || fallback
  }
  const palette: Palette = {
    bg: v('--s1', '#1c1c1f'),
    ruler: v('--s2', '#232327'),
    rulerText: v('--ink-3', '#83827c'),
    wave: v('--ink-3', '#83827c'),
    waveActive: v('--ink', '#ecebe6'),
    block: mix('--ink', 12, '#ecebe6'),
    blockActive: mix('--ink', 28, '#ecebe6'),
    warn: mix('--warn', 30, '#e6c15a'),
    error: mix('--danger', 30, '#ff6f5e'),
    text: v('--ink-2', '#a3a19a'),
    playhead: v('--ink', '#ecebe6'),
    ghost: mix('--ink', 35, '#ecebe6'),
    font: getComputedStyle(el).fontFamily || 'system-ui, sans-serif',
    mono: getComputedStyle(el).getPropertyValue('--mono').trim() || 'ui-monospace, monospace',
  }
  probe.remove()
  return palette
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

/** Where the cue blocks live, for deciding what a pointer grabbed. */
const BAND = { top: RULER_H, height: BLOCK_H }

/** The palette's name for carrying the cues over to the cut in the viewer. */
const RECUT = 'Cuadrar los subtítulos con este vídeo'

/**
 * What a press on the timeline is, decided by where it lands and whether it
 * moves.
 *
 * The ruler is the playhead's handle: pressing puts the head there, dragging
 * drags it. Everywhere else a press that never moves is a click — the head
 * goes where it landed — and one that moves is a drag: of the cue it landed
 * on, or of the view itself, the way a map is dragged.
 */
type Press =
  | { kind: 'ruler' }
  | { kind: 'wave'; x: number; left: number; moved: boolean }
  | {
      kind: 'cue'
      grab: Grab
      x: number
      /** Where the pointer went down, in seconds. */
      from: number
      /**
       * The track as it was when the drag began.
       *
       * Every move is computed against this rather than against the cue's
       * current position. Clamping repeatedly against already-moved values
       * lets a drag creep — each frame nudges the limit it was just clamped to.
       */
      track: Subtitle[]
      moved: boolean
    }
  /** A cue of a picked block, dragged with the rest of it. */
  | { kind: 'block'; x: number; from: number; track: Subtitle[]; index: number; moved: boolean }
  /** Shift and a drag over the wave: a box, picking what it touches. */
  | { kind: 'marquee'; x: number; from: number; moved: boolean }

/**
 * Remounted on new material, so every piece of state — duration, zoom, the
 * playhead, the element's own buffer — starts over with the file rather than
 * being reset one by one in an effect.
 */
export default function Timeline({ screen, portal }: { screen: HTMLElement | null; portal: string | null }) {
  const playback = useSubtitleStore(s => s.playback)
  // Out here rather than in the track, which starts over with every file.
  const [keeping, setKeeping] = useState<Keeping | null>(null)

  /**
   * Every file loaded goes up and stays with the sequence: the next save
   * attaches it, and the sequence plays it from then on — after a reload, on
   * another computer, in the client's review. Waiting for Transcribir to send
   * it lost the picture whenever the cues came from somewhere else (an SRT, a
   * paste) and the tab was closed. Transcribir pressed meanwhile waits on this
   * same upload (uploadMedia sends a file once).
   */
  async function keep(file: File, loaded: Playback) {
    if (file.size > MAX_UPLOAD_BYTES) {
      return setKeeping({ file, text: 'Pasa de 1 GB: se ve aquí, pero no se guarda con la secuencia', failed: true })
    }
    setKeeping({ file, text: `Subiendo ${file.name}…` })
    try {
      const id = await uploadMedia(file, file.name, loaded.contentType, loaded)
      const st = useSubtitleStore.getState()
      // Only onto the work it was chosen for: another file, or another
      // sequence, may be on screen by now.
      if (st.playback?.file === file) st.setMediaId(id)
      setKeeping(k => (k?.file === file ? null : k))
    } catch (e) {
      setKeeping({ file, text: `No se guardó: ${e instanceof Error ? e.message : 'la subida falló'}`, failed: true })
    }
  }

  // A new cut over cues timed against another: carried over at once when
  // asked (Frame.io's «Cambiar y cuadrar»), offered otherwise.
  const recut = useRecut()
  const [offered, setOffered] = useState<File | null>(null)
  function loaded(file: File, playing: Playback, replaced: 'recut' | 'offer' | null) {
    void keep(file, playing)
    // How the last cut went says nothing about this one, and would hide the offer.
    if (!recut.job?.running) recut.close()
    setOffered(replaced === 'offer' ? file : null)
    if (replaced === 'recut') void recut.start()
  }

  const kept = keeping && keeping.file === playback?.file ? keeping : null
  return (
    <Track key={playback?.url ?? ''} playback={playback} screen={screen} portal={portal} keeping={kept} onLoad={loaded}
      recut={{
        job: recut.job,
        offered: Boolean(offered && offered === playback?.file),
        start: () => { setOffered(null); void recut.start() },
        close: () => { setOffered(null); recut.close() },
      }} />
  )
}

/** The carrying-over of the cues to a new cut, as the track shows and starts it. */
interface RecutControl {
  job: RecutJob | null
  /** A new file replaced the one the cues were timed against, and nobody has said whether to cuadrar. */
  offered: boolean
  start: () => void
  close: () => void
}

/**
 * When a playback URL was last signed again. The URL lasts a working day
 * (lib/storage/playback.ts); one that ran out fails on the next seek, and is
 * signed again rather than leaving the viewer dark until a reload. At most
 * once a minute: a file the browser cannot play fails with a fresh URL too.
 */
let resignedAt = 0

/** The upload of a substituted picture, while it goes or once it failed — shown only beside that file. */
interface Keeping {
  file: File
  text: string
  failed?: boolean
}

function Track({ playback, screen, portal, keeping, onLoad, recut }: {
  playback: Playback | null
  screen: HTMLElement | null
  /** Keweke's portal, when this organisation has it: another way in for the video. */
  portal: string | null
  keeping: Keeping | null
  /** `replaced` when it took the place of other material under cues: carry them over now, or offer to. */
  onLoad: (file: File, loaded: Playback, replaced: 'recut' | 'offer' | null) => void
  recut: RecutControl
}) {
  const { subtitles, translations, activeTab, retimeSubtitle, retimeMany, reorderByTime, pushUndo, setPlayback, selected, select, block, setBlock, settings, glossary, client, org } =
    useSubtitleStore()
  const picked = useMemo(() => new Set(block), [block])
  /** The box being drawn over the wave, in seconds. */
  const marqueeRef = useRef<[number, number] | null>(null)
  /** What was pressed for the file Frame.io is bringing: carry the cues over, or leave them be. */
  const recutNext = useRef<'recut' | 'skip' | null>(null)

  const { height, folded } = parseLayout(useSyncExternalStore(subscribeLayout, readLayout, () => ''))

  const scrollRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  /** Where a drag of the bar's top edge began, and the height it began at. */
  const gripRef = useRef<{ y: number; from: number } | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)

  // Refs rather than state: these change every animation frame, and re-rendering
  // React at 60fps to move a one-pixel line is how a timeline starts dropping
  // frames on the long files where it earns its place.
  const peaksRef = useRef<Float32Array>(Float32Array.from(playback?.peaks ?? []))
  const frameRef = useRef(0)
  const playheadRef = useRef(0)
  const pressRef = useRef<Press | null>(null)
  /** The zoom as last applied, which a pinch compounds on between renders. */
  const zoomRef = useRef(1)
  /** Where the pointer rests over the wave, in canvas pixels: where a click would land. */
  const hoverRef = useRef<number | null>(null)
  const transportRef = useRef<Transport | null>(null)
  /** When the picture was last told where a backwards scrub had got to. */
  const scrubSeekRef = useRef(0)
  /** The cue under the picture, as last shown — so state changes only at a boundary. */
  const activeRef = useRef<number | null>(null)
  /** Somebody scrolled the table while it played: they are reading, leave it. */
  const tableFreeRef = useRef(false)

  // Provisional until the element has read the header: enough to draw the
  // peaks at once rather than after the first range request.
  const [duration, setDuration] = useState(playback?.durationSeconds ?? 0)
  const [zoom, setZoom] = useState(1)
  const [playing, setPlaying] = useState(false)
  /** Written straight into the element: as state it re-rendered the whole timeline sixty times a second. */
  const clockRef = useRef<HTMLSpanElement>(null)
  /** Read once per theme, not once per frame: each read is a style recalculation. */
  const paletteRef = useRef<Palette | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [transport, setTransport] = useState<Transport | null>(null)
  const [activeIndex, setActiveIndex] = useState<number | null>(null)

  // The cues on screen, so the blocks match the tab being edited.
  const cues: Subtitle[] =
    activeTab === 'source' ? subtitles : (translations[activeTab] ?? subtitles)

  // Checked once per change of cues, not once per cue per frame. Drawing runs
  // sixty times a second while playing, and re-running the quality checks over
  // a feature-length track inside that loop is how the playhead starts to
  // stutter on exactly the files where it matters.
  // Held to what the table holds it to (qualityOf), or a cue the table calls
  // fine would show amber on the wave, or the other way round.
  const quality = useMemo(
    () => qualityOf({ settings, glossary, client, org }, cues, cues === subtitles),
    [cues, subtitles, settings, glossary, client, org],
  )
  const spans = useMemo(() => cues.map(c => [srtToSec(c.start), srtToSec(c.end)] as const), [cues])

  // Held as an index and looked up here, so a line being retyped changes under
  // the picture as it is typed rather than at the next cue boundary.
  const active = activeIndex === null ? null : (cues.find(c => c.index === activeIndex) ?? null)

  /**
   * Make a cue the editor's selection, with its row in view.
   *
   * Following playback keeps the row in the middle of the table, so what is
   * coming is on screen; a click only brings it into view, so the table does
   * not jump under a pointer that was just used on it. Neither happens while
   * somebody is typing in a field — following the audio must never take the
   * text out from under the caret — nor for a row the table is not showing:
   * filtered out, there is nothing to bring into view, and selecting it unseen
   * would send ↑↓ somewhere unexpected.
   */
  const reveal = useCallback(
    (index: number, how: 'follow' | 'jump') => {
      const focus = document.activeElement as HTMLElement | null
      if (focus?.tagName === 'TEXTAREA' || focus?.tagName === 'INPUT' || focus?.isContentEditable) return
      const row = document.querySelector<HTMLElement>(`.cue[data-cue="${index}"]`)
      if (!row) return
      select(index)
      row.scrollIntoView(how === 'follow' ? { block: 'center', behavior: 'smooth' } : { block: 'nearest' })
    },
    [select],
  )

  const showCue = useCallback(
    (t: number, how: 'follow' | 'jump' = 'jump') => {
      const index = cueAt(cues, t)?.index ?? null
      if (index !== activeRef.current) {
        activeRef.current = index
        setActiveIndex(index)
        // A gap between lines leaves the last one selected rather than none.
        if (index !== null && (how === 'jump' || !tableFreeRef.current)) reveal(index, how)
      }
    },
    [cues, reveal],
  )

  // Somebody wheeling through the table during playback is reading something
  // else; following picks up again with the next play.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element | null)?.closest?.('.cues')) tableFreeRef.current = true
    }
    window.addEventListener('wheel', onWheel, { passive: true })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

  /** The window currently on screen, read from the scroller rather than stored. */
  const currentView = useCallback(() => {
    const el = scrollRef.current
    if (!el) return { start: 0, span: Math.max(0.1, duration) }
    return visibleWindow(duration, el.scrollLeft, el.scrollWidth, el.clientWidth)
  }, [duration])

  /** Pointer position in canvas pixels, and the second it lands on. */
  const pointerAt = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect()
      const width = e.currentTarget.clientWidth
      const x = e.clientX - rect.left
      const view = currentView()
      return { x, y: e.clientY - rect.top, at: view.start + (x / width) * view.span }
    },
    [currentView],
  )

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const scroller = scrollRef.current
    if (!canvas || !scroller) return

    const dpr = window.devicePixelRatio || 1
    const W = scroller.clientWidth
    const H = height
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr
      canvas.height = H * dpr
      canvas.style.width = `${W}px`
      canvas.style.height = `${H}px`
    }

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const p = (paletteRef.current ??= readPalette(scroller))
    const view = currentView()
    const toPx = (t: number) => ((t - view.start) / view.span) * W
    const head = playheadRef.current

    ctx.fillStyle = p.bg
    ctx.fillRect(0, 0, W, H)

    // ── Ruler ──
    ctx.fillStyle = p.ruler
    ctx.fillRect(0, 0, W, RULER_H)
    ctx.font = `9px ${p.font}`
    ctx.textBaseline = 'middle'
    const every = tickEvery(view.span, Math.max(2, Math.floor(W / PX_PER_TICK)))
    // Started at the first tick inside the window rather than at zero, so the
    // loop does not walk the whole track to reach the visible part.
    const firstTick = Math.floor(view.start / every) * every
    for (let t = firstTick; t <= view.start + view.span; t += every) {
      if (t < 0) continue
      const x = Math.round(toPx(t))
      ctx.fillStyle = p.rulerText
      ctx.fillRect(x, RULER_H - 5, 1, 5)
      if (x > 2) ctx.fillText(rulerLabel(t), x + 3, RULER_H / 2)
    }

    // ── Waveform ──
    const waveY = RULER_H + BLOCK_H
    const waveH = H - waveY
    const mid = waveY + waveH / 2
    const peaks = peaksRef.current
    if (peaks.length > 0) {
      const BAR = 2
      const STEP = BAR + 1
      const amp = (waveH / 2) * 0.86

      for (let x = 0; x < W; x += STEP) {
        const from = view.start + (x / W) * view.span
        const to = view.start + ((x + STEP) / W) * view.span
        const h = Math.max(1, peakBetween(peaks, duration, from, to) * amp)
        // Played audio reads as spent; what is still ahead stays dim.
        ctx.fillStyle = to <= head ? p.waveActive : p.wave
        ctx.fillRect(x, mid - h, BAR, h * 2)
      }
    }

    // ── Cue blocks ──
    cues.forEach((cue, i) => {
      const [from, to] = spans[i]
      // Skipped when off screen: at a deep zoom almost every cue is, and
      // drawing them all is work the viewport throws away.
      if (to < view.start || from > view.start + view.span) return

      const x0 = toPx(from)
      const w = Math.max(3, toPx(to) - x0)
      const active = head >= from && head < to

      const status = quality.get(cue.index)?.status ?? 'ok'
      ctx.fillStyle =
        status === 'error' ? p.error : status === 'warn' ? p.warn : active ? p.blockActive : p.block
      roundRect(ctx, x0, RULER_H + 3, w, BLOCK_H - 6, 5)
      ctx.fill()
      // The table's selection, outlined in ink: neutral, so it can never be
      // read as one of the quality colours that fill the block.
      if (cue.index === selected || picked.has(cue.index)) {
        ctx.strokeStyle = p.playhead
        ctx.lineWidth = 1.5
        ctx.stroke()
      }

      // The number, then the words, for as much as the block has room: the
      // line is recognised on the wave without looking across to the table.
      if (w > 26) {
        const mid = RULER_H + BLOCK_H / 2
        const label = `#${cue.index}`
        ctx.save()
        ctx.beginPath()
        ctx.rect(x0 + 4, RULER_H, w - 8, BLOCK_H)
        ctx.clip()
        ctx.font = `500 10px ${p.font}`
        ctx.fillStyle = p.rulerText
        ctx.fillText(label, x0 + 6, mid)
        const after = x0 + 6 + ctx.measureText(label).width + 6
        ctx.font = `${active ? '600' : '500'} 11px ${p.font}`
        ctx.fillStyle = p.text
        ctx.fillText(cue.text.replace(/\s*\n\s*/g, ' '), after, mid)
        ctx.restore()
      }
    })

    // ── The box being drawn to pick cues ──
    const box = marqueeRef.current
    if (box) {
      const bx = toPx(Math.min(...box))
      ctx.save()
      ctx.globalAlpha = 0.12
      ctx.fillStyle = p.playhead
      ctx.fillRect(bx, RULER_H, toPx(Math.max(...box)) - bx, BLOCK_H)
      ctx.restore()
    }

    // ── Where a click would land ──
    const ghost = hoverRef.current
    if (ghost !== null) {
      ctx.fillStyle = p.ghost
      ctx.fillRect(Math.round(ghost), RULER_H, 1, H - RULER_H)
      const label = clockLabel(view.start + (ghost / W) * view.span)
      ctx.font = `9px ${p.mono}`
      const tw = ctx.measureText(label).width
      // Beside the line, and on its other side near the right edge.
      const lx = ghost + 6 + tw > W ? ghost - 6 - tw : ghost + 6
      ctx.fillStyle = p.ruler
      ctx.fillRect(lx - 3, 0, tw + 6, RULER_H)
      ctx.fillStyle = p.text
      ctx.fillText(label, lx, RULER_H / 2)
    }

    // ── Playhead ──
    const x = toPx(head)
    if (x >= -12 && x <= W + 12) {
      ctx.fillStyle = p.playhead
      ctx.fillRect(x, RULER_H, 1.5, H - RULER_H)
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x + 9, 0)
      ctx.lineTo(x + 9, 7)
      ctx.lineTo(x, 12)
      ctx.closePath()
      ctx.fill()
    }
  }, [cues, spans, currentView, duration, height, quality, selected, picked])

  // Redraw when the cues, the tab, the zoom, the available width or the theme
  // change. A theme switch drops the cached palette and draws: the attribute
  // the toggle stamps on <html>, and the system preference for when nothing is
  // stamped. Without these the wave kept the old theme's colours until the next scroll.
  useEffect(() => {
    draw()
    const size = new ResizeObserver(() => draw())
    if (scrollRef.current) size.observe(scrollRef.current)
    const repaint = () => { paletteRef.current = null; draw() }
    const theme = new MutationObserver(repaint)
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    system.addEventListener('change', repaint)
    return () => {
      size.disconnect()
      theme.disconnect()
      system.removeEventListener('change', repaint)
    }
  }, [draw, zoom])

  const stop = useCallback(() => {
    const video = videoRef.current
    if (video) {
      video.pause()
      // After a backwards scrub the picture is behind the playhead by up to a
      // seek interval; after playing, they already agree and this is a no-op.
      if (Math.abs(video.currentTime - playheadRef.current) > 0.05) {
        video.currentTime = playheadRef.current
      }
    }
    cancelAnimationFrame(frameRef.current)
    setPlaying(false)
  }, [])

  /** Keep the playhead on screen, without hauling the view away from somebody
   *  who has deliberately scrolled elsewhere to look at something. */
  const follow = useCallback(
    (t: number) => {
      const el = scrollRef.current
      if (!el) return
      const left = scrollToShow(t, currentView(), duration, el.scrollWidth)
      if (left !== null) el.scrollLeft = left
    },
    [currentView, duration],
  )

  // The loops below run for as long as playback does, but a closure keeps the
  // drawing and the cues of the moment it started: an edit or a selection
  // made mid-play would not show until the next press. They read these.
  const live = useRef({ draw, showCue })
  useEffect(() => {
    live.current = { draw, showCue }
  }, [draw, showCue])

  /** Play forward with sound, at `speed`. */
  const play = useCallback(
    (speed = 1) => {
      const video = videoRef.current
      if (!video || duration <= 0) return

      stop()
      tableFreeRef.current = false
      // Past the end, pressing play should start over rather than do nothing.
      if (playheadRef.current >= duration) playheadRef.current = 0
      if (Math.abs(video.currentTime - playheadRef.current) > 0.05) {
        video.currentTime = playheadRef.current
      }
      video.playbackRate = speed
      // Refused only by an autoplay policy, and every path here is a key or a
      // click; the tick below notices the element still paused and stops.
      void video.play().catch(() => {})
      setPlaying(true)

      const tick = () => {
        const t = video.currentTime
        playheadRef.current = t
        writeClock(clockRef.current, t)
        follow(t)
        live.current.showCue(t, 'follow')
        live.current.draw()
        // Ended, or paused by something that is not us — a media key, the
        // element losing its source — and the button should say so.
        if (video.ended || video.paused) {
          stop()
          return
        }
        frameRef.current = requestAnimationFrame(tick)
      }
      frameRef.current = requestAnimationFrame(tick)
    },
    [duration, follow, stop],
  )

  /**
   * Move the playhead backwards, without sound.
   *
   * Reverse is silent because it has to be: no browser plays media at a
   * negative rate. Editors use J to find a moment by eye against the waveform,
   * which this does, and the picture follows at a walking pace — a seek every
   * frame stalls the decoder, a seek every few frames reads as scrubbing.
   */
  const scrub = useCallback(
    (direction: Direction, speed: number) => {
      stop()
      tableFreeRef.current = false
      setPlaying(true)

      let last: number | null = null
      const step = (now: number) => {
        if (last !== null) {
          const t = playheadRef.current + direction * ((now - last) / 1000) * speed
          playheadRef.current = Math.max(0, Math.min(duration, t))
          writeClock(clockRef.current, playheadRef.current)
          follow(playheadRef.current)
          live.current.showCue(playheadRef.current, 'follow')
          live.current.draw()

          const video = videoRef.current
          if (video && now - scrubSeekRef.current > 120) {
            video.currentTime = playheadRef.current
            scrubSeekRef.current = now
          }

          if (t <= 0 || t >= duration) {
            stop()
            return
          }
        }
        last = now
        frameRef.current = requestAnimationFrame(step)
      }
      frameRef.current = requestAnimationFrame(step)
    },
    [duration, follow, stop],
  )

  const seek = useCallback(
    (seconds: number) => {
      const t = Math.max(0, Math.min(duration, seconds))
      playheadRef.current = t
      writeClock(clockRef.current, t)
      if (playing) stop()
      const video = videoRef.current
      if (video) video.currentTime = t
      showCue(t)
      draw()
    },
    [duration, draw, playing, showCue, stop],
  )

  /** K is down, so J and L step a frame instead of running. */
  const kHeldRef = useRef(false)
  /** J or L is held under K, creeping at a quarter speed. */
  const creepRef = useRef(false)
  /** K went down while stopped and nothing has been pressed under it: let go, it plays. */
  const kTapRef = useRef(false)
  /** The focus last moved by Tab rather than by a click: the focused control is being used from the keyboard. */
  const tabbedRef = useRef(false)

  /**
   * The transport keys.
   *
   * Bound on the window rather than the canvas: a subtitler's hands are on
   * them while their eyes are on the text, and requiring the timeline to hold
   * focus first would defeat the point of having them.
   *
   * J back, K stop, L forward, and the same key again goes faster — Avid's and
   * Premiere's, so a subtitler arrives already able to use them. K tapped while
   * stopped plays, the way YouTube taught everybody else. With K held, J and L
   * step one frame, and held themselves creep: the way to find the frame a
   * word starts on. Space plays and stops, as everywhere else.
   *
   * In a field these are letters and a space somebody is typing, so there
   * they need ⌥ — which is what lets a line be corrected while it is heard.
   * Read by position rather than by character, since ⌥ turns them into ∆, ˚
   * and ¬ on a Mac.
   */
  useEffect(() => {
    const KEYS: Record<string, 'j' | 'k' | 'l' | ' '> = { KeyJ: 'j', KeyK: 'k', KeyL: 'l', Space: ' ' }

    const halt = () => {
      transportRef.current = null
      setTransport(null)
      stop()
    }

    function onKey(e: KeyboardEvent) {
      if (e.key === 'Tab') tabbedRef.current = true
      const key = KEYS[e.code]
      if (!key || e.metaKey || e.ctrlKey || duration <= 0) return
      const el = e.target as HTMLElement | null
      const typing = el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.isContentEditable
      if (e.altKey ? key === ' ' : typing) return
      // A control reached with Tab answers Space itself; taking the key from
      // it would leave somebody on the keyboard unable to press anything. One
      // that only has the focus because it was clicked — zoom, fold, a tab —
      // does not get it: Space pressing it again instead of playing is the one
      // thing nobody wants. (Not :focus-visible, which Chrome turns on for a
      // clicked button the moment any key is pressed on it.)
      const control = el?.closest('button, a, select, [role="button"], [role="menuitem"], [role="tab"]')
      if (key === ' ' && control && tabbedRef.current) return

      e.preventDefault()

      if (key === ' ') {
        if (e.repeat) return
        if (playing) halt()
        else {
          halt()
          play(1)
        }
        return
      }

      if (key === 'k') {
        if (e.repeat) return
        kHeldRef.current = true
        kTapRef.current = !playing
        halt()
        return
      }

      const direction: Direction = key === 'l' ? 1 : -1

      if (kHeldRef.current) {
        kTapRef.current = false
        if (!e.repeat) {
          halt()
          seek((Math.round(playheadRef.current * DEFAULT_FPS) + direction) / DEFAULT_FPS)
        } else if (!creepRef.current) {
          creepRef.current = true
          setTransport({ direction, speed: 0.25, at: Date.now() })
          if (direction === 1) play(0.25)
          else scrub(direction, 0.25)
        }
        return
      }

      // Holding L down is not pressing it eight times.
      if (e.repeat) return

      const next = nextTransport(transportRef.current, direction, Date.now())
      transportRef.current = next
      setTransport(next)

      // Forward has sound; backwards cannot, so it scrubs.
      if (next.direction === 1) play(next.speed)
      else scrub(next.direction, next.speed)
    }

    function onKeyUp(e: KeyboardEvent) {
      if (e.code === 'KeyK') {
        kHeldRef.current = false
        if (kTapRef.current) {
          kTapRef.current = false
          play(1)
        }
      }
      if (creepRef.current && (e.code === 'KeyK' || e.code === 'KeyJ' || e.code === 'KeyL')) {
        creepRef.current = false
        halt()
      }
    }

    // A key let go in another window never says so here.
    function onBlur() {
      kHeldRef.current = false
      kTapRef.current = false
      if (creepRef.current) {
        creepRef.current = false
        halt()
      }
    }

    const onPointer = () => {
      tabbedRef.current = false
    }

    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    window.addEventListener('pointerdown', onPointer, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointerdown', onPointer, true)
    }
  }, [duration, play, playing, scrub, seek, stop])

  /**
   * Zoom with one moment held still: the second under the pointer for a
   * pinch, the playhead in the middle for the buttons.
   *
   * Laid out here and now rather than on React's next render. A pinch fires
   * sixty times a second, and each step has to start from where the last one
   * left the view — compounding on a stale zoom is what makes a pinch lurch.
   */
  const changeZoom = useCallback(
    (next: number, anchor?: { x: number; at: number }) => {
      const el = scrollRef.current
      const track = trackRef.current
      if (!el || !track || duration <= 0) return
      const z = clampZoom(next)
      zoomRef.current = z
      track.style.width = `${z * 100}%`
      const { x, at } = anchor ?? { x: el.clientWidth / 2, at: playheadRef.current }
      // Reading scrollWidth lays the spacer out at its new width first.
      el.scrollLeft = (anchoredStart(duration, z, at, x, el.clientWidth) / duration) * el.scrollWidth
      setZoom(z)
      draw()
    },
    [draw, duration],
  )

  /**
   * The wheel, the trackpad and the pinch.
   *
   * Sideways is the browser's own scroll, momentum and all. A vertical wheel
   * means sideways too — the wave has nothing to scroll up and down, and a
   * mouse has no other way to move along it. ⌘ or a pinch zooms where the
   * pointer is. Bound by hand rather than through React, whose wheel listener
   * is passive and cannot stop the browser zooming the whole page instead.
   */
  useEffect(() => {
    const el = scrollRef.current
    if (!el || duration <= 0) return

    /** The zoom when a Safari pinch began; the gesture reports scale against it. */
    let pinch: number | null = null
    const anchor = (clientX: number) => {
      const x = clientX - el.getBoundingClientRect().left
      const view = currentView()
      return { x, at: view.start + (x / el.clientWidth) * view.span }
    }

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        if (pinch === null) changeZoom(zoomRef.current * wheelZoom(e.deltaY, e.deltaMode), anchor(e.clientX))
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault()
        el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      }
    }
    // Safari reports a pinch as a gesture of its own rather than as a wheel.
    type Gesture = Event & { scale: number; clientX: number }
    const onGestureStart = (e: Event) => { e.preventDefault(); pinch = zoomRef.current }
    const onGestureChange = (e: Event) => {
      e.preventDefault()
      if (pinch !== null) changeZoom(pinch * (e as Gesture).scale, anchor((e as Gesture).clientX))
    }
    const onGestureEnd = (e: Event) => { e.preventDefault(); pinch = null }

    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('gesturestart', onGestureStart)
    el.addEventListener('gesturechange', onGestureChange)
    el.addEventListener('gestureend', onGestureEnd)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('gesturestart', onGestureStart)
      el.removeEventListener('gesturechange', onGestureChange)
      el.removeEventListener('gestureend', onGestureEnd)
    }
  }, [changeZoom, currentView, duration])

  /** A picture that stopped playing: its URL may have run out (see resignedAt). */
  async function recover() {
    const { sequenceId, playback: now } = useSubtitleStore.getState()
    if (playback && now === playback && !playback.url.startsWith('blob:') && sequenceId && Date.now() - resignedAt > 60_000) {
      resignedAt = Date.now()
      const r = await api<{ playback?: Playback | null }>(`/api/sequences/${sequenceId}`)
      const fresh = r.ok ? r.json.playback : null
      // Still the same material on screen: another sequence may have opened meanwhile.
      if (fresh && fresh.url !== playback.url && useSubtitleStore.getState().playback === playback) return setPlayback(fresh)
    }
    setFailed(true)
  }

  // The way in from Frame.io: the video the portal left in this tab, or a pasted link.
  const frameio = usePortalImport(file => { void load(file); return true })
  const [link, setLink] = useState<string | null>(null)
  /** «Sustituir» with something playing: the same ways in as the empty viewer. */
  const [replacing, setReplacing] = useState(false)
  const replaceRef = useRef<HTMLSpanElement>(null)
  const bring = async (item: PortalImport) => {
    if (!(await frameio.bring(item))) return
    setLink(null)
    setReplacing(false)
  }
  /** The cut Frame.io offers, and what to do with the cues under it. Read by load before it awaits anything; a failed download leaves nothing behind. */
  async function bringAnd(then: 'recut' | 'skip') {
    recutNext.current = then
    await bring(frameio.offer!)
    recutNext.current = null
  }
  const bringLink = () => {
    const item = linkedImport(link ?? '')
    if (!item) return frameio.setError('Pega un enlace de Frame.io: empieza por https:// y es de frame.io.')
    void bring(item)
  }

  /**
   * Picking in the portal: its page, opened in a window of its own at the
   * project this sequence came from, answers with the video's /importar
   * fragment once somebody presses «Usar en captio» there — the same one
   * «Subtitular en captio» would have opened, checked the same way. Only the
   * portal's origin is listened to, and only while a pick is open.
   */
  const [picking, setPicking] = useState(false)
  const fromPortal = () => {
    if (!portal) return
    frameio.setError(null)
    const project = settings.portal?.project
    const opened = window.open(`${portal}/portal.html?captio=${encodeURIComponent(location.origin)}${project ? `#p/${project}` : ''}`, 'captio-portal')
    if (!opened) return frameio.setError('El navegador no ha dejado abrir el portal: permite las ventanas emergentes de captio.')
    opened.focus()
    setPicking(true)
  }
  // No list of dependencies: each render's listener calls that render's `bring`.
  useEffect(() => {
    if (!picking || !portal) return
    function onMessage(e: MessageEvent) {
      if (e.origin !== portal || e.data?.captio !== 'importar') return
      const item = readImportHash(typeof e.data.fragmento === 'string' ? e.data.fragmento : '')
      if (!item) return
      setPicking(false)
      setReplacing(true)
      void bring(item)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  })

  // Closed by a click elsewhere or Esc, but not mid-download: its progress and errors are in it.
  const busy = frameio.busy
  useEffect(() => {
    if (!replacing || busy) return
    function onDown(e: globalThis.PointerEvent) {
      if (!replaceRef.current?.contains(e.target as Node)) setReplacing(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      setReplacing(false)
      replaceRef.current?.querySelector('button')?.focus()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [replacing, busy])

  /**
   * A file from disk, for a sequence whose upload is elsewhere or nowhere.
   *
   * Goes through the store like a file from the bucket does, so there is one
   * way for the timeline to receive material. Decoded here for the waveform;
   * a file the platform cannot decode still gets handed to the <video>, which
   * may manage the picture even so, and says under it if it cannot. The file
   * goes along, for Transcribir to send as it is.
   */
  async function load(file: File) {
    const was = useSubtitleStore.getState()
    const next = recutNext.current
    recutNext.current = null
    const replaced = was.playback && was.subtitles.length && next !== 'skip' ? (next ?? 'offer') : null
    setLoading(true)
    const decoded = await decodeAudio(file)
    const loaded = {
      url: URL.createObjectURL(file),
      contentType: mediaType(file),
      filename: file.name,
      durationSeconds: decoded?.duration ?? null,
      peaks: decoded ? packPeaks(decoded.peaks) : [],
      file,
    }
    setPlayback(loaded)
    setLoading(false)
    onLoad(file, loaded, replaced)
  }

  useEffect(() => () => cancelAnimationFrame(frameRef.current), [])

  // Esc lets go of a picked block.
  useEffect(() => {
    if (!block.length) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setBlock([]) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [block, setBlock])

  // A file dropped on the empty editor comes here, to the same load as the bar's button.
  useEffect(() => {
    publishLoad(file => void load(file))
    return () => publishLoad(null)
  })

  // Lend the playhead to the editor, so splitting a cue can cut where somebody
  // is listening rather than halfway through on principle.
  useEffect(() => {
    publishPlayhead(() => playheadRef.current)
    return () => publishPlayhead(null)
  }, [])

  // And lend the way back, so the palette and the table can jump to a cue or
  // a timecode — bringing the wave along, since the place jumped to may be
  // well off the zoomed-in stretch on screen.
  useEffect(() => {
    publishSeek(t => {
      seek(t)
      follow(t)
    })
    return () => publishSeek(null)
  }, [follow, seek])

  const ready = duration > 0

  // The link goes in the empty viewer and in «Sustituir»; the download's state, there and over a newer cut.
  const linkForm = link !== null && (
    <form className={s.idleLink} onSubmit={e => { e.preventDefault(); bringLink() }}>
      <input className="field" value={link} autoFocus placeholder="https://…frame.io/…" aria-label="Enlace del vídeo en Frame.io"
        aria-invalid={frameio.error ? true : undefined} onChange={e => { setLink(e.target.value); frameio.setError(null) }} />
      <button type="submit" className="btn" disabled={!link.trim() || frameio.busy} aria-busy={frameio.busy || undefined}>Traer</button>
    </form>
  )
  const fetching = (
    <>
      {picking && !frameio.busy && <p role="status">Elige el vídeo en la ventana del portal y pulsa «Usar en captio».</p>}
      {frameio.busy && <p role="status">{frameio.progress === null ? 'Descargando de Frame.io…' : `Descargando de Frame.io… ${frameio.progress} %`}</p>}
      {frameio.error && <p className="err" role="alert">{frameio.error}</p>}
    </>
  )

  // What the viewer holds: the picture with the line on it and the file it
  // comes from, or the way to load one. Audio gets the picture too — black,
  // with the cue as it will read over footage — rather than an empty column.
  // The box is 16:9 whatever plays in it; vertical footage pillarboxes.
  const viewer = playback ? (
    <>
      {/* Picked for this sequence at /importar: a newer cut, to take the place of the one playing. */}
      {frameio.chosen && frameio.offer && (
        <div className={s.swap}>
          <span>
            Vídeo de Frame.io elegido para esta secuencia: <strong>{frameio.offer.name}</strong>.
            {cues.length > 0 && ' Al cambiarlo, los subtítulos se cuadran solos con el montaje nuevo mientras sigues trabajando.'}
          </span>
          <div className={s.idleActions}>
            {cues.length > 0 && (
              <button className="btn btn-primary" aria-busy={frameio.busy || undefined} disabled={frameio.busy}
                onClick={() => void bringAnd('recut')}>Cambiar y cuadrar</button>
            )}
            <button className={cues.length > 0 ? 'btn' : 'btn btn-primary'} aria-busy={(!cues.length && frameio.busy) || undefined} disabled={frameio.busy}
              onClick={() => void bringAnd('skip')}>{cues.length > 0 ? 'Solo cambiar el vídeo' : 'Cambiar a este vídeo'}</button>
            <button className="btn btn-quiet" disabled={frameio.busy} onClick={() => { frameio.setError(null); dropImport() }}>Descartar</button>
          </div>
          {fetching}
        </div>
      )}
      {/* A new cut under cues timed against the old one: offered, going, or how it went. */}
      {(recut.offered || recut.job) && (
        <div className={s.swap}>
          {recut.job?.running ? (
            <span role="status">{recut.job.text}</span>
          ) : recut.job ? (
            <span className={recut.job.failed ? 'err' : undefined} role={recut.job.failed ? 'alert' : 'status'}>{recut.job.text}</span>
          ) : (
            <span>Vídeo nuevo. Si el montaje ha cambiado, los subtítulos siguen con los tiempos del anterior.</span>
          )}
          {!recut.job?.running && (
            <div className={s.idleActions}>
              {!recut.job && <button className="btn btn-primary" data-cmd={RECUT} onClick={recut.start}>Cuadrar los subtítulos</button>}
              {!!recut.job?.missing?.length && (
                <button className="btn" onClick={() => { setBlock(recut.job!.missing!); reveal(recut.job!.missing![0], 'jump') }}>
                  Ver los que no se oyen
                </button>
              )}
              <button className="btn btn-quiet" onClick={recut.close}>{recut.job ? 'Cerrar' : 'No hace falta'}</button>
            </div>
          )}
        </div>
      )}
      {/* For the palette, whenever there is something to cuadrar and nothing on screen offers it. */}
      {!recut.offered && !recut.job?.running && cues.length > 0 && (
        <span hidden><button data-cmd={RECUT} onClick={recut.start} /></span>
      )}
      <div className={`picture ${s.screen}`}>
        <video
          ref={videoRef}
          src={playback.url}
          preload="metadata"
          playsInline
          onLoadedMetadata={e => {
            if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration)
          }}
          onError={() => void recover()}
        />
        <Caption text={active?.text} />
      </div>
    </>
  ) : (
    <div className={s.idle}>
      <div className="empty">
        <span className="empty-title">Sin vídeo ni audio</span>
        <p>Carga el de la secuencia: se ve aquí con la cue encima, su onda sale abajo para cuadrar tiempos y se queda guardado con ella.</p>
        {frameio.offer && (
          <button className="btn btn-primary" aria-busy={frameio.busy || undefined} disabled={frameio.busy}
            onClick={() => void frameio.bring(frameio.offer!)}>Importar de Frame.io · {frameio.offer.name}</button>
        )}
        <div className={s.idleActions}>
          <button className={frameio.offer ? 'btn' : 'btn btn-primary'} aria-busy={loading || undefined} onClick={() => fileRef.current?.click()}>Cargar vídeo o audio</button>
          <button className="btn" aria-expanded={link !== null} disabled={frameio.busy} onClick={() => { frameio.setError(null); setLink(l => (l === null ? '' : null)) }}>Enlazar de Frame.io</button>
          {portal && <button className="btn" disabled={frameio.busy} onClick={fromPortal}>Del portal</button>}
        </div>
        {linkForm}
        {fetching}
      </div>
    </div>
  )

  return (
    <div className="transport">
      {screen && createPortal(viewer, screen)}

      {/* The bar's top edge: dragged, it gives the wave more or less room, and
          under half its smallest it folds, as a panel does in any editor. A
          double click folds or unfolds; so does ⏎, and ↑↓ resize. */}
      <div
        className="transport-grip"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Alto de la onda"
        aria-valuemin={0}
        aria-valuemax={MAX_HEIGHT}
        aria-valuenow={folded ? 0 : height}
        tabIndex={0}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          gripRef.current = { y: e.clientY, from: folded ? 0 : height }
        }}
        onPointerMove={e => {
          const grip = gripRef.current
          if (!grip) return
          const h = grip.from + (grip.y - e.clientY)
          // Folded on the way down, it keeps the height it had before the
          // drag, not whatever it passed through: unfolding brings that back.
          writeLayout(h < MIN_HEIGHT / 2 ? { height: grip.from || height, folded: true } : { height: h, folded: false })
        }}
        onPointerUp={e => {
          gripRef.current = null
          e.currentTarget.releasePointerCapture(e.pointerId)
        }}
        onDoubleClick={() => writeLayout({ height, folded: !folded })}
        onKeyDown={e => {
          if (e.key === 'Enter') writeLayout({ height, folded: !folded })
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown')
            writeLayout({ height: height + (e.key === 'ArrowUp' ? 16 : -16), folded: false })
          else return
          e.preventDefault()
        }}
      />

      <input
        ref={fileRef}
        type="file"
        accept="audio/*,video/*"
        hidden
        onChange={e => {
          const f = e.target.files?.[0]
          if (f) load(f)
        }}
      />

      <div className="transport-bar">
        <button
          className="btn"
          onClick={() => {
            transportRef.current = null
            setTransport(null)
            if (playing) stop()
            else play(1)
          }}
          disabled={!ready}
          aria-label={playing ? 'Pausa' : 'Reproducir'}
          data-cmd={playing ? 'Pausar' : 'Reproducir'}
          data-cmd-hint="Espacio"
        >
          {playing ? '❚❚' : '▶'}
        </button>

        <span className="transport-clock">
          <span ref={clockRef}>00:00:00,000</span>
          {ready && <span className="muted"> / {clockLabel(duration)}</span>}
        </span>

        {playing && transport && transport.speed !== 1 && (
          <span className="kbd">{speedLabel(transport)}</span>
        )}

        {/* Which file this is, here rather than under the picture: the viewer
            folds, and a WAV has no picture to put it under anyway. */}
        <span className="transport-file" title={playback?.filename} data-tone={failed || keeping?.failed ? 'danger' : undefined}>
          {!playback ? 'Sin vídeo ni audio' : failed ? 'Ese archivo no se pudo reproducir' : keeping?.text ?? playback.filename}
        </span>
        {/* Empty, the viewer already lays out every way in; with something playing, they live here. */}
        <span className={s.replace} ref={replaceRef}>
          <button className="btn btn-quiet" data-cmd={LOAD_MEDIA} aria-busy={loading || (keeping && !keeping.failed) || frameio.busy || undefined}
            aria-haspopup={playback ? 'dialog' : undefined} aria-expanded={playback ? replacing : undefined}
            onClick={() => {
              if (!playback) return fileRef.current?.click()
              frameio.setError(null)
              setLink(null)
              setReplacing(r => !r)
            }}>
            {playback ? 'Sustituir' : 'Cargar'}
          </button>
          {replacing && playback && (
            <div className={`menu ${s.replaceMenu}`} role="dialog" aria-label="Sustituir el vídeo o el audio">
              <span className="caps">Sustituir por</span>
              <button className="menu-item" onClick={() => { setReplacing(false); fileRef.current?.click() }}>Un archivo del ordenador…</button>
              {frameio.offer && (
                <button className="menu-item" disabled={frameio.busy} onClick={() => void bring(frameio.offer!)}>Importar de Frame.io · {frameio.offer.name}</button>
              )}
              {portal && <button className="menu-item" disabled={frameio.busy} onClick={fromPortal}>Un vídeo del portal de Keweke…</button>}
              <button className="menu-item" aria-expanded={link !== null} disabled={frameio.busy}
                onClick={() => { frameio.setError(null); setLink(l => (l === null ? '' : null)) }}>Un enlace de Frame.io…</button>
              {linkForm}
              {fetching}
            </div>
          )}
        </span>

        <div className="transport-tools">
          {!folded && (
            <>
              <button className="btn btn-quiet" onClick={() => changeZoom(zoom / ZOOM_STEP)} disabled={!ready} aria-label="Alejar">−</button>
              <span className="transport-zoom">{zoom.toFixed(1)}×</span>
              <button className="btn btn-quiet" onClick={() => changeZoom(zoom * ZOOM_STEP)} disabled={!ready} aria-label="Acercar">+</button>
            </>
          )}
          <button className="btn btn-quiet btn-icon" aria-label={folded ? 'Desplegar la onda' : 'Plegar la onda'}
            data-cmd={folded ? 'Desplegar la onda' : 'Plegar la onda'}
            aria-pressed={!folded} onClick={() => writeLayout({ height, folded: !folded })}><PanelBottomIcon /></button>
        </div>
      </div>

      <div
        ref={scrollRef}
        hidden={folded}
        onScroll={draw}
        onPointerDown={e => {
          const { x, y, at } = pointerAt(e)
          // Below clientHeight is the scrollbar, which is the browser's.
          if (!ready || e.button !== 0 || y > e.currentTarget.clientHeight) return
          e.currentTarget.setPointerCapture(e.pointerId)
          hoverRef.current = null

          if (y < RULER_H) {
            pressRef.current = { kind: 'ruler' }
            seek(at)
            return
          }
          const grab = hitTest(cues, x, y, e.currentTarget.clientWidth, currentView(), BAND)
          const index = grab ? cues[grab.index].index : null
          // Picking: shift takes the range from the cue already chosen, ⌘ or
          // Ctrl adds or drops one, shift over the wave draws a box.
          if (index !== null && (e.shiftKey || e.metaKey || e.ctrlKey)) {
            const from = block.at(-1) ?? selected
            setBlock(
              e.shiftKey && from !== null ? cuesBetween(cues, from, index)
              : picked.has(index) ? block.filter(n => n !== index) : [...block, index],
            )
            pressRef.current = null
            return
          }
          if (index === null && e.shiftKey) {
            pressRef.current = { kind: 'marquee', x, from: at, moved: false }
            return
          }
          pressRef.current =
            grab && grab.edge === 'body' && picked.has(index!) && picked.size > 1
              ? { kind: 'block', x, from: at, track: cues, index: index!, moved: false }
              : grab
                ? { kind: 'cue', grab, x, from: at, track: cues, moved: false }
                : { kind: 'wave', x, left: e.currentTarget.scrollLeft, moved: false }
        }}
        onPointerMove={e => {
          if (!ready) return
          const el = e.currentTarget
          const { x, y, at } = pointerAt(e)
          const press = pressRef.current

          if (!press) {
            // Only a cursor change, but it is the whole discoverability of the
            // feature: nothing else says these edges can be pulled, or that
            // the wave itself can be dragged along.
            const over = y < RULER_H ? null : hitTest(cues, x, y, el.clientWidth, currentView(), BAND)
            el.style.cursor = over
              ? over.edge === 'body' ? 'grab' : 'col-resize'
              : y >= RULER_H && el.scrollWidth > el.clientWidth ? 'grab' : 'pointer'
            hoverRef.current = y <= el.clientHeight ? x : null
            draw()
            return
          }

          if (press.kind === 'ruler') {
            seek(at)
            return
          }
          if (!press.moved) {
            if (Math.abs(x - press.x) < DRAG_PX) return
            press.moved = true
            // Marked once, on the first real move rather than on the press or
            // on each retime: a press that never moves is a click, and undoing
            // a click — or one pointer move — is undoing nothing anyone did.
            if (press.kind === 'cue' || press.kind === 'block') pushUndo()
          }

          if (press.kind === 'marquee') {
            marqueeRef.current = [press.from, at]
            setBlock(cuesWithin(cues, press.from, at))
            draw()
            return
          }
          if (press.kind === 'block') {
            el.style.cursor = 'grabbing'
            retimeMany(moveBlock(press.track, picked, at - press.from, { duration }))
            return
          }

          if (press.kind === 'wave') {
            // One to one: the second that was under the pointer stays under it.
            el.style.cursor = 'grabbing'
            el.scrollLeft = press.left - (x - press.x)
            return
          }

          const { grab, track } = press
          const cue = track[grab.index]
          const next =
            grab.edge === 'body'
              ? moveWhole(track, grab.index, at - press.from, { duration })
              : moveEdge(track, grab.index, grab.edge, at, { duration })

          if (next && (next.start !== cue.start || next.end !== cue.end)) {
            retimeSubtitle(cue.index, next.start, next.end)
          }
        }}
        onPointerUp={e => {
          const press = pressRef.current
          pressRef.current = null
          e.currentTarget.releasePointerCapture(e.pointerId)
          if (press?.kind === 'marquee') {
            marqueeRef.current = null
            draw()
          }
          // A block put down past other cues: the order follows the time, in
          // the same undo step as the move.
          if (press?.kind === 'block' && press.moved) reorderByTime()
          if (!press || press.kind === 'ruler' || press.moved) return
          // A press that never moved: the playhead goes where it landed, and a
          // cue pressed becomes the editor's selection, its row brought into view.
          seek(pointerAt(e).at)
          if (press.kind === 'cue' || press.kind === 'block') {
            setBlock([])
            reveal(press.kind === 'cue' ? press.track[press.grab.index].index : press.index, 'jump')
          }
        }}
        onPointerCancel={() => {
          pressRef.current = null
          marqueeRef.current = null
        }}
        onPointerLeave={() => {
          hoverRef.current = null
          draw()
        }}
        className={s.scroll}
        data-ready={ready || undefined}
        style={{ '--wave-h': `${height}px` } as CSSProperties}
      >
        {/* Empty, and there only to give the scrollbar something to measure. */}
        <div ref={trackRef} className={s.track} style={{ width: `${zoom * 100}%` }}>
          <canvas ref={canvasRef} className={s.canvas} />
        </div>
      </div>
    </div>
  )
}
