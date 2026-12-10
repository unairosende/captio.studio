'use client'

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'

import { ago } from '@/lib/ago'
import { initials } from '@/lib/initials'
import { shortLang } from '@/lib/lang'
import { cueCps, nameFixed, qcFor, srtToSec, staleIn, type Substitution } from '@/lib/subtitles'
import { playheadSeconds, seekTo } from '@/lib/timeline/playhead'
import { onlyTheAdmin } from '@/lib/sequence-admin'
import { canAdmin, qualityOf, termsInForce, useSubtitleStore } from '@/store/useSubtitleStore'
import type { Subtitle } from '@/types/subtitle'

import s from './editor.module.css'
import { PanelRightIcon } from './icons'
import Intake from './Intake'
import RespellOffer from './RespellOffer'
import { sourceLabel, useFeedback, useRegenerate } from './useJobs'

/** What the stale corner says on hover. */
const STALE_TITLE = 'El original cambió después de traducir esta línea. Pulsa para regenerarla'

/**
 * What the recogniser heard, while the line is still as Claude's pass left
 * it: once somebody edits it, it is theirs and their initials say so.
 */
const heardOf = (c: Subtitle): string | undefined =>
  c.heard !== undefined && c.text === c.machine && c.heard !== c.text ? c.heard : undefined

export type Filter = 'warn' | 'error' | 'noted' | 'cleaned' | 'proposed' | null

interface Props {
  filter: Filter
  onFilter: (f: Filter) => void
  /** The table is empty and somebody wants the first step's other options. */
  onImport: () => void
  /** «Comentar» on a cue, once it is selected: Comentarios opens on it, ready to write. */
  onComment: () => void
  /** Whether the viewer on the right is showing; the toolbar carries its switch. */
  viewer: boolean
  onViewer: () => void
  /** Beside the maximised picture: one language, a column wide, its tabs to change it. */
  beside?: boolean
}

/** The column a text belongs to: the original, or a language. */
type Col = 'source' | string

interface Editing { index: number; col: Col; caret: number }

/**
 * The cues, one per row, corrected where they are read.
 *
 * A language is a tab, like a file in a text editor; the original is one
 * too. One tab fills the width, or every language sits in its own column
 * with the rows aligned by cue. Fixed rows of 56 px either way: a list read
 * with the eye cannot have rows of unpredictable height, so a line that does
 * not fit is cut and the counter says so, and a field that gets three lines
 * scrolls rather than grows. The only colour is a dot — amber over the
 * reading speed, red past it — and the selected row is neutral, so the two
 * can never be confused.
 */
