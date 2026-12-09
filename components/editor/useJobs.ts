'use client'

import { useRouter } from 'next/navigation'
import { useState, useSyncExternalStore } from 'react'

import { renumberedSince, reopened, termsInForce, useSubtitleStore } from '@/store/useSubtitleStore'
import type { GlossaryEntry } from '@/lib/ai/prompt'
import { api, must, send } from '@/lib/api'
import { decodeAudio } from '@/lib/audio/decode'
import { langLabel, resolveLanguage, shortLang } from '@/lib/lang'
import { TRANSLATION_BATCH, TRANSLATION_PAUSE_MS } from '@/lib/providers'
import { loadMedia } from '@/lib/timeline/playhead'
import { dropImport, fetchImport, parseStoredImport, readStoredImport, subscribeImport, type PortalImport } from '@/lib/portalImport'
import { MAX_UPLOAD_BYTES } from '@/lib/upload'
import {
  type ParseHint,
  type SubtitleFormat,
  bomFor,
  correctionsLike,
  finalSubs,
  formatSubs,
  learnedGlossary,
  mergeGlossaries,
  parseContent,
  qcFor,
  recall,
  rowsToCsv,
  rowsToXlsx,
  sameWords,
  sheetRows,
  slugify,
  recut,
  sourceKey,
  textWords,
  transcriptDocx,
  transcriptText,
  type LearnedTerm,
} from '@/lib/subtitles'
import type { TextEdit, TimedWord } from '@/lib/subtitles'
import type { CueAuthor } from '@/types/comment'
import type { Playback } from '@/types/media'
import type { Subtitle } from '@/types/subtitle'

import { saveBeforeJob } from './useSave'

/**
 * What the pipeline does, separated from how it looks.
 *
 * These are the sidebar's jobs — import, transcribe, translate, export — moved
 * out of the component that drew them, unchanged. The redesign rearranges the
 * controls into steps; the requests they make are the ones that were already
 * paid for and tested.
 */

/** The source by its language, «Castellano»; just "original" while nobody, the transcriber included, has named it. */
export function sourceLabel(srcLang: string): string {
  return srcLang === 'Auto-detect' ? 'original' : langLabel(srcLang)
}

/**
 * Money has been spent — go and read how much is left.
 *
 * The allowance meter is a prop from a server component, so it is only ever
 * as fresh as the last page load. `router.refresh()` re-runs the page on the
 * server and leaves the editor's own state alone.
 */
export function useSpent() {
  const router = useRouter()
  return () => router.refresh()
}

/* ── Importar ───────────────────────────────────────────────────────────── */

/** What both paste boxes say when what was pasted gave no cues. */
export const NO_CUES_PASTED = 'No he sacado ningún cue de lo pegado. Prueba a elegir el formato.'

export function useImport() {
  const loadSubtitles = useSubtitleStore(s => s.loadSubtitles)

  function fromFile(f: File, hint: ParseHint) {
    const r = new FileReader()
    r.onload = ev => loadSubtitles(parseContent(ev.target!.result as string, f.name, hint))
    r.readAsText(f)
  }

  /** False when the text gives no cues: then nothing loads, so the cues already there are not wiped. */
  function fromText(txt: string, hint: ParseHint): boolean {
    // No extension: with the format on auto, the text itself says what it is.
    const subs = parseContent(txt.trim(), 'pasted', hint)
    if (!subs.length) return false
    loadSubtitles(subs)
    return true
  }

  /**
   * Whatever was chosen or dropped: a picture or a sound goes to the
   * timeline, which plays it and which Transcribir sends from; subtitles and
   * text become the cues. False when it is neither, for the caller to say so.
   */
  function any(f: File, hint: ParseHint = 'auto'): boolean {
    if (TEXT_FILE.test(f.name) || f.type.startsWith('text/')) { fromFile(f, hint); return true }
    if (/^(audio|video)\//.test(f.type) || MEDIA_FILE.test(f.name)) return loadMedia(f)
    return false
  }

  return { fromFile, fromText, any }
}

/**
 * A Frame.io video brought into the editor: the one the portal left waiting
 * in this tab (/importar), or a link pasted here. Downloaded in the browser,
 * then handed over the way a file chosen from disk is — to `take`, which says
 * whether it went. The one waiting is offered only to a sequence that is not
 * already tied to another of the portal's videos, or to the one picked for it
 * at /importar (`chosen`): there it replaces the video the sequence had.
 */
export function usePortalImport(take: (file: File) => boolean) {
  const waiting = parseStoredImport(useSyncExternalStore(subscribeImport, readStoredImport, () => ''))
  const tied = useSubtitleStore(s => s.settings.portal?.file)
  const sequenceId = useSubtitleStore(s => s.sequenceId)
  const chosen = Boolean(waiting?.sequence) && waiting?.sequence === sequenceId
  const offer = waiting && (chosen || !tied || !waiting.video || waiting.video.file === tied) ? waiting : null
  /** Undefined while idle; null while the size is unknown. */
  const [progress, setProgress] = useState<number | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)

  /** Whether the video went in; when not, `error` says why. */
  async function bring(item: PortalImport): Promise<boolean> {
    setError(null)
    setProgress(null)
    try {
      const file = await fetchImport(item, setProgress)
      if (item === offer) dropImport()
      if (!take(file)) throw new Error('El archivo de Frame.io no es un vídeo ni un audio.')
      // Remembered with the sequence: what «Enviar al portal» sends back to.
      if (item.video) useSubtitleStore.getState().setSettings({ portal: item.video })
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se ha podido descargar el vídeo.')
      return false
    } finally {
      setProgress(undefined)
    }
  }

  return { offer, chosen, progress, busy: progress !== undefined, error, setError, bring }
}

