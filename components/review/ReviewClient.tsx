'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import CommentsPanel from '@/components/comments/CommentsPanel'
import { FoldIcon, PanelRightIcon, PopOutIcon, RedoIcon, ScreenIcon, UndoIcon } from '@/components/editor/icons'
import Player from '@/components/video/Player'
import { openPopout } from '@/components/video/popout'
import { api, send } from '@/lib/api'
import type { VersionSummary } from '@/lib/db/sequences'
import type { SuggestionRow } from '@/lib/db/suggestions'
import { knownSource, shortLang } from '@/lib/lang'
import { continuesRound, REVIEW_GUEST_HEADER, REVIEW_TOKEN_HEADER } from '@/lib/review/protocol'
import { readCues, srtToSec, wordDiff } from '@/lib/subtitles'
import type { TextEdit } from '@/lib/subtitles/data'
import type { ProjectComment } from '@/types/comment'
import type { Playback } from '@/types/media'
import type { Subtitle, TranslationStore } from '@/types/subtitle'

import s from './review.module.css'

/**
 * The review view: every language of a sequence side by side, cue by cue.
 *
 * This is how a client reads subtitles — not one SRT at a time, but cue 412 in
 * English beside cue 412 in Spanish, with the timecode next to both. It is the
 * same sheet `lib/subtitles/sheet.ts` exports, made live: a cell can be
 * commented on, and (when the link allows it) rewritten in place.
 *
 * Deliberately not the editor. No store, no undo, no timeline: what the client
 * changes is the words, one line at a time, and every change lands on the
 * server on its own within a couple of seconds. The same component serves the
 * team, who arrive with a session, and the client, who arrives with a token —
 * the token travels in a header on every request when it is there.
 *
 * With the picture beside the sheet when the sequence has one: the line under
 * the footage is the language whose header was pressed — the first
 * translation until then — and a click on a row's timecode takes the footage
 * there. The picture folds away, or moves to a window of its own.
 *
 * Every language has a column, and a column folds to a strip. When more are
 * open than fit, the sheet folds the ones touched longest ago, never the one
 * on the picture: a sheet that scrolls sideways hides the language being
 * compared, and that is the one thing a review is for.
 */

export interface ReviewProps {
  /** Present when this view was opened through a review link. */
  token?: string
  /** Who the guest is, for a view with no cookie to say it: one inside Keweke's portal. */
  guestToken?: string
  /** Whose notes carry a delete button, and how to greet them. */
  self: { userId?: string; guestId?: string; name: string }
  canEdit: boolean
  /**
   * Restoring a version rewrites the whole track — the team's call, never a
   * client's, and within the team the sequence administrator's.
   */
  canRestore: boolean
  /**
   * Why the reader may not apply or discard the client's proposals, when they
   * may not: only the sequence's administrator settles them (lib/sequence-admin.ts).
   */
  settleRefusal?: string
  /** Where the project is: the crumb before the sequence's name. None for a link to one sequence. */
  back?: string
  project: { name: string }
  sequence: {
    id: string
    name: string
    version: number
    sourceLang: string | null
    /** The order the productora works in; jsonb keeps keys in its own. */
    targetLangs: string[]
    subtitles: Subtitle[]
    translations: TranslationStore
  }
  comments: ProjectComment[]
  versions: VersionSummary[]
  /**
   * What clients have proposed and the team has not applied yet. A client sees
   * the sheet with these over the team's words; the team sees them in the
   * Feedback panel, where «Aplicar feedback» takes them in.
   */
  suggestions: SuggestionRow[]
  /** The sequence's upload, signed on the server; null when it has none. */
  playback: Playback | null
  /** A cue to scroll to on arrival — the one an email was about. */
  focusCue?: number
  /** When this client last pressed «Enviar revisión», while nothing of theirs has changed since. */
  sent?: string | null
}

/** Saves wait this long after the last change, so a sentence typed across two cells is one request. */
const FLUSH_MS = 1500
const SOURCE = 'source'

type Cues = { subtitles: Subtitle[]; translations: TranslationStore }

const applyLocally = (cues: Cues, edit: TextEdit): Cues => {
  const rewrite = (subs: Subtitle[]) => subs.map(c => (c.index === edit.index ? { ...c, text: edit.text } : c))
  return edit.lang === SOURCE
    ? { ...cues, subtitles: rewrite(cues.subtitles) }
    : { ...cues, translations: { ...cues.translations, [edit.lang]: rewrite(cues.translations[edit.lang] ?? []) } }
}

/** The client's lines over the team's; later proposals for the same line last, as the server orders them. */
const overlay = (cues: Cues, list: SuggestionRow[]): Cues =>
  list.reduce((c, p) => applyLocally(c, { lang: p.lang, index: p.cue_index, text: p.text }), cues)

const cellKey = (index: number, lang: string) => `${index}|${lang}`

// The sheet's columns, in px: the number, the time (with hours when the
// footage runs past one), a language at its narrowest, a folded one.
const NUM = 56
const TC = 92
const TC_HOURS = 116
const MIN_COL = 220
const STRIP = 40
/** Below this the sheet is blocks, not columns (the container query in review.module.css). */
const BLOCKS = 640

/** v01, v02…: the numbered versions «Aplicar feedback» makes. Null for an ordinary save. */
const vLabel = (v: { milestone: number | null }) => (v.milestone ? `v${String(v.milestone).padStart(2, '0')}` : null)

