'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import type { GlossaryEntry } from '@/lib/ai/prompt'
import { api, send } from '@/lib/api'
import { inOrder, readSettings } from '@/lib/subtitles'
import { changedSince, reopened, type Sent, useSubtitleStore } from '@/store/useSubtitleStore'
import type { CueAuthor, ProjectComment, Proposal } from '@/types/comment'
import type { Playback } from '@/types/media'
import type { Subtitle, TranslationStore } from '@/types/subtitle'

export interface SequenceSummary {
  id: string
  name: string
  updated_at: string
}

interface Saved {
  id: string
  name: string
  version: number
  project_id: string
  source_lang?: string | null
  admin_id?: string | null
  admin_name?: string | null
  target_langs?: string[]
  data?: {
    subtitles?: Subtitle[]
    translations?: TranslationStore
    glossary?: GlossaryEntry[]
  }
}

/**
 * The editor's save, as the header owns it, for a job that must send what is
 * on screen. One save in flight at a time is the header's to keep: a second
 * instance of `useSave` would carry the same version and conflict with it.
 */
let editorSave: (() => Promise<void>) | null = null

/** The header hands its save over here; the return takes it back. */
export function provideSave(save: () => Promise<void>): () => void {
  editorSave = save
  return () => { if (editorSave === save) editorSave = null }
}

/**
 * Saved, or false after a few tries.
 *
 * The server translates the saved original, never the browser's, because it
 * charges by it; a line corrected a second ago and not saved would be
 * translated as it was. Tried more than once because a save already in flight
 * makes the next one return at once without going.
 */
export async function saveBeforeJob(): Promise<boolean> {
  for (let i = 0; i < 4 && useSubtitleStore.getState().dirty; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, 1_500))
    await editorSave?.()
  }
  return !useSubtitleStore.getState().dirty
}

/**
 * Saving, and what can go wrong with it.
 *
 * The version travels with the save so the server can refuse to overwrite
 * somebody else's work; a 409 becomes a question rather than a silent loss.
 * The anchor operations travel with it too — comments point at cue numbers,
 * and the numbers moved.
 */
export function useSave() {
  const {
    glossary, projectId, projectName, sequenceId, dirty,
    openSequence, markSaved, newSequence, setComments, setProposals,
  } = useSubtitleStore()

  const flying = useRef(false)
  /** What the last save that failed carried. Sent again unchanged, it fails again. */
  const failed = useRef<Sent | null>(null)
  const [list, setList] = useState<SequenceSummary[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [savedAt, setSavedAt] = useState<Date | null>(null)

  const refresh = useCallback(async () => {
    if (!projectId) return
    const r = await api<{ sequences?: SequenceSummary[] }>(`/api/sequences?project=${projectId}`)
    if (r.ok) setList(r.json.sequences ?? [])
  }, [projectId])

  /** Warn before losing work to a reload or a closed tab. */
  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  async function save(force = false) {
    // Read now rather than from the last render: an autosave fires from a
    // timer, and what goes is what is there when it fires.
    const st = useSubtitleStore.getState()
    if (!st.subtitles.length) { setError('Todavía no hay nada que guardar'); return }
    if (!st.projectId) { setError('Ábrelo desde un proyecto'); return }
    // One at a time: a second request carrying the same version would come
    // back 409 against the first, and call the user's own save somebody else's.
    if (flying.current) return
    flying.current = true
    setBusy(true)
    setError(null)

    const id = st.sequenceId
    const payload = {
      name: st.sequenceName.trim() || 'Sin título',
      sourceLang: st.srcLang,
      targetLangs: Object.keys(st.translations),
      // The settings travel with the cues they were cut to, into every version.
      data: { subtitles: st.subtitles, translations: st.translations, settings: st.settings },
      ...(id ? {} : { projectId: st.projectId }),
      ...(id && !force ? { version: st.sequenceVersion } : {}),
      ...(id && st.anchorOps.length ? { anchorOps: st.anchorOps } : {}),
      // A file went in over the track since the last save: nobody wrote it here.
      ...(id && st.loads !== st.savedLoads ? { replaced: true } : {}),
      ...(st.mediaId ? { mediaId: st.mediaId } : {}),
    }
    const r = await send<{ sequence: Saved; authors?: CueAuthor[] }>(id ? `/api/sequences/${id}` : '/api/sequences', payload, id ? 'PATCH' : 'POST')

    // Another sequence was opened meanwhile: this answer is about the one left.
    if (reopened(st.epoch)) {
      flying.current = false
      setBusy(false)
      return
    }

    if (!r.ok) {
      flying.current = false
      setBusy(false)
      // A conflict is a failure too: the dialog it opens, dismissed, would
      // otherwise come back with the next autosave tick rather than the next change.
      if (r.status === 409) setConflict(true); else setError(r.error)
      failed.current = st
      return
    }
    failed.current = null

    let glossaryLost = false
    if (st.glossaryDirty) {
      const terms = await send(`/api/projects/${st.projectId}`, { glossary: st.glossary }, 'PATCH')
      if (!terms.ok) { setError(`Guardado, pero el glosario no subió: ${terms.error}`); glossaryLost = true }
    }

    setBusy(false)
    if (reopened(st.epoch)) { flying.current = false; return }
    const saved = r.json.sequence
    setConflict(false)
    setSavedAt(new Date())
    markSaved(saved.id, saved.name, saved.version, st, r.json.authors)
    // markSaved counts the glossary in with the cues. It did not go, and the
    // screen saying "guardado" would let a reload lose the terms.
    if (glossaryLost) {
      useSubtitleStore.setState({ glossaryDirty: true, dirty: true })
      failed.current = st
    }
    flying.current = false
  }

  /**
   * The save the timer makes: the same, except that it does not send again
   * what has just failed. Retrying on its own would hit a server that is down
   * every couple of seconds; the next change is what earns another attempt,
   * and the button always tries.
   */
  function autosave() {
    if (failed.current && !changedSince(failed.current, useSubtitleStore.getState())) return
    return save()
  }

  async function load(id: string) {
    setBusy(true)
    setError(null)
    const r = await api<{ sequence: Saved; playback?: Playback | null; proposals?: Proposal[]; authors?: CueAuthor[] }>(`/api/sequences/${id}`)
    setBusy(false)
    if (!r.ok) { setError(r.error); return }

    const s = r.json.sequence
    openSequence({
      id: s.id,
      name: s.name,
      version: s.version,
      projectId: s.project_id,
      projectName,
      subtitles: s.data?.subtitles ?? [],
      translations: inOrder(s.data?.translations ?? {}, s.target_langs ?? []),
      glossary,
      playback: r.json.playback ?? null,
      settings: readSettings((s.data as { settings?: unknown } | undefined)?.settings),
      srcLang: s.source_lang,
      admin: { id: s.admin_id ?? null, name: s.admin_name ?? null },
      authors: r.json.authors ?? [],
    })
    // openSequence emptied them; the page seeds them on first open, this on every switch.
    setProposals(r.json.proposals ?? [])
    setConflict(false)
    const notes = await api<{ comments?: ProjectComment[] }>(`/api/sequences/${id}/comments`)
    setComments(notes.ok ? notes.json.comments ?? [] : [])

  }

  function startNew() {
    if (dirty && !confirm('¿Descartar los cambios sin guardar?')) return
    if (!projectId) { setError('Ábrelo desde un proyecto'); return }
    newSequence({ id: projectId, name: projectName, glossary })
  }

  return { list, refresh, busy, error, conflict, setConflict, savedAt, dirty, sequenceId, save, autosave, load, startNew }
}