const TEXT_FILE = /\.(srt|vtt|txt|csv)$/i
const MEDIA_FILE = /\.(mp3|wav|m4a|aac|ogg|flac|mp4|m4v|mov|mkv|webm|avi)$/i
/** What the file chooser offers, for the import that takes either kind. */
export const ANY_FILE = '.srt,.vtt,.txt,.csv,audio/*,video/*'

/* ── Feedback del cliente ──────────────────────────────────────────────── */

/**
 * Taking in, or turning down, what a client proposed through a review link,
 * from the editor. Accepting saves what is on screen first — the server writes
 * the proposals into the saved sequence — then does to the copy here what it
 * did there; one press or «Aplicar todo», it is the same call with more ids.
 * `busy` is the proposal being settled, or 'all'.
 */
export function useFeedback() {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function accept(ids: string[]) {
    const id = useSubtitleStore.getState().sequenceId
    if (!id || !ids.length || busy) return
    setBusy(ids.length === 1 ? ids[0] : 'all')
    setError(null)
    try {
      if (!(await saveBeforeJob())) throw new Error('No he podido guardar lo que hay en pantalla; guárdalo y vuelve a aceptar.')
      const r = await send<{ sequence: { version: number }; edits: TextEdit[]; ids: string[]; authors?: CueAuthor[] }>(
        `/api/sequences/${id}/feedback`, { ids })
      if (!r.ok) throw new Error(r.error)
      const st = useSubtitleStore.getState()
      if (st.sequenceId !== id) return
      if (r.json.edits.length) st.pushUndo()
      st.adoptFeedback(r.json.sequence.version, r.json.edits, r.json.ids, r.json.authors)
      // One whose line was deleted went nowhere, and the server dropped it.
      const gone = ids.filter(x => !r.json.ids.includes(x))
      if (gone.length) st.setProposals(useSubtitleStore.getState().proposals.filter(p => !gone.includes(p.id)))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se ha podido aplicar.')
    } finally {
      setBusy(null)
    }
  }

  async function discard(proposal: string) {
    const id = useSubtitleStore.getState().sequenceId
    if (!id || busy) return
    setBusy(proposal)
    setError(null)
    const r = await api(`/api/sequences/${id}/feedback/${proposal}`, { method: 'DELETE' })
    setBusy(null)
    // 404: already settled by someone else, which is what was asked.
    if (!r.ok && r.status !== 404) return setError(r.error)
    const st = useSubtitleStore.getState()
    if (st.sequenceId === id) st.setProposals(st.proposals.filter(p => p.id !== proposal))
  }

  return { busy, error, accept, discard }
}

/* ── Traducir ───────────────────────────────────────────────────────────── */