const when = (iso: string) =>
  new Date(iso).toLocaleString('es-ES', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export default function ReviewClient(props: ReviewProps) {
  const { token, guestToken, self, canEdit, canRestore, settleRefusal, back, project, sequence, playback, focusCue } = props
  const router = useRouter()

  // A client's corrections are proposals (lib/db/suggestions.ts): they see them
  // on the sheet, the team's words stay underneath until the team applies them.
  const proposing = Boolean(self.guestId)
  const [suggestions, setSuggestions] = useState(props.suggestions)
  const [cues, setCues] = useState<Cues>(() => {
    const real = { subtitles: sequence.subtitles, translations: sequence.translations }
    return proposing ? overlay(real, props.suggestions) : real
  })
  const [version, setVersion] = useState(sequence.version)
  const [comments, setComments] = useState(props.comments)
  const [versions, setVersions] = useState(props.versions)

  const langs = useMemo(() => {
    const present = Object.keys(cues.translations)
    const ordered = sequence.targetLangs.filter(l => present.includes(l))
    return [SOURCE, ...ordered, ...present.filter(l => !ordered.includes(l))]
  }, [cues.translations, sequence.targetLangs])
  // The columns are named as the editor's tabs are: the code, and «original»
  // on the source while its language is known.
  const label = (lang: string) => {
    if (lang !== SOURCE) return shortLang(lang)
    const src = knownSource(sequence.sourceLang)
    return src ? `${shortLang(src)} · original` : 'Original'
  }

  // The strip's name: the code alone, which fits in it.
  const short = (lang: string) => {
    if (lang !== SOURCE) return shortLang(lang)
    const src = knownSource(sequence.sourceLang)
    return src ? shortLang(src) : 'Orig'
  }

  // Which columns are open: the ones wanted, the one touched last first, as
  // many as fit. The language on the picture goes first while two fit.
  const [wanted, setWanted] = useState<string[]>(() => langs)
  const [onPicture, setOnPicture] = useState(() => langs[1] ?? SOURCE)
  const [timeOpen, setTimeOpen] = useState(true)
  const sheetRef = useRef<HTMLDivElement>(null)
  const [sheetWidth, setSheetWidth] = useState<number | null>(null)
  useEffect(() => {
    const el = sheetRef.current
    if (!el) return
    const watch = new ResizeObserver(([entry]) => setSheetWidth(entry.contentRect.width))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const hours = useMemo(() => cues.subtitles.some(c => srtToSec(c.end) >= 3600), [cues.subtitles])
  const tcWidth = timeOpen ? (hours ? TC_HOURS : TC) : STRIP
  // In blocks, a phone, width is no limit but height is: the original and the
  // language being compared, as many lines a cue as before columns folded.
  const fit = sheetWidth === null
    ? langs.length
    : sheetWidth <= BLOCKS
      ? 2
      : Math.max(1, Math.floor((sheetWidth - NUM - tcWidth - langs.length * STRIP) / (MIN_COL - STRIP)))
  const first = props.playback && fit > 1 && wanted.includes(onPicture)
    ? [onPicture, ...wanted.filter(l => l !== onPicture)]
    : wanted
  const openCols = new Set(first.slice(0, fit))
  // From the order on screen, not the one stored: pressing a column that is
  // open moves nothing else, and the one that gives way is the one touched
  // longest ago.
  const unfold = (lang: string) => setWanted([lang, ...first.filter(l => l !== lang)])
  const fold = (lang: string) => setWanted(first.filter(l => l !== lang))

  const [filter, setFilter] = useState<'all' | 'open' | 'edited'>('all')
  const [openCue, setOpenCue] = useState<{ index: number; lang: string | null } | null>(null)
  const [editing, setEditing] = useState<{ index: number; lang: string } | null>(null)

  // What has not reached the server yet, keyed by cell so a cell edited twice
  // sends once.
  const pending = useRef(new Map<string, TextEdit>())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [saving, setSaving] = useState(false)
  const [unsaved, setUnsaved] = useState(0)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [edited, setEdited] = useState(() =>
    new Set<string>(proposing ? props.suggestions.map(p => cellKey(p.cue_index, p.lang)) : []))

  // «Enviar revisión»: the client's way of saying they are done. Anything they
  // change afterwards makes it sendable again.
  const [sentAt, setSentAt] = useState(props.sent ?? null)
  const [sentNote, setSentNote] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const unsend = () => { setSentAt(null); setSentNote(null) }

  const authHeaders = useMemo(() => {
    const h: Record<string, string> = {}
    if (token) h[REVIEW_TOKEN_HEADER] = token
    if (guestToken) h[REVIEW_GUEST_HEADER] = guestToken
    return h
  }, [token, guestToken])

  // ── Text by cue, per language ──────────────────────────────────────────────
  const byLang = useMemo(() => {
    const out: Record<string, Map<number, string>> = {}
    for (const lang of langs) {
      const track = lang === SOURCE ? cues.subtitles : cues.translations[lang] ?? []
      out[lang] = new Map(track.map(c => [c.index, c.text]))
    }
    return out
  }, [cues, langs])

  // What the team had on each line when the page opened: where «volver al
  // original» takes a line back to.
  const original = useMemo(() => {
    const out: Record<string, Map<number, string>> = { [SOURCE]: new Map(sequence.subtitles.map(c => [c.index, c.text])) }
    for (const [lang, track] of Object.entries(sequence.translations)) out[lang] = new Map(track.map(c => [c.index, c.text]))
    return out
  }, [sequence.subtitles, sequence.translations])

  // Open notes per cell, and per cue for the ones written on no language.
  const openOn = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of comments) {
      if (c.resolved) continue
      const key = `${c.cue_index}|${c.lang ?? ''}`
      m.set(key, (m.get(key) ?? 0) + 1)
    }
    return m
  }, [comments])
  const totalOn = useMemo(() => {
    const m = new Map<number, number>()
    for (const c of comments) m.set(c.cue_index, (m.get(c.cue_index) ?? 0) + 1)
    return m
  }, [comments])

  const cuesWithOpen = useMemo(() => {
    const set = new Set<number>()
    for (const c of comments) if (!c.resolved) set.add(c.cue_index)
    return set
  }, [comments])
  const cuesEdited = useMemo(() => {
    const set = new Set<number>()
    for (const key of edited) set.add(Number(key.split('|')[0]))
    return set
  }, [edited])

  const rows = cues.subtitles.filter(c =>
    filter === 'open' ? cuesWithOpen.has(c.index) : filter === 'edited' ? cuesEdited.has(c.index) : true,
  )

  // ── Saving ─────────────────────────────────────────────────────────────────
  // The timer calls whatever `flush` is by the time it fires, not the one that
  // was current when it was set — otherwise a save scheduled before the version
  // changed would send the old version and be refused.
  const flushRef = useRef<() => void>(() => {})
  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => flushRef.current(), FLUSH_MS)
  }, [])

  const flush = useCallback(async () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    const edits = [...pending.current.values()]
    if (!edits.length || saving) return
    setSaving(true)
    setError(null)

    const r = await send<{ sequence?: { version: number }; suggestions?: SuggestionRow[] }>(
      `/api/sequences/${sequence.id}/edits`, { version, edits }, 'POST', authHeaders)
    setSaving(false)

    if (r.status === 409) {
      // Somebody saved a different shape underneath us. Nothing sent is lost
      // from the screen, but nothing more should be tried against this version.
      setConflict(true)
      return
    }
    if (!r.ok) {
      setError(r.error)
      return
    }
    // Only what went out is cleared: a cell edited while the request was in
    // flight stays pending for the next one.
    for (const e of edits) {
      const key = `${e.index}|${e.lang}`
      if (pending.current.get(key) === e) pending.current.delete(key)
    }
    setUnsaved(pending.current.size)
    // A guest's answer is every pending proposal, a member's the saved sequence.
    const proposed = r.json.suggestions
    if (proposed) {
      setSuggestions(proposed)
      setEdited(new Set([...proposed.map(p => cellKey(p.cue_index, p.lang)), ...pending.current.keys()]))
    }
    if (r.json.sequence) setVersion(r.json.sequence.version)
    if (pending.current.size) schedule()
  }, [authHeaders, saving, schedule, sequence.id, version])

  useEffect(() => {
    flushRef.current = () => void flush()
  }, [flush])

  // A row lit for a moment: the one an email was about, or one just undone.
  const [highlight, setHighlight] = useState<number | null>(focusCue ?? null)

  /** One line's new words: on screen at once, on the server within seconds. */
  function write(lang: string, index: number, text: string) {
    const edit: TextEdit = { lang, index, text }
    const key = cellKey(index, lang)
    unsend()
    setCues(c => applyLocally(c, edit))
    pending.current.set(key, edit)
    setUnsaved(pending.current.size)
    // Back to the team's words, the line is no longer a correction.
    setEdited(set => {
      const next = new Set(set)
      if (text === original[lang]?.get(index)) next.delete(key)
      else next.add(key)
      return next
    })
    schedule()
  }

  // ── Undo ───────────────────────────────────────────────────────────────────
  // Every line corrected here can be taken back, the newest first, with ⌘Z or
  // the arrow in the bar. What is typed is saved within seconds, so without
  // this a slip had to be retyped from memory. Going back is one more
  // correction, and one that matches the team's words withdraws the proposal
  // (lib/db/suggestions.ts). Inside a text box ⌘Z is the box's own: letters.
  type Step = { lang: string; index: number; before: string; after: string }
  const [past, setPast] = useState<Step[]>([])
  const [future, setFuture] = useState<Step[]>([])

  function commit(lang: string, index: number, text: string) {
    setEditing(null)
    const before = byLang[lang]?.get(index)
    if (before === undefined || before === text) return
    setPast(p => [...p, { lang, index, before, after: text }])
    setFuture([])
    write(lang, index, text)
  }

  /** The line that changed, in sight for a moment: it may be off screen, or in a folded column. */
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  function reveal(step: Step) {
    if (!openCols.has(step.lang)) unfold(step.lang)
    setHighlight(step.index)
    requestAnimationFrame(() => document.getElementById(`cue-${step.index}`)?.scrollIntoView({ block: 'nearest' }))
    if (flashTimer.current) clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => setHighlight(null), 1500)
  }
  function undo() {
    const step = past.at(-1)
    if (!step || conflict) return
    setPast(p => p.slice(0, -1))
    setFuture(f => [...f, step])
    write(step.lang, step.index, step.before)
    reveal(step)
  }
  function redo() {
    const step = future.at(-1)
    if (!step || conflict) return
    setFuture(f => f.slice(0, -1))
    setPast(p => [...p, step])
    write(step.lang, step.index, step.after)
    reveal(step)
  }
  const keys = useRef({ undo, redo })
  useEffect(() => { keys.current = { undo, redo } })
  useEffect(() => {
    if (!canEdit) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const k = e.key.toLowerCase()
      const again = (k === 'z' && e.shiftKey) || (k === 'y' && e.ctrlKey && !e.shiftKey)
      if (k !== 'z' && !again) return
      if ((e.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')) return
      e.preventDefault()
      if (again) keys.current.redo()
      else keys.current.undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canEdit])

  async function submitReview() {
    setSending(true)
    setError(null)
    // What is still waiting to be saved goes first: the team is told about it.
    if (pending.current.size) await flush()
    if (pending.current.size) { setSending(false); return }
    const r = await send<{ at: string; repeat: boolean; proposals: number; comments: number }>(
      `/api/sequences/${sequence.id}/submissions`, {}, 'POST', authHeaders)
    setSending(false)
    if (!r.ok) { setError(r.error); return }
    const { proposals, comments: notes } = r.json
    const parts = [
      proposals ? plural(proposals, 'corrección', 'correcciones') : '',
      notes ? plural(notes, 'comentario nuevo', 'comentarios nuevos') : '',
    ].filter(Boolean)
    setSentAt(r.json.at)
    setSentNote(r.json.repeat
      ? 'Ya la habías enviado y no has cambiado nada desde entonces.'
      : `Revisión enviada: el equipo ha recibido un aviso ${parts.length ? `con ${parts.join(' y ')}` : 'de que no propones cambios'}. Si cambias algo más, vuelve a enviarla.`)
  }

  useEffect(() => {
    if (!unsaved) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [unsaved])

  // ── The picture ────────────────────────────────────────────────────────────
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playingCue, setPlayingCue] = useState<number | null>(null)
  const overlayLang = onPicture
  const overlayCues = overlayLang === SOURCE ? cues.subtitles : (cues.translations[overlayLang] ?? [])
  const seekTo = (cue: Subtitle) => {
    const video = videoRef.current
    if (!video) return
    video.currentTime = srtToSec(cue.start)
  }
  const showOnPicture = (lang: string) => { setOnPicture(lang); unfold(lang) }

  // Folded, the picture stays mounted — paused, where it was. In a window of
  // its own it is another element, so it is told where to pick up, and the
  // same when it comes back.
  const [videoFolded, setVideoFolded] = useState(false)
  const [popup, setPopup] = useState<Window | null>(null)
  const [resume, setResume] = useState<{ time: number; playing: boolean } | null>(null)
  const here = () => {
    const v = videoRef.current
    return v ? { time: v.currentTime, playing: !v.paused } : null
  }
  const foldVideo = () => { videoRef.current?.pause(); setVideoFolded(true) }
  function popOut() {
    const win = openPopout(`Vídeo · ${sequence.name}`)
    if (!win) {
      setError('El navegador no ha dejado abrir otra ventana: permite las ventanas emergentes de esta página y vuelve a probar.')
      return
    }
    setResume(here())
    setVideoFolded(false)
    setPopup(win)
  }
  function dock() {
    setResume(here())
    popup?.close()
    setPopup(null)
  }
  useEffect(() => {
    if (!popup) return
    // Closed from its own title bar, the picture comes back beside the sheet.
    const back = () => {
      const v = videoRef.current
      setResume(v ? { time: v.currentTime, playing: !v.paused } : null)
      setPopup(null)
    }
    const poll = setInterval(() => { if (popup.closed) setPopup(null) }, 1000)
    const leave = () => popup.close()
    popup.addEventListener('pagehide', back)
    window.addEventListener('pagehide', leave)
    return () => {
      clearInterval(poll)
      popup.removeEventListener('pagehide', back)
      window.removeEventListener('pagehide', leave)
      popup.close()
    }
  }, [popup])

  // ── Arriving from an email ─────────────────────────────────────────────────
  useEffect(() => {
    if (focusCue === undefined) return
    document.getElementById(`cue-${focusCue}`)?.scrollIntoView({ block: 'center' })
    const t = setTimeout(() => setHighlight(null), 4000)
    return () => clearTimeout(t)
  }, [focusCue])

  // ── History ────────────────────────────────────────────────────────────────
  const [historyOpen, setHistoryOpen] = useState(false)
  // A version is a round of feedback (v01, v02…). The autosaves in between are
  // the team's safety net, folded away; a client is never sent them.
  const numbered = versions.filter(v => v.milestone !== null)
  const autosaves = versions.filter(v => v.milestone === null)
  const [autosavesOpen, setAutosavesOpen] = useState(false)
  const [picked, setPicked] = useState<{ summary: VersionSummary; cues: Cues } | null>(null)
  const [loadingVersion, setLoadingVersion] = useState<string | null>(null)

  async function pick(v: VersionSummary) {
    setLoadingVersion(v.id)
    const r = await api<{ version: { data: unknown } }>(`/api/sequences/${sequence.id}/versions/${v.id}`, { headers: authHeaders })
    setLoadingVersion(null)
    if (!r.ok) { setError(r.error); return }
    setPicked({ summary: v, cues: readCues(r.json.version.data) })
  }

  const versionRow = (v: VersionSummary) => (
    <button
      key={v.id}
      className={`row ${s.version}`}
      aria-pressed={picked?.summary.id === v.id}
      onClick={() => void pick(v)}
    >
      <span className={s.vn}>{vLabel(v) ?? '·'}</span>
      <span className={s.vAuthor}>
        {v.author_name ?? 'Alguien'}
        {v.guest_id && <span className="muted"> · cliente</span>}
      </span>
      {loadingVersion === v.id && <span className="spinner" />}
      <span className={`muted ${s.vWhen}`} suppressHydrationWarning>{when(v.created_at)}</span>
      {v.note && <span className={`muted ${s.vNote}`}>{v.note}</span>}
    </button>
  )

  async function refreshVersions() {
    const r = await api<{ versions?: VersionSummary[] }>(`/api/sequences/${sequence.id}/versions`, { headers: authHeaders })
    if (r.ok) setVersions(r.json.versions ?? [])
  }

  /** Every cue whose words differ between the picked version and what is on screen now. */
  const changes = useMemo(() => {
    if (!picked) return []
    const out: { lang: string; index: number; before: string; after: string }[] = []
    const allLangs = new Set([...langs, ...Object.keys(picked.cues.translations)])
    for (const lang of [SOURCE, ...[...allLangs].filter(l => l !== SOURCE)]) {
      const then = new Map(
        (lang === SOURCE ? picked.cues.subtitles : picked.cues.translations[lang] ?? []).map(c => [c.index, c.text]),
      )
      const now = byLang[lang] ?? new Map<number, string>()
      for (const index of new Set([...then.keys(), ...now.keys()])) {
        const before = then.get(index) ?? ''
        const after = now.get(index) ?? ''
        if (before !== after) out.push({ lang, index, before, after })
      }
    }
    return out.sort((a, b) => a.index - b.index)
  }, [picked, byLang, langs])

  async function restore() {
    if (!picked || !canRestore) return
    const name = vLabel(picked.summary)
    if (!confirm(`¿Dejar toda la secuencia como ${name ? `en la ${name}` : `estaba el ${when(picked.summary.created_at)}`}? Se guarda como una versión nueva.`)) return
    const r = await send(`/api/sequences/${sequence.id}`, {
      data: picked.cues,
      // The cues come back; the settings and the portal link stay as they are now.
      restore: true,
      version,
      note: name ? `Restaurada la ${name}` : `Restaurada la versión del ${when(picked.summary.created_at)}`,
    }, 'PATCH', authHeaders)
    if (r.status === 409) { setConflict(true); return }
    if (!r.ok) { setError(r.error); return }

    router.refresh()
  }

  // ── Feedback (the team) ────────────────────────────────────────────────────
  // Open on arrival when there is something to apply: that is what brings the
  // team here from the editor's «Feedback del cliente».
  const [feedbackOpen, setFeedbackOpen] = useState(!proposing && props.suggestions.length > 0)
  const [applying, setApplying] = useState(false)
  const proposedOn = useMemo(() => new Map(suggestions.map(p => [cellKey(p.cue_index, p.lang), p])), [suggestions])
  const lastMilestone = numbered[0]
  const nextLabel = vLabel({ milestone: Math.max(lastMilestone?.milestone ?? 0, 1) + 1 })
  // Applied again within the round (another language, say), it lands in the same version.
  const addsTo = lastMilestone && continuesRound(versions, self.userId) ? vLabel(lastMilestone) : null

  // By language, or all of them, and «Aplicar feedback» takes what is shown:
  // a language filtered out stays pending. Applied one after another, they
  // still make one version (continuesRound).
  const [feedbackLang, setFeedbackLang] = useState<string | null>(null)
  const feedbackLangs = langs
    .map(l => [l, suggestions.filter(p => p.lang === l).length] as const)
    .filter(([, n]) => n > 0)
  const shownLang = feedbackLangs.some(([l]) => l === feedbackLang) ? feedbackLang : null
  const shownSuggestions = shownLang ? suggestions.filter(p => p.lang === shownLang) : suggestions

  // A proposal leads to its line: the one under the pointer, else the last one
  // gone to, lights its cell in the sheet.
  const [pointedProposal, setPointedProposal] = useState<string | null>(null)
  const [currentProposal, setCurrentProposal] = useState<string | null>(null)
  // A card discarded under the pointer never says it was left: one gone gives way.
  const litCell = feedbackOpen
    ? [pointedProposal, currentProposal].find(k => k !== null && proposedOn.has(k)) ?? null
    : null

  function goToProposal(p: SuggestionRow) {
    setCurrentProposal(cellKey(p.cue_index, p.lang))
    const cue = cues.subtitles.find(c => c.index === p.cue_index)
    if (!cue) return
    if (!rows.includes(cue)) setFilter('all')
    if (!openCols.has(p.lang)) unfold(p.lang)
    requestAnimationFrame(() => document.getElementById(`cue-${p.cue_index}`)?.scrollIntoView({ block: 'center' }))
    seekTo(cue)
  }

  async function discard(p: SuggestionRow) {
    const r = await api(`/api/sequences/${sequence.id}/feedback/${p.id}`, { method: 'DELETE' })
    if (!r.ok && r.status !== 404) { setError(r.error); return }
    setSuggestions(list => list.filter(x => x.id !== p.id))
  }

  async function applyFeedback() {
    setApplying(true)
    const r = await send(`/api/sequences/${sequence.id}/feedback`, { ids: shownSuggestions.map(p => p.id) })
    setApplying(false)
    if (!r.ok) { setError(r.error); return }
    // A new sequence version remounts the view (key) with the words and history the server now has.
    router.refresh()
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  const cols = [NUM, tcWidth].map(w => `${w}px`)
    .concat(langs.map(l => (openCols.has(l) ? `minmax(${MIN_COL}px, 1fr)` : `${STRIP}px`)))
    .join(' ')
  const status = saving ? 'Guardando…' : unsaved ? `${unsaved} sin guardar`
    : !canEdit ? 'Solo lectura'
      : !proposing ? 'Guardado'
        : suggestions.some(p => p.guest_id === self.guestId) ? 'Propuestas guardadas' : 'Sin propuestas'

  return (
    <div className={`${s.page} ${s.app}`}>
      {openCue && (
        <CommentsPanel
          sequenceId={sequence.id}
          cueIndex={openCue.index}
          lang={openCue.lang}
          comments={comments}
          onChange={list => { setComments(list); if (proposing) unsend() }}
          isMine={c => (self.userId ? c.author_id === self.userId : c.guest_id === self.guestId)}
          authHeaders={authHeaders}
          onClose={() => setOpenCue(null)}
        />
      )}

      <header className="topbar">
        {/* A client has nowhere else to go; the team's brand leads home. */}
        {token ? <span className="brand">captio</span> : <Link href="/dashboard" className="brand">captio</Link>}
        <span className="topbar-sep" />
        <nav className="crumbs" aria-label="Dónde estás">
          {back ? <Link href={back}>{project.name}</Link> : <span>{project.name}</span>}
          <span>/</span>
          <span>{sequence.name}</span>
        </nav>
        {lastMilestone && (
          <span className="kbd" title={lastMilestone.note ?? undefined}>
            {/* By the sequence's counter, not by the list: a client's list has no autosaves to tell */}
            {vLabel(lastMilestone)}{lastMilestone.version === null || lastMilestone.version === version ? '' : ' · con cambios'}
          </span>
        )}
        <span className={s.state} data-dirty={unsaved > 0 || undefined}>{status}</span>
        <div className={s.headEnd}>
          {!proposing && suggestions.length > 0 && (
            <button className="btn" aria-pressed={feedbackOpen} onClick={() => { setFeedbackOpen(o => !o); setHistoryOpen(false) }}>
              Feedback · {suggestions.length}
            </button>
          )}
          <button
            className="btn"
            aria-pressed={historyOpen}
            onClick={() => { setHistoryOpen(o => !o); setFeedbackOpen(false); if (!historyOpen) void refreshVersions() }}
          >
            Versiones{numbered.length ? ` · ${numbered.length}` : ''}
          </button>
          <span className={s.who}>{self.name}</span>
          {proposing && (
            <button
              className="btn btn-primary"
              title="Avisa al equipo de que has terminado. Lo que corriges y comentas ya se guarda solo."
              aria-busy={sending || undefined}
              disabled={sending || saving || conflict || Boolean(sentAt)}
              onClick={() => void submitReview()}
            >
              {sentAt ? `✓ Enviada · ${when(sentAt)}` : 'Enviar revisión'}
            </button>
          )}
        </div>
      </header>

      {/* Which rows, and where the picture is. The columns fold in their own headers. */}
      <div className={s.bar}>
        <div className="seg" role="group" aria-label="Qué filas enseñar">
          <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Todas · {cues.subtitles.length}</button>
          <button aria-pressed={filter === 'open'} onClick={() => setFilter('open')}>Con notas abiertas · {cuesWithOpen.size}</button>
          <button aria-pressed={filter === 'edited'} onClick={() => setFilter('edited')}>Corregidas · {cuesEdited.size}</button>
        </div>
        {canEdit && (
          <>
            <button
              className="btn btn-quiet btn-icon"
              aria-label="Deshacer la última corrección"
              title={past.length ? `Deshacer la línea ${past[past.length - 1].index} (⌘Z · Ctrl+Z)` : 'Nada que deshacer'}
              disabled={!past.length || conflict}
              onClick={undo}
            >
              <UndoIcon />
            </button>
            <button
              className="btn btn-quiet btn-icon"
              aria-label="Rehacer la corrección"
              title={future.length ? `Rehacer la línea ${future[future.length - 1].index} (⇧⌘Z · Ctrl+Y)` : 'Nada que rehacer'}
              disabled={!future.length || conflict}
              onClick={redo}
            >
              <RedoIcon />
            </button>
          </>
        )}
        <span className={s.spacer} />
        {playback && (popup ? (
          <button className="btn btn-quiet" onClick={dock}><PopOutIcon />En otra ventana · traer aquí</button>
        ) : (
          <button
            className="btn btn-quiet"
            aria-pressed={!videoFolded}
            title={videoFolded ? 'Mostrar el vídeo' : 'Plegar el vídeo'}
            onClick={() => (videoFolded ? setVideoFolded(false) : foldVideo())}
          >
            <PanelRightIcon />Vídeo
          </button>
        ))}
      </div>

      {proposing && !sentNote && (
        <p className={s.proposeNote}>
          {canEdit
            ? 'Lo que corrijas queda como propuesta hasta que el equipo la aplique; las líneas propuestas llevan una marca a la izquierda. Si te equivocas, ⌘Z (Ctrl+Z) o la flecha de arriba lo deshacen, y ↺ devuelve una línea a como estaba. '
            : 'Comenta cualquier línea con su «+». '}
          Todo se guarda solo. {sentAt
            ? 'Ya enviaste la revisión; si cambias algo más, vuelve a enviarla.'
            : 'Cuando termines, pulsa «Enviar revisión» para avisar al equipo.'}
        </p>
      )}
      {sentNote && <p className={s.sent} role="status">✓ {sentNote}</p>}
      {conflict && (
        <div className={s.notice} role="alert">
          Alguien guardó esta secuencia después de que la abrieras. Recarga para ver su versión: lo que no
          hayas guardado aquí se pierde.
          <button className="btn" onClick={() => router.refresh()}>Recargar</button>
        </div>
      )}
      {error && !conflict && (
        <div className={s.notice} role="alert">
          {error}
          {unsaved > 0 && <button className="btn" onClick={() => void flush()}>Reintentar</button>}
        </div>
      )}

      <div className={s.body}>
        {/* The sheet */}
        <div ref={sheetRef} className={s.sheet} style={{ '--cols': cols } as CSSProperties}>
          <div className={s.sheetHead}>
            <span className={s.hNum}>#</span>
            {timeOpen ? (
              <div className={s.colHead}>
                <span className={s.colName}>in</span>
                <button className={`btn btn-quiet btn-icon ${s.fold}`} aria-label="Plegar los tiempos" title="Plegar los tiempos" onClick={() => setTimeOpen(false)}>
                  <FoldIcon />
                </button>
              </div>
            ) : (
              <button className={s.strip} aria-label="Desplegar los tiempos" title="Desplegar los tiempos" onClick={() => setTimeOpen(true)}>in</button>
            )}
            {langs.map(lang => {
              const shown = Boolean(playback) && lang === overlayLang
              return openCols.has(lang) ? (
                <div key={lang} className={s.colHead} data-picture={shown || undefined}>
                  {playback ? (
                    <button
                      className={s.colName}
                      aria-pressed={shown}
                      title={shown ? 'Es el idioma que sale en el vídeo' : 'Ver este idioma en el vídeo'}
                      onClick={() => showOnPicture(lang)}
                    >
                      <ScreenIcon />{label(lang)}
                    </button>
                  ) : (
                    <span className={s.colName}>{label(lang)}</span>
                  )}
                  <button className={`btn btn-quiet btn-icon ${s.fold}`} aria-label={`Plegar ${label(lang)}`} title={`Plegar ${label(lang)}`} onClick={() => fold(lang)}>
                    <FoldIcon />
                  </button>
                </div>
              ) : (
                <button
                  key={lang}
                  className={s.strip}
                  data-picture={shown || undefined}
                  aria-label={`Desplegar ${label(lang)}`}
                  title={`Desplegar ${label(lang)}${shown ? ' · sale en el vídeo' : ''}`}
                  onClick={() => unfold(lang)}
                >
                  {short(lang)}
                </button>
              )
            })}
          </div>

          {rows.length === 0 && (
            <div className={`empty ${s.emptySheet}`}>
              <span className="empty-title">
                {filter === 'all' ? 'Esta secuencia no tiene subtítulos todavía' : 'Ninguna fila coincide con este filtro'}
              </span>
            </div>
          )}

          {rows.map(cue => {
            const cueOpen = openOn.get(`${cue.index}|`) ?? 0
            const total = totalOn.get(cue.index) ?? 0
            return (
              <div
                key={cue.index}
                id={`cue-${cue.index}`}
                className={s.row}
                data-highlight={highlight === cue.index || undefined}
                data-playing={playingCue === cue.index || undefined}
              >
                <div className={s.n}>
                  {cue.index}
                  <button
                    className={`badge${total ? '' : ` ${s.quiet}`}`}
                    data-unread={cueOpen > 0 || undefined}
                    title={total ? `${plural(total, 'comentario', 'comentarios')} en este cue` : 'Comentar este cue'}
                    aria-label={total ? `${plural(total, 'comentario', 'comentarios')} en el cue ${cue.index}` : `Comentar el cue ${cue.index}`}
                    onClick={() => setOpenCue({ index: cue.index, lang: null })}
                  >
                    {total || '+'}
                  </button>
                </div>
                {timeOpen ? (
                  <button
                    className={s.tc}
                    disabled={!playback}
                    title={`${cue.start} → ${cue.end}${playback ? ' · ir a este punto del vídeo' : ''}`}
                    onClick={() => seekTo(cue)}
                  >
                    {hours ? cue.start : cue.start.slice(3)}
                  </button>
                ) : (
                  <div className={s.cell} data-folded onClick={() => setTimeOpen(true)} />
                )}
                {langs.map(lang => {
                  if (!openCols.has(lang)) {
                    // A strip: no words, but a line still says it was corrected.
                    return (
                      <div
                        key={lang}
                        className={s.cell}
                        data-folded
                        data-edited={edited.has(cellKey(cue.index, lang)) || undefined}
                        data-proposed={!proposing && proposedOn.has(cellKey(cue.index, lang)) ? '' : undefined}
                        data-lit={litCell === cellKey(cue.index, lang) || undefined}
                        onClick={() => unfold(lang)}
                      />
                    )
                  }
                  const text = byLang[lang]?.get(cue.index)
                  const isEditing = editing?.index === cue.index && editing.lang === lang
                  const open = openOn.get(`${cue.index}|${lang === SOURCE ? '' : lang}`) ?? 0
                  const editable = canEdit && text !== undefined && !isEditing
                  const proposal = proposing ? undefined : proposedOn.get(cellKey(cue.index, lang))
                  const was = original[lang]?.get(cue.index)
                  const changed = canEdit && text !== undefined && was !== undefined && text !== was
                  return (
                    <div
                      key={lang}
                      className={s.cell}
                      // Where the sheet is too narrow for columns, each cell says its language (review.module.css)
                      data-lang={label(lang)}
                      data-empty={text === undefined || undefined}
                      data-editable={editable || undefined}
                      data-edited={edited.has(cellKey(cue.index, lang)) || undefined}
                      data-proposed={proposal ? '' : undefined}
                      data-lit={litCell === cellKey(cue.index, lang) || undefined}
                      data-picture={(Boolean(playback) && lang === overlayLang) || undefined}
                      title={proposal ? `Propuesta de ${proposal.author_name}: ${proposal.text}` : undefined}
                      onClick={() => {
                        if (!editable) return
                        setEditing({ index: cue.index, lang })
                      }}
                    >
                      {isEditing ? (
                        // Uncontrolled, read when it is committed: as state, every key
                        // re-rendered every row of the sheet.
                        <textarea
                          className={`field ${s.edit}`}
                          ref={focusAtEnd}
                          defaultValue={text}
                          rows={rowsFor(text ?? '')}
                          aria-label={`${label(lang)}, cue ${cue.index}`}
                          onInput={e => { e.currentTarget.rows = rowsFor(e.currentTarget.value) }}
                          onBlur={e => commit(lang, cue.index, e.currentTarget.value)}
                          onKeyDown={e => {
                            if (e.key === 'Escape') { e.preventDefault(); setEditing(null) }
                            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(lang, cue.index, e.currentTarget.value) }
                          }}
                        />
                      ) : (
                        <div className={s.text}>{text === undefined ? '—' : text}</div>
                      )}
                      {/* While a corrected line is rewritten, what the team had stays in sight. */}
                      {isEditing && changed && <p className={s.was}>Original: {was}</p>}
                      {!isEditing && changed && (
                        <button
                          className={`btn btn-quiet btn-icon ${s.cellRevert}${lang === SOURCE ? ` ${s.cellRevertTop}` : ''}`}
                          aria-label={`Volver al original del ${label(lang)}, cue ${cue.index}`}
                          title={`Volver al original: «${was}»`}
                          onClick={e => { e.stopPropagation(); commit(lang, cue.index, was) }}
                        >
                          <UndoIcon />
                        </button>
                      )}
                      {!isEditing && lang !== SOURCE && (
                        <button
                          className={`badge ${s.cellBadge}${open ? '' : ` ${s.quiet}`}`}
                          data-unread={open > 0 || undefined}
                          title={open ? `${plural(open, 'nota abierta', 'notas abiertas')} sobre el ${label(lang)}` : `Comentar el ${label(lang)}`}
                          aria-label={open ? `${plural(open, 'nota abierta', 'notas abiertas')} sobre el ${label(lang)} del cue ${cue.index}` : `Comentar el ${label(lang)} del cue ${cue.index}`}
                          onClick={e => { e.stopPropagation(); setOpenCue({ index: cue.index, lang }) }}
                        >
                          {open || '+'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>

        {/* Feedback: what clients proposed, for the team to take in */}
        {feedbackOpen && !proposing && (
          <aside className={s.history} aria-label="Feedback del cliente">
            <div className={s.historyHead}>
              <span className="caps">Feedback del cliente</span>
              <button className="btn btn-quiet btn-icon" onClick={() => setFeedbackOpen(false)} aria-label="Cerrar el feedback">×</button>
            </div>
            {feedbackLangs.length > 1 && (
              <div className={s.feedbackLangs}>
                <div className="seg" role="group" aria-label="De qué idioma">
                  <button aria-pressed={!shownLang} onClick={() => setFeedbackLang(null)}>Todas · {suggestions.length}</button>
                  {feedbackLangs.map(([l, n]) => (
                    <button key={l} aria-pressed={shownLang === l} onClick={() => setFeedbackLang(l)}>{short(l)} · {n}</button>
                  ))}
                </div>
              </div>
            )}
            <div className={s.changes}>
              {suggestions.length === 0 && <p className="muted">No queda nada por aplicar.</p>}
              {shownSuggestions.map(p => {
                const now = byLang[p.lang]?.get(p.cue_index)
                const key = cellKey(p.cue_index, p.lang)
                return (
                  <div
                    key={p.id}
                    className={s.proposal}
                    aria-current={currentProposal === key || undefined}
                    onClick={() => goToProposal(p)}
                    onMouseEnter={() => setPointedProposal(key)}
                    onMouseLeave={() => setPointedProposal(null)}
                  >
                    <div className={s.proposalHead}>
                      {/* The keyboard's way in; its click reaches the card's, which goes. */}
                      <button
                        type="button"
                        className={s.proposalWhere}
                        title={now === undefined ? undefined : `Ir a la línea ${p.cue_index} en la tabla`}
                        onFocus={() => setPointedProposal(key)}
                        onBlur={() => setPointedProposal(null)}
                      >
                        <span className={s.proposalNum}>#{p.cue_index}</span> · {label(p.lang)} · {p.author_name}
                      </button>
                      <button className="btn btn-quiet" onClick={e => { e.stopPropagation(); void discard(p) }} disabled={!!settleRefusal} title={settleRefusal}>Descartar</button>
                    </div>
                    <div className={s.changeText}>
                      {wordDiff(now ?? '', p.text).map((op, i) =>
                        op.type === 'eq' ? <span key={i}>{op.val} </span> :
                        op.type === 'ins' ? <ins key={i} className={s.ins}>{op.val} </ins> :
                                            <del key={i} className={s.del}>{op.val} </del>,
                      )}
                    </div>
                    {now === undefined
                      ? <p className={`muted ${s.proposalNote}`}>Esa línea ya no existe: no se aplicará.</p>
                      : now !== p.base_text && <p className={`muted ${s.proposalNote}`}>La línea ha cambiado desde que la propuso: aplicarla sustituye lo que pone ahora.</p>}
                  </div>
                )
              })}
            </div>
            {suggestions.length > 0 && (
              <div className={s.feedbackFoot}>
                <button
                  className="btn btn-primary"
                  aria-busy={applying || undefined}
                  disabled={applying || unsaved > 0 || !!settleRefusal}
                  title={settleRefusal}
                  onClick={() => void applyFeedback()}
                >
                  Aplicar feedback{shownLang ? ` ${short(shownLang)}` : ''} · {plural(shownSuggestions.length, 'cambio', 'cambios')}
                </button>
                <span className="muted">
                  {unsaved > 0
                    ? 'Espera a que se guarden tus cambios.'
                    : `${addsTo ? `Se suma a ${addsTo}` : `Se guarda como ${nextLabel}${lastMilestone ? '' : ', y lo de ahora como v01'}`}. Puedes volver atrás desde Versiones.`}
                </span>
              </div>
            )}
          </aside>
        )}

        {/* History */}
        {historyOpen && (
          <aside className={s.history} aria-label="Versiones">
            <div className={s.historyHead}>
              <span className="caps">Versiones</span>
              <button className="btn btn-quiet btn-icon" onClick={() => setHistoryOpen(false)} aria-label="Cerrar las versiones">×</button>
            </div>
            <div className={s.versions} data-split={picked ? '' : undefined}>
              {numbered.length === 0 && (
                <p className={`muted ${s.historyNote}`}>Todavía no hay versiones: cada ronda de feedback aplicada crea una.</p>
              )}
              {numbered.map(versionRow)}
              {autosaves.length > 0 && (
                <>
                  <button
                    className={`btn btn-quiet ${s.autosaves}`}
                    aria-expanded={autosavesOpen}
                    onClick={() => setAutosavesOpen(o => !o)}
                  >
                    {autosavesOpen ? '▾' : '▸'} Guardados automáticos · {autosaves.length}
                  </button>
                  {autosavesOpen && autosaves.map(versionRow)}
                </>
              )}
            </div>
            {picked && (
              <div className={s.diff}>
                <div className={s.diffHead}>
                  <span>
                    {vLabel(picked.summary) ?? 'Esta versión'} → ahora: {plural(changes.length, 'línea distinta', 'líneas distintas')}
                  </span>
                  {canRestore && (
                    <button className="btn" onClick={() => void restore()}>
                      {vLabel(picked.summary) ? `Restaurar la ${vLabel(picked.summary)}` : 'Restaurar esta versión'}
                    </button>
                  )}
                </div>
                <div className={s.changes}>
                  {changes.length === 0 && <p className="muted">Las palabras son las mismas que hay ahora en pantalla.</p>}
                  {changes.map(ch => (
                    <div key={`${ch.lang}|${ch.index}`} className={s.change}>
                      <div className={s.changeWhere}>
                        <a href={`#cue-${ch.index}`}>#{ch.index}</a> · {label(ch.lang)}
                      </div>
                      <div className={s.changeText}>
                        {wordDiff(ch.before, ch.after).map((op, i) =>
                          op.type === 'eq' ? <span key={i}>{op.val} </span> :
                          op.type === 'ins' ? <ins key={i} className={s.ins}>{op.val} </ins> :
                                              <del key={i} className={s.del}>{op.val} </del>,
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </aside>
        )}

        {/* The picture, on the right as in the editor: the sheet is what is being worked on. */}
        {playback && !popup && (
          <aside className={s.picture} hidden={videoFolded} aria-label="Vídeo">
            <div className={s.pictureHead}>
              <span className={s.onPicture} title="El idioma que sale en el vídeo: pulsa otro en la cabecera de la hoja para cambiarlo">
                <ScreenIcon />{label(overlayLang)}
              </span>
              <button className={`btn btn-quiet btn-icon ${s.popOutBtn}`} aria-label="Abrir el vídeo en otra ventana" title="Abrir el vídeo en otra ventana" onClick={popOut}>
                <PopOutIcon />
              </button>
              <button className="btn btn-quiet btn-icon" aria-label="Plegar el vídeo" title="Plegar el vídeo" onClick={foldVideo}>
                <PanelRightIcon />
              </button>
            </div>
            <Player playback={playback} cues={overlayCues} videoRef={videoRef} onActive={setPlayingCue} resume={resume} />
            <p className={s.pictureNote}>
              {playback.filename} · pulsa un idioma en la cabecera para verlo en el vídeo, y un tiempo para ir allí
            </p>
          </aside>
        )}
        {/* The same picture in its own window: the sheet still seeks it and still follows it. */}
        {playback && popup && createPortal(
          <div className={s.popout}>
            <div className={s.pictureHead}>
              <span className={s.onPicture}><ScreenIcon />{label(overlayLang)}</span>
              <span className={s.popoutName}>{sequence.name}</span>
              <button className="btn btn-quiet" onClick={dock}>Volver a la revisión</button>
            </div>
            <Player playback={playback} cues={overlayCues} videoRef={videoRef} onActive={setPlayingCue} resume={resume} />
          </div>,
          popup.document.body,
        )}
      </div>
    </div>
  )
}

/** As many rows as the text has lines, and one to type into. */
const rowsFor = (text: string) => Math.max(2, text.split('\n').length + 1)

/**
 * Focus with the caret at the end, where a correction usually goes, not before
 * the first letter. A ref and not autoFocus plus onFocus: React never fires
 * onFocus for the focus autoFocus gives. Declared out here so it runs once, on
 * mount, and not on every render.
 */
function focusAtEnd(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.focus()
  el.setSelectionRange(el.value.length, el.value.length)
}