export default function CueTable({ filter, onFilter, onImport, onComment, viewer, onViewer, beside }: Props) {
  const {
    subtitles, translations, activeTab, viewMode, settings, srcLang, glossary, client, org, comments, proposals, authors, reviewNotes, translateJob, sequenceId,
    selected, select, switchToTab, closeTab, moveLang, setViewMode, updateSubtitle, updateSource, setCues, pushUndo, splitSubtitle, deleteSubtitle, admin,
  } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)

  const qc = useMemo(() => qcFor(settings), [settings])
  const langs = Object.keys(translations)
  const allCols: Col[] = ['source', ...langs]
  /* Comparing, a language can be folded into a strip with its name down it,
     and unfolded by pressing the strip. Two, three or all of them: four
     columns of text is a lot of text, and the choice is the reader's. */
  const [folded, setFolded] = useState<Set<Col>>(() => new Set())
  // Beside the picture there is no room for columns; the choice comes back with the table's width.
  const compare = viewMode === 'compare' && langs.length > 0 && !beside
  /** The columns with text in them: what is read, searched and edited. */
  const columns: Col[] = compare ? allCols.filter(c => !folded.has(c)) : [activeTab]

  function fold(col: Col) {
    if (columns.length <= 1) return
    const next = new Set(folded).add(col)
    if (col === activeTab) switchToTab(allCols.find(c => !next.has(c))!)
    setFolded(next)
  }
  function unfold(col: Col) {
    const next = new Set(folded)
    next.delete(col)
    setFolded(next)
  }

  /* The check on every language at once — reading speed, duration, gaps,
     glossary. Cheap: the whole thing is milliseconds. What is checked is the
     text as stored, not as it will be exported: the vertical layout splits a
     long cue at export, and a table that showed the split would number its
     rows differently from the ones being edited. */
  const qcByLang = useMemo(() => {
    const held = { settings, glossary, client, org }
    const m = new Map<Col, ReturnType<typeof qualityOf>>()
    m.set('source', qualityOf(held, subtitles, true))
    for (const l of Object.keys(translations)) m.set(l, qualityOf(held, translations[l] ?? [], false))
    return m
  }, [subtitles, translations, settings, glossary, client, org])
  // Looked up once per cell: a search through the track instead made a long one quadratic on every keystroke.
  const byLang = useMemo(
    () => new Map(Object.keys(translations).map(l => [l, new Map((translations[l] ?? []).map(c => [c.index, c]))])),
    [translations],
  )
  const bySource = useMemo(() => new Map(subtitles.map(c => [c.index, c])), [subtitles])
  const cueOf = (col: Col, index: number): Subtitle | undefined =>
    col === 'source' ? bySource.get(index) : byLang.get(col)?.get(index)

  /* Translations written from an original that has changed since, by
     language, and the way to write them again: one cue, or all of them. */
  const staleBy = useMemo(
    () => new Map(Object.keys(translations).map(l => [l, staleIn(subtitles, translations[l] ?? [])])),
    [subtitles, translations],
  )
  // From the original's tab, every language's; from a language's, its own.
  const staleHere = (activeTab === 'source' ? [...staleBy.keys()] : [activeTab])
    .map(lang => ({ lang, indexes: [...(staleBy.get(lang) ?? [])] }))
  const staleCount = staleHere.reduce((n, c) => n + c.indexes.length, 0)
  const regen = useRegenerate()
  const [regenError, setRegenError] = useState<string | null>(null)
  async function regenerate(cells: { lang: string; indexes: number[] }[]) {
    setRegenError(null)
    setRegenError(await regen.run(cells))
  }
  /** One cue, in the open language — or, from the original's tab, in every language it has. */
  function regenerateCue(index: number) {
    const ls = activeTab === 'source' ? langs.filter(l => cueOf(l, index)?.text.trim()) : [activeTab]
    void regenerate(ls.map(lang => ({ lang, indexes: [index] })))
  }

  const quality = qcByLang.get(activeTab)
  const warns = quality ? [...quality.values()].filter(q => q.status === 'warn').length : 0
  const errs  = quality ? [...quality.values()].filter(q => q.status === 'error').length : 0
  const notes = reviewNotes[activeTab]
  const noted = useMemo(() => new Set((notes ?? []).map(n => n.cue)), [notes])

  const cleaned = subtitles.filter(c => heardOf(c) !== undefined).length
  // A client's corrections still waiting, by cell: accepted from the cell's corner.
  const waiting = useMemo(() => new Map(proposals.filter(p => !p.applied_at).map(p => [`${p.cue_index}:${p.lang}`, p])), [proposals])
  const waitingCues = useMemo(() => new Set(proposals.filter(p => !p.applied_at).map(p => p.cue_index)), [proposals])
  const feedback = useFeedback()
  // The last one settled: the table comes back whole, rather than empty under a filter with no switch left.
  useEffect(() => { if (filter === 'proposed' && !waitingCues.size) onFilter(null) }, [filter, waitingCues, onFilter])
  const settleRefusal = mayAdmin ? undefined : onlyTheAdmin(admin.name, 'aplicar el feedback del cliente')
  const shown =
    filter === 'proposed' ? subtitles.filter(c => waitingCues.has(c.index))
    : filter === 'noted' ? subtitles.filter(c => noted.has(c.index))
    : filter === 'cleaned' ? subtitles.filter(c => heardOf(c) !== undefined)
    : filter ? subtitles.filter(c => quality?.get(c.index)?.status === filter)
    : subtitles

  const openOn = useMemo(() => {
    const m = new Map<number, number>()
    comments.forEach(c => { if (!c.resolved) m.set(c.cue_index, (m.get(c.cue_index) ?? 0) + 1) })
    return m
  }, [comments])
  const proposedOn = useMemo(() => {
    const m = new Map<number, number>()
    proposals.forEach(p => { if (!p.applied_at) m.set(p.cue_index, (m.get(p.cue_index) ?? 0) + 1) })
    return m
  }, [proposals])

  /* What review left on each cell, by cue and language ('*' is the cue in
     general): something still open — a comment, a client's proposal — or
     only what is settled. Open wins. */
  const reviewed = useMemo(() => {
    const m = new Map<string, Review>()
    const put = (key: string, open: boolean) => { if (open || !m.has(key)) m.set(key, open ? 'open' : 'done') }
    comments.forEach(c => put(`${c.cue_index}:${c.lang ?? '*'}`, !c.resolved))
    proposals.forEach(p => put(`${p.cue_index}:${p.lang}`, !p.applied_at))
    return m
  }, [comments, proposals])
  /* Who last wrote each cell, by cue and language: initials in its corner,
     the name and when on hover. A client says so instead of when. */
  const byCell = useMemo(() => {
    const m = new Map<string, By>()
    authors.forEach(a => {
      if (a.name) m.set(`${a.cue_index}:${a.lang}`, { initials: initials(a.name), title: `${a.name} · ${a.guest ? 'cliente' : ago(a.at)}` })
    })
    return m
  }, [authors])

  const reviewOf = (col: Col, index: number): Review | undefined => {
    const all = reviewed.get(`${index}:*`), own = reviewed.get(`${index}:${col}`)
    return all === 'open' || own === 'open' ? 'open' : all ?? own
  }

  // When the tabs do not all fit, the open one is never the one past the edge.
  const strip = useRef<HTMLDivElement>(null)
  useEffect(() => { strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [activeTab])

  /* ── Order: a tab is dragged to its place, or moved with ⌥← ⌥→ ─────────── */

  /* The original stays first; a language goes before or after the tab it is
     dropped on, by which half the pointer is over. The save keeps the order
     in target_langs, so the team and the client's sheet see it too. */
  /* A column that changes place slides there from where it was, the others
     making room, so the eye follows the one that moved instead of re-reading
     the header. Where each column stood is read just before the move and
     compared in the layout after it. Only the rows in view move: the rest
     are not seen, and a long sequence has thousands of cells. The one that
     was moved crosses the others, so it travels above them on an opaque
     base under its own wash: two texts sliding through each other are not
     read. The ones making room all move the same way and never cross. */
  const table = useRef<HTMLDivElement>(null)
  const before = useRef<{ lang: string; at: Map<string, number> } | null>(null)
  function move(lang: string, to: number) {
    const heads = table.current?.querySelectorAll<HTMLElement>('.cue-tabs [data-col]') ?? []
    before.current = { lang, at: new Map([...heads].map(h => [h.dataset.col!, h.getBoundingClientRect().left])) }
    moveLang(lang, to)
  }
  useLayoutEffect(() => {
    const was = before.current, root = table.current
    before.current = null
    if (!was || !root || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const easing = getComputedStyle(root).getPropertyValue('--ease-out') || 'ease-out'
    const view = root.parentElement!.getBoundingClientRect()
    const rows = compare ? [...root.querySelectorAll<HTMLElement>('.cue')].filter(r => {
      const b = r.getBoundingClientRect()
      return b.bottom > view.top && b.top < view.bottom
    }) : []
    for (const head of root.querySelectorAll<HTMLElement>('.cue-tabs [data-col]')) {
      const col = head.dataset.col!
      const dx = (was.at.get(col) ?? head.getBoundingClientRect().left) - head.getBoundingClientRect().left
      if (Math.abs(dx) < 1) continue
      const cells = rows.map(r => r.querySelector<HTMLElement>(`[data-col="${CSS.escape(col)}"]`))
      for (const el of [head, ...cells]) {
        if (!el) continue
        const wash = getComputedStyle(el).backgroundColor
        const lift = col === was.lang
          ? { zIndex: 1, backgroundColor: el === head ? 'var(--s2)' : 'var(--s0)', backgroundImage: `linear-gradient(${wash}, ${wash})` }
          : {}
        // Longer than --t-base: this crosses a whole column, not a few pixels of a menu.
        el.animate([{ translate: `${dx}px 0`, ...lift }, { translate: '0 0', ...lift }], { duration: 280, easing })
      }
    }
  })
  const [drag, setDrag] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ col: Col; side: 'before' | 'after' } | null>(null)
  const dnd = (col: Col) => ({
    draggable: col !== 'source',
    'data-col': col,
    'data-dragging': drag === col || undefined,
    'data-drop': drop?.col === col ? drop.side : undefined,
    onDragStart: (e: DragEvent) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', col); setDrag(col) },
    onDragEnd: () => { setDrag(null); setDrop(null) },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!drag || drag === col) return
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      const side = col === 'source' || e.clientX > r.left + r.width / 2 ? 'after' : 'before'
      if (drop?.col !== col || drop.side !== side) setDrop({ col, side })
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null) },
    onDrop: (e: DragEvent) => {
      e.preventDefault()
      if (drag && drop) {
        const others = langs.filter(l => l !== drag)
        move(drag, drop.col === 'source' ? 0 : others.indexOf(drop.col) + (drop.side === 'after' ? 1 : 0))
      }
      setDrag(null)
      setDrop(null)
    },
  })

  /* ── Search: marks what it finds, ⏎ jumps ───────────────────────────────── */

  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const needle = query.trim().toLowerCase()
  const matches: { index: number; col: Col }[] = []
  if (needle) {
    for (const c of shown) for (const col of columns) {
      if ((cueOf(col, c.index)?.text ?? '').toLowerCase().includes(needle)) matches.push({ index: c.index, col })
    }
  }

  function jump(i: number) {
    if (!matches.length) return
    const at = ((i % matches.length) + matches.length) % matches.length
    setHit(at)
    select(matches[at].index)
    document.querySelector(`[data-cue="${matches[at].index}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  // ⌘F is the search in here, not the browser's: what is looked for is a cue.
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* ── Editing: the cell becomes a field, the row does not move ──────────── */

  const [editing, setEditing] = useState<Editing | null>(null)
  const editCol: Col = columns.includes(activeTab) ? activeTab : columns[0]

  function startEdit(index: number, col: Col, caret: number) {
    if (col !== 'source' && col !== activeTab) switchToTab(col)
    setEditing({ index, col, caret })
  }
  // A name just put right by hand, offered to correct everywhere and remember.
  const [fix, setFix] = useState<Substitution | null>(null)

  function commit(index: number, col: Col, text: string) {
    const before = cueOf(col, index)?.text
    if (before === undefined || text === before) return
    // Committed once per edit, not per keystroke, so this is one step back.
    pushUndo()
    if (col === 'source') {
      updateSource(index, text)
      // Only the transcription: a variant is how Scribe mishears, and a name
      // fixed in a translation is a translation's business.
      const found = nameFixed(before, text, termsInForce({ glossary, client, org }))
      if (found) setFix(found)
    }
    else updateSubtitle(col, index, text)
  }
  /** A line Claude's pass changed: says what was heard, and puts it back. */
  function proposalCorner(index: number, col: Col): Corner | undefined {
    const p = waiting.get(`${index}:${col}`)
    if (!p) return undefined
    return {
      label: '✓ aceptar',
      title: settleRefusal ?? `${p.author_name} propone: «${p.text.replace(/\n/g, ' ')}». Pulsa para aceptarlo`,
      disabled: !!feedback.busy || !!settleRefusal,
      onPress: () => void feedback.accept([p.id]),
    }
  }

  function heardCorner(c: Subtitle): Corner | undefined {
    const heard = heardOf(c)
    if (heard === undefined) return undefined
    return {
      label: '↺ lo oído',
      title: `Claude cambió esta línea al repasar la transcripción. Se oyó: «${heard.replace(/\n/g, ' ')}». Pulsa para volver a eso`,
      onPress: () => {
        pushUndo()
        // What was heard becomes what the machine wrote: putting it back is nobody's correction.
        setCues('source', [{ index: c.index, text: heard, machine: heard, heard: undefined }])
      },
    }
  }
  function finishEdit(index: number) {
    setEditing(null)
    ;(document.querySelector(`[data-cue="${index}"]`) as HTMLElement | null)?.focus()
  }

  /* ── The cue's own actions: a menu where it was pressed, and ⌘K ─────────── */

  const [ctx, setCtx] = useState<{ x: number; y: number; index: number } | null>(null)

  const ctxRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!ctx) return
    // The first item takes the focus, so the menu can be walked with ↑↓ and
    // chosen with ⏎ whether it was opened by the right button or by ⇧F10.
    const items = () => Array.from(ctxRef.current?.querySelectorAll<HTMLButtonElement>('.menu-item:not(:disabled)') ?? [])
    const before = document.activeElement as HTMLElement | null
    items()[0]?.focus()
    const shut = () => { setCtx(null); before?.focus?.() }

    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape') { shut(); return }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const list = items()
      const at = list.indexOf(document.activeElement as HTMLButtonElement)
      const next = list[(at + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]
      if (next) { e.preventDefault(); next.focus() }
    }
    window.addEventListener('pointerdown', shut)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', shut, true)
    return () => { window.removeEventListener('pointerdown', shut); window.removeEventListener('keydown', onKey); window.removeEventListener('scroll', shut, true) }
  }, [ctx])

  function comment(index: number) { if (sequenceId) { select(index); onComment() } }
  /**
   * The row that has just taken a place: the one born of a split, or the one
   * that moved up when the cue above it was deleted. Every row below either
   * is renumbered, and a list that jumps without saying where is a list the
   * eye has to re-read. The row says it for six tenths of a second and then
   * looks like any other.
   */
  const [born, setBorn] = useState<number | null>(null)
  const bornTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  function settle(index: number) {
    if (bornTimer.current) clearTimeout(bornTimer.current)
    setBorn(index)
    bornTimer.current = setTimeout(() => setBorn(null), 700)
  }
  useEffect(() => () => { if (bornTimer.current) clearTimeout(bornTimer.current) }, [])

  function split(index: number) { splitSubtitle(index, playheadSeconds() ?? undefined); settle(index + 1) }
  function remove(index: number) {
    if (confirm(`¿Borrar el cue ${index} en todos los idiomas?`)) { deleteSubtitle(index); select(null); settle(index) }
  }

  function choose(c: Subtitle) {
    select(c.index)
    // Listening where the eye is: a selected cue moves the playhead to its start.
    seekTo(srtToSec(c.start))
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT' || !shown.length) return
    const at = shown.findIndex(c => c.index === selected)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = shown[Math.max(0, Math.min(shown.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]
      choose(next)
      ;(e.currentTarget.querySelector(`[data-cue="${next.index}"]`) as HTMLElement | null)?.focus()
    } else if (e.key === 'Enter' && selected !== null) {
      e.preventDefault()
      startEdit(selected, editCol, -1)
    } else if (e.key === 'F10' && e.shiftKey && selected !== null) {
      // The row's menu from the keyboard. Windows raises a contextmenu event
      // for ⇧F10 on its own; a Mac does not, so the table answers the key.
      e.preventDefault()
      const row = e.currentTarget.querySelector<HTMLElement>(`[data-cue="${selected}"]`)
      const r = row?.getBoundingClientRect()
      if (r) setCtx({ x: r.left + 160, y: Math.min(r.top + 8, window.innerHeight - 180), index: selected })
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.altKey) {
      // The open language one place over; the original does not move.
      e.preventDefault()
      if (activeTab !== 'source') move(activeTab, langs.indexOf(activeTab) + (e.key === 'ArrowRight' ? 1 : -1))
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {

      // The language beside this one, as the tabs are ordered — the folded
      // ones skipped when comparing, since they have no column to land on.
      e.preventDefault()
      const cols = compare ? columns : allCols
      const next = cols[cols.indexOf(activeTab) + (e.key === 'ArrowRight' ? 1 : -1)]
      if (next) switchToTab(next)
    }
  }

  /**
   * Tab out of a cell: the next language in the same row, then the next row's
   * first — the order a sheet is read in. Backwards mirrors it.
   */
  function tabFrom(index: number, col: Col, dir: 1 | -1) {
    const cols = compare ? columns : [activeTab]
    let ci = cols.indexOf(col) + dir
    let ri = shown.findIndex(c => c.index === index)
    if (ci < 0) { ri -= 1; ci = cols.length - 1 } else if (ci >= cols.length) { ri += 1; ci = 0 }
    const row = shown[ri]
    if (!row) return
    choose(row)
    startEdit(row.index, cols[ci], -1)
  }

  if (!subtitles.length) return <Intake onMore={onImport} />

  const srcLabel = sourceLabel(srcLang)
  const label = (col: Col) => (col === 'source' ? srcLabel : shortLang(col))
  const tone = (st?: string) => (st === 'error' ? 'danger' : st === 'warn' ? 'warn' : undefined)
  /** The worst thing the check found in a language, for its tab. */
  const worst = (col: Col) => {
    const m = qcByLang.get(col)
    if (!m) return undefined
    let w: 'warn' | undefined
    for (const q of m.values()) { if (q.status === 'error') return 'danger'; if (q.status === 'warn') w = 'warn' }
    return w
  }
  const cols = compare
    ? `36px 116px ${allCols.map(c => (folded.has(c) ? '28px' : 'minmax(0, 1fr)')).join(' ')}`
    : '36px 116px minmax(0, 1fr) 52px 56px'

  /** A language's tab: its name, what the check found, and the way to drop it. */
  const tab = (col: Col) => {
    const busy = col !== 'source' && translateJob.running && translateJob.message.includes(shortLang(col))
    if (compare && folded.has(col)) {
      return (
        <button key={col} className="tab" data-folded="" {...dnd(col)} aria-label={`Desplegar ${label(col)}`} title={`Desplegar ${label(col)}`} onClick={() => unfold(col)}>
          <span>{label(col)}</span>
        </button>
      )
    }
    return (
      <button key={col} className="tab" role="tab" {...dnd(col)} aria-selected={activeTab === col} aria-busy={busy || undefined} data-qc={worst(col)} onClick={() => switchToTab(col)}>
        <span>{label(col)}</span>
        <span className="tab-dot" />
        {compare && columns.length > 1 && (
          <span className="tab-fold" role="button" tabIndex={-1} aria-label={`Plegar ${label(col)}`} title={`Plegar ${label(col)}`}
            onClick={e => { e.stopPropagation(); fold(col) }}>‹</span>
        )}
        {col !== 'source' && (mayAdmin ? (
          <span className="tab-x" role="button" tabIndex={-1} aria-label={`Quitar ${col}`} title={`Quitar ${col}`}
            onClick={e => { e.stopPropagation(); if (confirm(`¿Quitar ${col} de esta secuencia?`)) closeTab(col) }}>×</span>
        ) : (
          <span className="tab-x" role="button" tabIndex={-1} aria-disabled="true" aria-label={`Quitar ${col}`}
            title={onlyTheAdmin(admin.name, 'quitar idiomas')} onClick={e => e.stopPropagation()}>×</span>
        ))}
      </button>
    )
  }

  return (
    <div className={s.main}>
      <div className={s.toolbar}>
        <span><b>{filter ? `${shown.length} de ${subtitles.length}` : subtitles.length}</b> cues</span>
        {warns > 0 && <button className={s.count} data-tone="warn" aria-pressed={filter === 'warn'} onClick={() => onFilter(filter === 'warn' ? null : 'warn')}>{warns} avisos</button>}
        {errs > 0 && <button className={s.count} data-tone="danger" aria-pressed={filter === 'error'} onClick={() => onFilter(filter === 'error' ? null : 'error')}>{errs} errores</button>}
        {!!notes?.length && <button className={s.count} data-tone="note" aria-pressed={filter === 'noted'} onClick={() => onFilter(filter === 'noted' ? null : 'noted')}>{notes.length} notas</button>}
        {cleaned > 0 && (activeTab === 'source' || filter === 'cleaned') && <button className={s.count} data-tone="note" aria-pressed={filter === 'cleaned'} title="Líneas que Claude cambió al repasar la transcripción" onClick={() => onFilter(filter === 'cleaned' ? null : 'cleaned')}>{cleaned} corregidas por Claude</button>}
        {staleCount > 0 && (
          <button className="btn btn-quiet" aria-busy={translateJob.running || undefined} disabled={translateJob.running}
            title={activeTab === 'source' ? 'Traducciones hechas desde un original que ha cambiado, en todos los idiomas' : undefined}
            onClick={() => void regenerate(staleHere)}>
            ↻ Regenerar {staleCount} {staleCount === 1 ? 'desactualizada' : 'desactualizadas'}
          </button>
        )}
        {regenError && <span className={s.jobMsg} data-tone="danger" role="alert">{regenError}</span>}
        {waiting.size > 0 && (
          <button className={s.count} data-tone="note" aria-pressed={filter === 'proposed'} title="Lo que el cliente propone cambiar y nadie ha aceptado ni descartado"
            onClick={() => onFilter(filter === 'proposed' ? null : 'proposed')}>{waiting.size} {waiting.size === 1 ? 'propuesta' : 'propuestas'} del cliente</button>
        )}
        {feedback.error && <span className={s.jobMsg} data-tone="danger" role="alert">{feedback.error}</span>}

        {!beside && (
          <div className={s.view}>
            <div className="seg" role="group" aria-label="Vista">
              <button aria-pressed={!compare} onClick={() => setViewMode('list')}>Única</button>
              <button aria-pressed={compare} disabled={!langs.length} onClick={() => setViewMode('compare')}>Comparar</button>
            </div>
          </div>
        )}

        <div className={s.search}>
          <input
            ref={searchRef}
            className="field"
            value={query}
            placeholder="Buscar en los cues…"
            aria-label="Buscar en los cues"
            spellCheck={false}
            onChange={e => { setQuery(e.target.value); setHit(0) }}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); jump(e.shiftKey ? hit - 1 : hit + 1) }
              if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur() }
            }}
          />
          {query && <span className={s.searchN}>{matches.length ? `${Math.min(hit, matches.length - 1) + 1}/${matches.length}` : '0'}</span>}
        </div>
        <span className={s.keys}>
          <span className="kbd">↑↓</span> moverse · <span className="kbd">⏎</span> editar · <span className="kbd">⌘K</span> acciones
        </span>
        <button className="btn btn-quiet btn-icon" aria-label={viewer ? 'Plegar el visor' : 'Abrir el visor'} data-cmd={viewer ? 'Plegar el visor' : 'Abrir el visor'}
          aria-pressed={viewer} onClick={onViewer}><PanelRightIcon /></button>
      </div>

      {fix && <RespellOffer key={`${fix.from}→${fix.to}`} fix={fix} onClose={() => setFix(null)} />}

      <div className={s.tableWrap} onKeyDown={onKey}>
        <div ref={table} className="cues" data-view={compare ? 'compare' : undefined} style={{ '--cols': cols } as CSSProperties}>
          {/* The header is the tab strip: one tab per language, and in the
              comparison one per column, so the names never scroll away. */}
          <div className="cue-tabs">
            <span className="cue-n">#</span>
            <span>in · out</span>
            {compare
              ? allCols.map(tab)
              : <div ref={strip} className="tabs" role="tablist" aria-label="Idiomas">{allCols.map(tab)}</div>}
            {!compare && <><span className="cue-stat">cps</span><span className="cue-stat">car</span></>}
          </div>
          {shown.map((c, i) => {
            const active = cueOf(activeTab, c.index)
            const text = active?.text ?? ''
            const cps = active ? cueCps(active) : null
            const longest = Math.max(...text.split('\n').map(l => l.length))
            const open = openOn.get(c.index)
            const proposed = proposedOn.get(c.index)
            const says = [
              open && `${open} ${open === 1 ? 'comentario abierto' : 'comentarios abiertos'}`,
              proposed && `${proposed} ${proposed === 1 ? 'propuesta del cliente' : 'propuestas del cliente'}`,
            ].filter(Boolean).join(' · ')
            return (
              <div key={c.index} className="cue" data-cue={c.index} data-qc={tone(quality?.get(c.index)?.status)}
                data-born={born === c.index || undefined}
                // One stop for the whole table, not one per row: Tab lands on
                // the selected cue (or the first) and leaves for the panel;
                // ↑↓ move inside. Three hundred rows are not three hundred
                // tabs between the search and the checks.
                aria-selected={selected === c.index} tabIndex={selected === c.index || (selected === null && i === 0) ? 0 : -1}


                onClick={e => { if ((e.target as HTMLElement).tagName !== 'TEXTAREA') choose(c) }}
                onContextMenu={e => {
                  e.preventDefault()
                  choose(c)
                  // From the keyboard (⇧F10) the event carries no point; the
                  // menu opens on the row instead of in the corner.
                  const r = e.currentTarget.getBoundingClientRect()
                  const x = e.clientX || r.left + 160
                  const y = e.clientY || r.top + 8
                  setCtx({ x, y: Math.min(y, window.innerHeight - 180), index: c.index })
                }}>
                <span className="cue-n" title={says || undefined}>{c.index}</span>
                <span className="cue-tc">{c.start}<br />{c.end}</span>
                {(compare ? allCols : columns).map(col => folded.has(col) ? (
                  <div key={col} className="cue-text" data-col={col} data-folded="" role="button" tabIndex={-1} aria-label={`Desplegar ${label(col)}`} onClick={() => unfold(col)} />
                ) : (
                  <Cell
                    key={col}
                    col={col}
                    text={cueOf(col, c.index)?.text ?? ''}
                    query={needle}
                    qc={compare ? tone(qcByLang.get(col)?.get(c.index)?.status) : undefined}
                    review={reviewOf(col, c.index)}
                    by={byCell.get(`${c.index}:${col}`)}
                    corner={proposalCorner(c.index, col) ?? (col === 'source' ? heardCorner(c) : staleBy.get(col)?.has(c.index) ? {
                      label: '↻ regenerar',
                      title: STALE_TITLE,
                      disabled: translateJob.running,
                      onPress: () => void regenerate([{ lang: col, indexes: [c.index] }]),
                    } : undefined)}
                    active={col === activeTab}
                    editing={editing?.index === c.index && editing.col === col ? editing.caret : null}
                    onEdit={caret => startEdit(c.index, col, caret)}
                    onCommit={t => commit(c.index, col, t)}
                    onDone={() => finishEdit(c.index)}
                    onTab={dir => tabFrom(c.index, col, dir)}
                  />
                ))}
                {!compare && (
                  <>
                    <span className="cue-stat">{cps === null ? '—' : cps.toFixed(1).replace('.', ',')}</span>
                    <span className="cue-stat">{longest}/{qc.maxChars}</span>
                  </>
                )}
              </div>
            )
          })}
          {shown.length === 0 && (
            <div className={s.emptyWrap}>
              <div className="empty">
                <span className="empty-title">Ningún cue con ese filtro</span>
                <p>Los {subtitles.length} cues de {label(activeTab)} están limpios en lo que pedías.</p>
                <button className="btn btn-quiet" onClick={() => onFilter(null)}>Quitar el filtro</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {ctx && (
        <div ref={ctxRef} className={`menu ${s.ctx}`} role="menu" style={{ left: ctx.x, top: ctx.y }} onPointerDown={e => e.stopPropagation()}>

          <span className="caps">Cue {ctx.index}</span>
          <button className="menu-item" role="menuitem" disabled={!sequenceId} title={sequenceId ? undefined : 'Guarda la secuencia para poder comentar'}
            onClick={() => { setCtx(null); comment(ctx.index) }}>
            Comentar{openOn.get(ctx.index) ? ` · ${openOn.get(ctx.index)} abiertos` : ''}
          </button>
          <button className="menu-item" role="menuitem" disabled={!langs.length || translateJob.running}
            title={langs.length ? undefined : 'Todavía no hay traducciones'}
            onClick={() => { setCtx(null); regenerateCue(ctx.index) }}>
            {activeTab === 'source' ? 'Regenerar sus traducciones' : 'Regenerar la traducción'}
          </button>
          <button className="menu-item" role="menuitem" onClick={() => { setCtx(null); split(ctx.index) }}>Partir por el cabezal</button>
          <div className="menu-sep" />
          <button className="menu-item danger" role="menuitem" onClick={() => { setCtx(null); remove(ctx.index) }}>Borrar en todos los idiomas</button>
        </div>
      )}

      {/* The palette reads every [data-cmd] on the page; the menu above is
          only there while it is open, so the same ones live here unseen. */}
      <span hidden>
        <button data-cmd="Buscar en los cues" data-cmd-hint="⌘F" onClick={() => searchRef.current?.focus()} />
        {langs.length > 0 && !beside && (compare
          ? <button data-cmd="Ver un solo idioma" onClick={() => setViewMode('list')} />
          : <button data-cmd="Comparar los idiomas" onClick={() => setViewMode('compare')} />)}
        {selected !== null && sequenceId && <button data-cmd="Comentar este cue" onClick={() => comment(selected)} />}
        {selected !== null && langs.length > 0 && <button data-cmd="Regenerar la traducción del cue" onClick={() => regenerateCue(selected)} />}
        {staleCount > 0 && <button data-cmd="Regenerar las traducciones desactualizadas" onClick={() => void regenerate(staleHere)} />}
        {selected !== null && <button data-cmd="Partir el cue por el cabezal" onClick={() => split(selected)} />}
        {selected !== null && <button data-cmd="Borrar el cue" onClick={() => remove(selected)} />}
      </span>
    </div>
  )
}

/**
 * One text in one row: lines to read, or a field to correct them.
 *
 * The field is the same box with the same metrics as the lines, so the caret
 * lands where the pointer was. It is uncontrolled on purpose: the store hears
 * about the edit once, on leaving, and one edit is one step back.
 */
/** A cell's review: something on it still open, or all of it settled. */
type Review = 'open' | 'done'

/** Who last wrote a cell, as its corner shows it. */
type By = { initials: string; title: string }

function Cell({ col, text, query, qc, review, by, corner, active, editing, onEdit, onCommit, onDone, onTab }: {
  /** The column it belongs to, so it can slide with its header when the order changes. */
  col: string
  text: string
  /** What the search is looking for, lower-cased and trimmed. */
  query: string
  qc?: 'warn' | 'danger'
  review?: Review
  by?: By
  /**
   * The bottom corner's say about the text, and what pressing it does: a
   * translation written from an original that changed since, or a line
   * Claude's pass over the transcription changed.
   */
  corner?: Corner
  /** Whether this is the language being corrected: the white column. */
  active: boolean
  /** The caret to start at while this cell is the one being edited, or null. */
  editing: number | null
  onEdit: (caret: number) => void
  onCommit: (text: string) => void
  onDone: () => void
  /** Tab and ⇧Tab: leave this cell for the next or the previous one. */
  onTab: (dir: 1 | -1) => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const skip = useRef(false)

  useEffect(() => {
    const el = ref.current
    if (editing === null || !el) return
    skip.current = false
    el.focus()
    const at = editing < 0 ? el.value.length : Math.min(editing, el.value.length)
    el.setSelectionRange(at, at)
  }, [editing])

  if (editing !== null) {
    return (
      <div className="cue-text" data-col={col} data-qc={qc} data-review={review} data-active={active || undefined}>
        <textarea
          ref={ref}
          className="cue-edit"
          defaultValue={text}
          wrap="off"
          spellCheck
          aria-label="Texto del cue"
          onKeyDown={e => {
            if (e.key === 'Escape') { e.preventDefault(); skip.current = true; e.currentTarget.blur() }
            else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.blur() }
            else if (e.key === 'Tab') {
              // Committed here rather than by the blur the next cell causes:
              // a field that is unmounted does not always say goodbye.
              e.preventDefault()
              skip.current = true
              onCommit(e.currentTarget.value)
              onDone()
              onTab(e.shiftKey ? -1 : 1)
            }

          }}
          onBlur={e => { if (!skip.current) onCommit(e.currentTarget.value); onDone() }}
        />
      </div>
    )
  }

  // Two lines is what the row shows and what a subtitle may have. A third is
  // not drawn — the row does not grow — but it is not hidden either: the cell
  // says how many more there are, in the check's red, so the error is read
  // from the row and not only from the dot.
  const lines = text.split('\n')
  const over = lines.length - 2
  return (
    <div className="cue-text" data-col={col} data-qc={qc} data-review={review} data-active={active || undefined}
      data-over={over > 0 ? `+${over} ${over === 1 ? 'línea' : 'líneas'}` : undefined}
      onMouseDown={e => { if (e.button === 0) { e.preventDefault(); onEdit(caretAt(e, e.currentTarget)) } }}>
      {lines.slice(0, 2).map((l, i) => <div key={i}>{highlight(l, query)}</div>)}
      {by && <span className="cue-by" title={by.title}>{by.initials}</span>}
      {corner && over <= 0 && (
        // Its own press: the cell's would open the field.
        <button className="cue-corner" title={corner.title} disabled={corner.disabled}
          onMouseDown={e => e.stopPropagation()} onClick={corner.onPress}>{corner.label}</button>
      )}
    </div>
  )

}

interface Corner {
  label: string
  title: string
  disabled?: boolean
  onPress: () => void
}

/** The text with what the search found wrapped in <mark>. */
function highlight(text: string, needle: string): ReactNode {
  if (!needle) return text
  const hay = text.toLowerCase()
  const out: ReactNode[] = []
  let i = 0
  let at: number
  while ((at = hay.indexOf(needle, i)) !== -1) {
    if (at > i) out.push(text.slice(i, at))
    out.push(<mark key={at}>{text.slice(at, at + needle.length)}</mark>)
    i = at + needle.length
  }
  if (i < text.length) out.push(text.slice(i))
  return out
}

/**
 * Where in the text the pointer landed, as an offset into it — counting the
 * lines above, each with its newline — so the field can open with the caret
 * there. -1 when the browser cannot say, which puts it at the end.
 */
function caretAt(e: MouseEvent, root: HTMLElement): number {
  const d = document as unknown as {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  let node: Node | null = null
  let off = 0
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(e.clientX, e.clientY)
    if (p) { node = p.offsetNode; off = p.offset }
  } else if (d.caretRangeFromPoint) {
    const r = d.caretRangeFromPoint(e.clientX, e.clientY)
    if (r) { node = r.startContainer; off = r.startOffset }
  }
  if (!node || !root.contains(node)) return -1

  let count = 0
  for (const line of Array.from(root.children)) {
    const len = (line.textContent ?? '').length
    if (!line.contains(node)) { count += len + 1; continue }
    // Past the end of a line lands on the line itself, not on its text.
    if (node === line) return count + len
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    let t: Node | null
    while ((t = walker.nextNode())) {
      if (t === node) return count + off
      count += (t.textContent ?? '').length
    }
    return count
  }
  return -1
}