export function useTranslate() {
  const spent = useSpent()

  async function start(lang: string) {
    if (!lang || !useSubtitleStore.getState().subtitles.length) return
    // What is on screen, saved: the server translates the saved original.
    if (!(await saveBeforeJob())) {
      useSubtitleStore.getState().setTranslateJob({ running: false, progress: 0, message: '', error: 'No he podido guardar la secuencia; guárdala y vuelve a traducir.' })
      return
    }
    const { subtitles, srcLang, settings, sequenceId, projectId, setTranslateJob, setTranslation, pushUndo, epoch, renumbered } =
      useSubtitleStore.getState()
    const glossary = termsInForce(useSubtitleStore.getState())
    // The server translates the saved lines (it charges by them), so there must be some.
    if (!sequenceId) {
      setTranslateJob({ running: false, progress: 0, message: '', error: 'Espera a que se guarde la secuencia y vuelve a traducir.' })
      return
    }

    const BATCH = TRANSLATION_BATCH
    const PAUSE = TRANSLATION_PAUSE_MS
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    const translated = new Map<number, Subtitle>()

    setTranslateJob({ running: true, progress: 0, message: 'Traduciendo…', error: null })

    // Lines somebody already corrected into this language, in this project or
    // another of the client's, go as they were left instead of to the model.
    // Without the memory the translation still runs, as it always did.
    //
    // shortcut: a track whose every line is remembered is translated without a
    // request, so a never-billed import identical to earlier work costs no
    // minutes — vanishingly rare; bill it here if it ever is not.
    const { memory, learned } = await remembered(projectId, lang)
    // Typed terms first: they win any term the project only learned.
    const terms = mergeGlossaries(glossary, learnedGlossary(learned, lang))
    for (const s of subtitles) {
      const text = recall(memory, s.text)
      if (text !== undefined) translated.set(s.index, { ...s, text, machine: text, sourceKey: sourceKey(s.text) })
    }
    const todo = subtitles.filter(s => !translated.has(s.index))
    // The rest still go to the model, with the corrected lines that most resemble each batch as examples.
    const like = correctionsLike(memory)

    // Opening another sequence stops the job: its words would land in that one.
    const abandoned = () => {
      setTranslateJob({ running: false, progress: 0, message: '', error: 'Se abrió otra secuencia; la traducción se detuvo sin aplicarse.' })
      spent()
    }

    for (let i = 0; i < todo.length; i += BATCH) {
      if (reopened(epoch)) return abandoned()
      if (i > 0) {
        for (let c = Math.round(PAUSE / 1000); c > 0; c--) {
          setTranslateJob({ message: `Traduciendo… ${i}/${todo.length} — siguiente lote en ${c} s` })
          await sleep(1000)
        }
      }
      const batch = todo.slice(i, i + BATCH)

      try {
        // Cues, not prose. The server composes the prompt, so a subscription
        // cannot be turned into a general-purpose model.
        const data = await must('/api/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            task: 'translate',
            cues: batch.map(s => s.text),
            // The anchor each cue travels under, so a reply short by one can
            // say which one is missing.
            cueNumbers: batch.map(s => s.index),
            targetLang: lang,
            sourceLang: srcLang,
            // Orientation, lines and line length: what each translation must fit.
            ...settings,
            // Which material this belongs to. Plans are sold in minutes, and
            // the server translates (and charges by) this sequence's saved lines.
            sequenceId,
            // Sent with every batch: each request is its own conversation.
            glossary: terms,
            corrections: like(batch.map(s => s.text)),
            // The previous batch's lines, not saved yet: a sentence cut at the
            // boundary has to continue the way its first half was translated.
            before: subtitles
              .filter(s => s.index < batch[0].index && translated.has(s.index))
              .slice(-3)
              .map(s => ({ n: s.index, text: translated.get(s.index)!.text })),
          }),
        })
        if (data.error) throw new Error(data.error)
        // No falling back to the source text. A cue left in the original
        // language but presented as translated ships as finished work.
        const parsed = data.translations as string[]
        // `machine` is the translation's own, not the source cue's it was spread from.
        batch.forEach((s, j) => translated.set(s.index, { ...s, text: parsed[j] ?? s.text, machine: parsed[j], sourceKey: sourceKey(s.text) }))
        setTranslateJob({
          progress: Math.round((i + batch.length) / todo.length * 100),
          message: `Traduciendo… ${Math.min(i + BATCH, todo.length)}/${todo.length}`,
        })
      } catch (e: unknown) {
        setTranslateJob({ running: false, error: e instanceof Error ? e.message : 'Error', message: '' })
        // The batches before this one were paid for.
        spent()
        return
      }
    }

    if (reopened(epoch)) return abandoned()
    // Translated by number. Once a split or a deletion has moved the numbers,
    // every line below it would land under the wrong cue.
    if (renumberedSince(renumbered)) {
      setTranslateJob({ running: false, progress: 0, message: '', error: 'Se partieron o borraron cues durante la traducción; vuelve a traducir.' })
      spent()
      return
    }
    // On the track as it stands now, so a cue retimed meanwhile keeps its new timing.
    const result = useSubtitleStore.getState().subtitles.map(s => {
      const t = translated.get(s.index)
      return t ? { ...s, text: t.text, machine: t.machine, sourceKey: t.sourceKey } : s
    })
    const recalled = subtitles.length - todo.length
    // Its own undo step. Without one, ⌘Z on a typo corrected meanwhile took the
    // language with it, and the autosave kept the track that way.
    pushUndo()
    setTranslation(lang, result)
    setTranslateJob({
      running: false,
      progress: 100,
      message: `Listo — ${result.length} cues${recalled ? `, ${recalled} de la memoria` : ''}`,
      error: null,
    })
    spent()
  }

  return { start }
}

/**
 * What the team corrected into `lang`, in this project or another of the
 * client's, and the terms the project learned from its corrections. Without a
 * language, only the terms. Empty without a project, or if it cannot be read:
 * the job runs as it always did.
 */
async function remembered(projectId: string | null, lang = ''): Promise<{ memory: Record<string, string>; learned: LearnedTerm[] }> {
  if (!projectId) return { memory: {}, learned: [] }
  const r = await api<{ memory?: Record<string, string>; learned?: LearnedTerm[] }>(
    `/api/projects/${projectId}/memory${lang ? `?lang=${encodeURIComponent(lang)}` : ''}`,
  )
  return r.ok ? { memory: r.json.memory ?? {}, learned: r.json.learned ?? [] } : { memory: {}, learned: [] }
}

/* ── Regenerar ──────────────────────────────────────────────────────────── */

/**
 * Translate some cues again, in place: the ones whose original changed since,
 * or one somebody wants another take of.
 *
 * The same request a whole translation makes, for just these cues. The server
 * reads the saved original and the lines around each batch (lib/ai/context.ts),
 * so a single line is written to continue its neighbours — and every other
 * line of the language, hand corrections included, stays as it is, which is
 * what retranslating the whole language cannot promise.
 */
export function useRegenerate() {
  const spent = useSpent()

  /** What went wrong, for whoever asked, or null. */
  async function run(cells: { lang: string; indexes: number[] }[]): Promise<string | null> {
    const todo = cells.filter(c => c.indexes.length)
    const count = todo.reduce((n, c) => n + c.indexes.length, 0)
    const job = useSubtitleStore.getState().setTranslateJob
    if (!count || useSubtitleStore.getState().translateJob.running) return null
    const fail = (error: string) => { job({ running: false, progress: 0, message: '', error }); return error }

    job({ running: true, progress: 0, message: `Regenerando ${count} ${count === 1 ? 'cue' : 'cues'}…`, error: null })
    if (!(await saveBeforeJob())) return fail('No he podido guardar la secuencia; guárdala y vuelve a regenerar.')
    const { subtitles, srcLang, settings, sequenceId, projectId, epoch, renumbered } = useSubtitleStore.getState()
    if (!sequenceId) return fail('Guarda la secuencia antes de regenerar.')
    const glossary = termsInForce(useSubtitleStore.getState())
    const bySource = new Map(subtitles.map(s => [s.index, s]))

    const fresh = new Map<string, Pick<Subtitle, 'index' | 'text' | 'machine' | 'sourceKey'>[]>()
    let finished = 0
    for (const { lang, indexes } of todo) {
      const { memory, learned } = await remembered(projectId, lang)
      const like = correctionsLike(memory)
      const terms = mergeGlossaries(glossary, learnedGlossary(learned, lang))
      // A blank original has nothing to translate; the server would answer it with nothing.
      const cues = [...new Set(indexes)].sort((a, b) => a - b).map(i => bySource.get(i)).filter((c): c is Subtitle => !!c?.text.trim())
      const out: Pick<Subtitle, 'index' | 'text' | 'machine' | 'sourceKey'>[] = []
      for (let i = 0; i < cues.length; i += TRANSLATION_BATCH) {
        const batch = cues.slice(i, i + TRANSLATION_BATCH)
        try {
          const data = await must('/api/translate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              task: 'translate',
              cues: batch.map(s => s.text),
              cueNumbers: batch.map(s => s.index),
              targetLang: lang,
              sourceLang: srcLang,
              ...settings,
              sequenceId,
              glossary: terms,
              corrections: like(batch.map(s => s.text)),
            }),
          })
          if (data.error) throw new Error(data.error)
          const parsed = data.translations as string[]
          batch.forEach((s, j) => {
            if (parsed[j] !== undefined) out.push({ index: s.index, text: parsed[j], machine: parsed[j], sourceKey: sourceKey(s.text) })
          })
        } catch (e: unknown) {
          spent()
          return fail(e instanceof Error ? e.message : 'Error')
        }
        finished += batch.length
        job({ progress: Math.round(finished / count * 100), message: `Regenerando… ${finished}/${count}` })
      }
      fresh.set(lang, out)
    }

    spent()
    if (reopened(epoch)) return fail('Se abrió otra secuencia; la regeneración se detuvo sin aplicarse.')
    // By number, like a whole translation: once the numbers have moved, a line would land under the wrong cue.
    if (renumberedSince(renumbered)) return fail('Se partieron o borraron cues mientras tanto; vuelve a regenerar.')
    const { pushUndo, setCues } = useSubtitleStore.getState()
    pushUndo()
    for (const [lang, cues] of fresh) setCues(lang, cues)
    job({ running: false, progress: 100, message: `Listo — ${finished} ${finished === 1 ? 'cue regenerado' : 'cues regenerados'}`, error: null })
    return null
  }

  return { run }
}

/* ── Transcribir ────────────────────────────────────────────────────────── */

export function useTranscribe() {
  const spent = useSpent()

  /**
   * What is loaded in the viewer, sent up and brought back as cues.
   *
   * Nothing to choose: the file the timeline was handed is the one that goes,
   * already playing and already decoded — its waveform and length are the
   * ones the row records. A sequence opened from the bucket has no file here
   * and is asked for one. The language is the sequence's own, when it has one.
   *
   * With `given`, a transcript somebody already has — Alinear. It goes up with
   * the audio, and when it is what is said the cues are its words, timed by
   * the speech (lib/subtitles/align.ts). When it is not, the speech is
   * transcribed as ever, and a text in another language (`lang`) is laid over
   * those cues as that language's tab. Without a language it is only said
   * that the text did not match.
   */
  async function start(given?: { text: string; lang: string | null }) {
    const { settings, srcLang, playback, projectId, setTranscribeJob, setMediaId, loadSubtitles, setSrcLang, epoch } = useSubtitleStore.getState()
    const elsewhere = 'Se abrió otra secuencia; la transcripción no se aplicó a esta.'
    const glossary = termsInForce(useSubtitleStore.getState())
    const file = playback?.file
    if (!file) return
    setTranscribeJob({ running: true, progress: 30, message: 'Preparando el archivo…', error: null })

    try {
      const mediaId = await sendForTranscription(file, playback, (message, progress) => setTranscribeJob({ message, progress }))
      if (reopened(epoch)) throw new Error(elsewhere)
      setMediaId(mediaId)

      setTranscribeJob({ message: 'Transcribiendo…', progress: 75 })
      // The names the project learned after the typed terms, not merged: a
      // learned misspelling of a typed name still has to be respelled.
      const terms = [...glossary, ...learnedGlossary((await remembered(projectId)).learned)]
      const data = await must('/api/transcribe', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          mediaId,
          language: resolveLanguage(srcLang)?.code,
          // The cues are cut to these, and SDH asks for the sounds and the speakers.
          ...settings,
          glossary: terms,
          text: given?.text,
        }),
      })

      setTranscribeJob({ progress: 100 })
      // Already cues, already timecoded: the server cuts them from the word
      // timings so the boundaries obey the same rules as the quality checks.
      const segs = (data.segments as Subtitle[] | undefined) ?? []
      if (!segs.length) throw new Error('No se encontró voz — puede que el archivo esté en silencio')
      if (reopened(epoch)) throw new Error(elsewhere)
      loadSubtitles(segs)
      // Left to detect, the language is now known: the sequence keeps it, so the source tab, the
      // translation prompts and the client's link all name it. A language somebody chose is never overruled.
      const detected = srcLang === 'Auto-detect' ? resolveLanguage(String(data.language ?? '')) : null
      if (detected) setSrcLang(detected.name)
      const spoken = detected?.name ?? srcLang

      // The text, timed: it is the customer's, and Claude has nothing to correct in it.
      const aligned = data.aligned as { unheard: number } | null | undefined
      if (aligned) {
        const left = aligned.unheard ? ` · ${aligned.unheard} palabras del texto no se oyen en el vídeo y se han dejado fuera` : ''
        return setTranscribeJob({ running: false, message: `${segs.length} cues alineados con tu texto${left}`, error: null })
      }

      // On screen already; Claude reads it next and its changes land in one step.
      const pass = await cleanUp(segs, spoken, terms, (done, of) =>
        setTranscribeJob({ message: `Repasando con Claude… ${done}/${of}`, progress: 100 }),
      )
      if (reopened(epoch)) throw new Error(elsewhere)
      const done = `${segs.length} cues transcritos · ${pass}`

      const other = given?.lang ? resolveLanguage(given.lang)?.name ?? given.lang : null
      if (given && (!other || other === spoken)) {
        return setTranscribeJob({
          running: false,
          message: done,
          error: 'Tu texto no se parece a lo que se oye: te dejo la transcripción del audio. Si está en otro idioma, elígelo en «Idioma del texto».',
        })
      }
      if (given && other) {
        const skipped = await distribute(given.text, other, spoken, (doneCues, of) =>
          setTranscribeJob({ message: `Repartiendo tu texto en ${langLabel(other)}… ${doneCues}/${of}`, progress: 100 }),
        )
        if (reopened(epoch)) throw new Error(elsewhere)
        const left = skipped ? ` · ${skipped} palabras de tu texto no corresponden a nada de lo que se oye y se han dejado fuera` : ''
        return setTranscribeJob({ running: false, message: `${done} · tu texto, en la pestaña ${langLabel(other)}${left}`, error: null })
      }
      setTranscribeJob({ running: false, message: done, error: null })
    } catch (e: unknown) {
      setTranscribeJob({ running: false, error: e instanceof Error ? e.message : 'Error', message: '' })
    } finally {
      spent()
    }
  }

  return { start }
}

/** The most of a text sent with one batch: the server takes 1,500 words, and a window this size is plenty. */
const MAX_TEXT_WINDOW = 1_200

/**
 * A text in another language laid over the cues just transcribed, as that
 * language's tab: Claude says which of its words say what each cue says
 * (task `distribute`), and the words go on screen as they were written.
 *
 * A batch at a time, in order, each sent the stretch of the text it probably
 * covers — twice its share by length, so a batch that guessed short still has
 * the words — and the next starting where the last one stopped. Answers how
 * many words of the text nobody says, and so went nowhere.
 */
async function distribute(
  text: string,
  lang: string,
  spoken: string,
  progress: (done: number, of: number) => void,
): Promise<number> {
  const { subtitles: source, settings, sequenceId, epoch } = useSubtitleStore.getState()
  // Speakers' names and timecodes out, as the alignment takes them out.
  const words = textWords(text).flatMap(t => t.text.split(/\s+/))
  const chars = (cues: Subtitle[]) => cues.reduce((n, c) => n + c.text.length, 0)
  const pieces = new Map<number, string>()
  let at = 0
  let skipped = 0

  progress(0, source.length)
  for (let b = 0; b < source.length && at < words.length; b += TRANSLATION_BATCH) {
    const batch = source.slice(b, b + TRANSLATION_BATCH)
    const more = b + TRANSLATION_BATCH < source.length
    const left = words.length - at
    const share = Math.ceil((left * chars(batch)) / Math.max(1, chars(source.slice(b))))
    const size = Math.min(left, MAX_TEXT_WINDOW, more ? share * 2 + 40 : left)
    const data = await must('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: 'distribute',
        cues: batch.map(c => c.text),
        cueNumbers: batch.map(c => c.index),
        targetLang: lang,
        sourceLang: spoken,
        text: words.slice(at, at + size).join(' '),
        more,
        ...settings,
        sequenceId: sequenceId ?? undefined,
      }),
    })
    if (reopened(epoch)) return 0
    const got = (data.translations as string[] | undefined) ?? []
    batch.forEach((c, i) => pieces.set(c.index, got[i] ?? ''))
    at += Number(data.used) || 0
    skipped += Number(data.skipped) || 0
    progress(Math.min(b + TRANSLATION_BATCH, source.length), source.length)
  }

  useSubtitleStore.getState().setTranslation(lang, source.map(c => {
    const piece = pieces.get(c.index) ?? ''
    return { ...c, text: piece, machine: piece, sourceKey: sourceKey(c.text) }
  }))
  // What is left after the last cue is said by nobody.
  return skipped + words.length - at
}

/** Batches of the pass in flight at once: a feature is done in under a minute without a wall of requests. */
const CLEANUP_PARALLEL = 3

/**
 * Claude's pass over a transcription just in: what the recogniser misheard put
 * right from the words around it, fillers and stumbles out (buildCleanupPrompt).
 *
 * Applied by itself, as one undo step, to the lines nobody has touched since
 * they arrived; each changed line keeps what was heard (`heard`), which the
 * table shows and can put back, and `machine` becomes what Claude left, so its
 * changes are nobody's correction. A batch that fails stays as it was heard:
 * the transcription is paid for, and a pass is not worth losing it over.
 * Answers what to tell the user.
 */
async function cleanUp(
  segs: Subtitle[],
  lang: string,
  glossary: GlossaryEntry[],
  progress: (done: number, of: number) => void,
): Promise<string> {
  const { settings, sequenceId, epoch, renumbered } = useSubtitleStore.getState()
  const batches: Subtitle[][] = []
  for (let i = 0; i < segs.length; i += TRANSLATION_BATCH) batches.push(segs.slice(i, i + TRANSLATION_BATCH))
  const answers: (string[] | null)[] = batches.map(() => null)

  let next = 0
  let done = 0
  progress(0, segs.length)
  const worker = async () => {
    while (next < batches.length) {
      const i = next++
      const batch = batches[i]
      try {
        const data = await must('/api/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            task: 'clean',
            cues: batch.map(c => c.text),
            cueNumbers: batch.map(c => c.index),
            targetLang: lang,
            ...settings,
            sequenceId: sequenceId ?? undefined,
            glossary,
          }),
        })
        if (Array.isArray(data.translations)) answers[i] = data.translations as string[]
      } catch {
        // Left as heard; counted below.
      }
      done += batch.length
      progress(done, segs.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CLEANUP_PARALLEL, batches.length) }, worker))

  const missed = batches.reduce((n, b, i) => n + (answers[i] ? 0 : b.length), 0)
  const whole = missed ? ` · ${missed} sin repasar` : ''
  if (reopened(epoch)) return 'sin repasar'
  if (renumberedSince(renumbered)) return 'sin repasar: se partieron o borraron cues mientras tanto'

  const now = useSubtitleStore.getState()
  const current = new Map(now.subtitles.map(c => [c.index, c.text]))
  const fresh: Pick<Subtitle, 'index' | 'text' | 'machine' | 'heard'>[] = []
  batches.forEach((batch, i) =>
    answers[i]?.forEach((text, j) => {
      const heard = batch[j]
      // A line corrected by hand meanwhile keeps the correction.
      if (current.get(heard.index) !== heard.text || !text?.trim() || sameWords(text, heard.text)) return
      fresh.push({ index: heard.index, text, machine: text, heard: heard.text })
    }),
  )
  if (fresh.length) {
    now.pushUndo()
    now.setCues('source', fresh)
  }
  return `Claude corrigió ${fresh.length}${whole}`
}

/**
 * The file in the viewer up to the bucket, to be transcribed from there.
 *
 * Whole, so it plays back from the bucket later — unless it is a master that
 * would not fit, in which case the audio alone goes, as it always did, and
 * playback stays local to this session. Remembered rather than used and
 * forgotten: the save attaches it to the sequence, and a translation names it
 * as the material it belongs to.
 */
async function sendForTranscription(file: File, playback: Playback, say: (message: string, progress: number) => void): Promise<string> {
  const isVideo = playback.contentType.startsWith('video/')
  let upload: Blob = file
  let uploadName = file.name
  let uploadType = playback.contentType
  if (file.size > MAX_UPLOAD_BYTES) {
    say('Demasiado grande para subir entero — extrayendo el audio…', 40)
    // Decoded again rather than held since loading: a feature's samples
    // kept in memory for a transcription nobody may ask for is the wrong
    // way round, and only a master this size needs them twice.
    const decoded = await decodeAudio(file)
    if (!decoded) throw new Error('El archivo pasa de 1 GB y no se pudo extraer el audio para subirlo')
    upload = new Blob([audioBufferToWav(decoded.buffer)], { type: 'audio/wav' })
    uploadName = file.name.replace(/\.[^.]+$/, '.wav')
    uploadType = 'audio/wav'
  }
  say(isVideo && upload === file ? 'Subiendo el vídeo…' : 'Subiendo el audio…', 55)
  return uploadMedia(upload, uploadName, uploadType, playback)
}

/* ── Cuadrar con un montaje nuevo ───────────────────────────────────────── */

/** Below this share of their words found in the new cut, the cues are not what it says, and nothing moves. */
const MIN_RECUT_AGREEMENT = 0.3

/** How the carrying-over of a track to a new cut is going, or how it went. */
export interface RecutJob {
  running: boolean
  text: string
  failed?: boolean
  /** Cues the new cut does not say, by their number now. */
  missing?: number[]
}

/**
 * The cues carried over to the cut now in the viewer, while work goes on.
 *
 * The new cut is transcribed only for its words and their times — the cues
 * stay as they are, and each moves by however far its words moved
 * (lib/subtitles/recut.ts). It is read against the track as it is when the
 * words come back, not as it was when this started, so lines edited meanwhile
 * keep their edit and split cues are not misplaced. One undo step takes it
 * all back. Billed as the new cut's transcription: once for that material.
 */
export function useRecut() {
  const spent = useSpent()
  const [job, setJob] = useState<RecutJob | null>(null)

  async function start() {
    const { playback, mediaId, srcLang, settings, epoch } = useSubtitleStore.getState()
    const say = (text: string) => setJob({ running: true, text: `Cuadrando · ${text}` })
    try {
      say('preparando el vídeo…')
      const id = playback?.file ? await sendForTranscription(playback.file, playback, m => say(m.toLowerCase())) : (mediaId ?? playback?.mediaId)
      if (!id || !playback) throw new Error('No hay vídeo que escuchar: carga el montaje nuevo para cuadrar.')
      if (reopened(epoch)) return setJob(null)
      if (playback.file) useSubtitleStore.getState().setMediaId(id)

      say('escuchando el montaje nuevo…')
      const data = await must('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaId: id, language: resolveLanguage(srcLang)?.code, ...settings, words: true }),
      })
      spent()
      const now = useSubtitleStore.getState()
      // Still this material: another file loaded meanwhile is not what was heard.
      const same = now.playback === playback || (!!playback.file && now.playback?.file === playback.file)
      if (reopened(epoch) || !same) return setJob(null)

      const heard = (data.words as TimedWord[] | undefined) ?? []
      const r = recut(now.subtitles, heard, { duration: playback.durationSeconds ?? undefined })
      if (r.matched < r.total * MIN_RECUT_AGREEMENT) {
        throw new Error('Los subtítulos no se parecen a lo que se oye en este vídeo: no se ha movido nada. ¿Está el original en otro idioma?')
      }
      const before = new Map(now.subtitles.map(c => [c.index, c]))
      const moved = [...r.times].filter(([n, t]) => !r.missing.includes(n) && (before.get(n)?.start !== t.start || before.get(n)?.end !== t.end)).length
      now.pushUndo()
      now.retimeMany(r.times)
      const renumber = now.reorderByTime()
      const missing = r.missing.map(n => renumber?.get(n) ?? n).sort((a, b) => a - b)
      setJob({
        running: false,
        text: moved || missing.length
          ? `${moved === 1 ? '1 cue cuadrado' : `${moved} cues cuadrados`} con el montaje nuevo${
            missing.length ? ` · ${missing.length === 1 ? '1 no se oye' : `${missing.length} no se oyen`} en él` : ''}. Ctrl+Z lo deshace.`
          : 'Los cues ya estaban cuadrados con este montaje.',
        missing,
      })
    } catch (err) {
      setJob({ running: false, failed: true, text: err instanceof Error ? err.message : 'No se pudo cuadrar.' })
    }
  }

  return { job, start, close: () => setJob(null) }
}

/**
 * A file up to the bucket: a grant from our API, then the bytes straight to
 * object storage — routing them through our own API would cap the file at the
 * platform's request-body limit. Resolves to the row's id only once the object
 * is there, so nothing gets to name an upload that never arrived.
 *
 * Once per file: the timeline sends a picture as soon as it is loaded, so it
 * stays with the sequence whatever happens next, and Transcribir pressed
 * meanwhile waits on that same upload instead of sending the file again. One
 * that failed is forgotten, for the next try to start over.
 */
const uploads = new WeakMap<Blob, Promise<string>>()

export function uploadMedia(
  blob: Blob,
  filename: string,
  contentType: string,
  meta: Pick<Playback, 'durationSeconds' | 'peaks'>,
): Promise<string> {
  let going = uploads.get(blob)
  if (!going) {
    going = sendMedia(blob, filename, contentType, meta)
    uploads.set(blob, going)
    going.catch(() => uploads.delete(blob))
  }
  return going
}

async function sendMedia(
  blob: Blob,
  filename: string,
  contentType: string,
  meta: Pick<Playback, 'durationSeconds' | 'peaks'>,
): Promise<string> {
  const grant = await must('/api/media', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({
      filename,
      contentType,
      bytes: blob.size,
      // Read off the file when it was loaded; absent when it would not decode.
      durationSeconds: meta.durationSeconds ?? undefined,
      peaks: meta.peaks.length ? meta.peaks : undefined,
    }),
  })
  const put = await api(grant.uploadUrl as string, {
    method:  'PUT',
    body:    blob,
    headers: { 'Content-Type': contentType },
  })
  if (!put.ok) throw new Error(put.status ? `La subida falló (HTTP ${put.status})` : put.error)
  return grant.mediaId as string
}

/** 16-bit mono PCM of the first channel, for a master too big to upload whole. */
function audioBufferToWav(buffer: AudioBuffer): ArrayBuffer {
  const samples    = buffer.getChannelData(0)
  const dataLength = samples.length * 2
  const wav        = new ArrayBuffer(44 + dataLength)
  const v          = new DataView(wav)
  const ws  = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)) }
  const w32 = (off: number, n: number) => v.setUint32(off, n, true)
  const w16 = (off: number, n: number) => v.setUint16(off, n, true)
  ws(0, 'RIFF'); w32(4, 36 + dataLength); ws(8, 'WAVE')
  ws(12, 'fmt '); w32(16, 16); w16(20, 1); w16(22, 1)
  w32(24, buffer.sampleRate); w32(28, buffer.sampleRate * 2); w16(32, 2); w16(34, 16)
  ws(36, 'data'); w32(40, dataLength)
  let off = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true); off += 2
  }
  return wav
}

/* ── Exportar ───────────────────────────────────────────────────────────── */

function download(filename: string, blob: Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  // The object URL pins the blob in memory until the document goes away, and
  // a session of exports on a feature-length project is real memory.
  setTimeout(() => URL.revokeObjectURL(a.href), 0)
}

/** The tab on screen as a subtitle file, as it would be delivered; null when it has no cues. */
export function tabText(fmt: SubtitleFormat): string | null {
  const { subtitles, translations, activeTab, settings } = useSubtitleStore.getState()
  const cues = activeTab === 'source' ? subtitles : translations[activeTab]
  if (!cues?.length) return null
  const subs = finalSubs(cues, settings.outputMode, qcFor(settings))
  return formatSubs(subs, fmt, { lang: activeTab, title: activeTab })
}

export function useExport() {
  function tab(fmt: SubtitleFormat) {
    const text = tabText(fmt)
    if (text === null) return
    const { activeTab } = useSubtitleStore.getState()
    // The BOM matters: Excel misreads accented characters in UTF-8 CSV without
    // one, and some players expect it in SRT.
    download(`${slugify(activeTab)}.${fmt}`, new Blob([bomFor(fmt) + text], { type: 'text/plain;charset=utf-8' }))
  }

  /**
   * Every language in one sheet — the file a client is actually sent.
   *
   * Built from the translations as they are, keyed to the source cue list,
   * which is the thing every language does share.
   */
  function all(fmt: 'xlsx' | 'csv') {
    const { subtitles, translations, sequenceName } = useSubtitleStore.getState()
    const langs = Object.keys(translations)
    if (!subtitles.length || !langs.length) return

    const rows = sheetRows(subtitles, translations, langs)
    const name = `${slugify(sequenceName || 'subtitles')}_all_languages`

    if (fmt === 'csv') {
      download(`${name}.csv`, new Blob([bomFor('csv') + rowsToCsv(rows)], { type: 'text/csv;charset=utf-8' }))
      return
    }
    download(
      `${name}.xlsx`,
      new Blob([rowsToXlsx(rows) as unknown as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    )
  }

  /**
   * The tab on screen as prose to read — paragraphs, each under the time it
   * starts — rather than as cues to play. See lib/subtitles/transcript.ts.
   */
  function transcript(fmt: 'docx' | 'txt') {
    const { subtitles, translations, activeTab, sequenceName, srcLang } = useSubtitleStore.getState()
    const cues = activeTab === 'source' ? subtitles : translations[activeTab]
    if (!cues?.length) return
    const heading = {
      title: sequenceName.trim() || 'Transcripción',
      detail: activeTab === 'source' ? sourceLabel(srcLang) : shortLang(activeTab),
    }
    const name = `${slugify(heading.title)}_${slugify(heading.detail)}`

    if (fmt === 'txt') {
      download(`${name}.txt`, new Blob([transcriptText(cues, heading)], { type: 'text/plain;charset=utf-8' }))
      return
    }
    download(
      `${name}.docx`,
      new Blob([transcriptDocx(cues, heading) as unknown as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    )
  }

  return { tab, all, transcript }
}
