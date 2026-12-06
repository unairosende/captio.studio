'use client'

import { useRef, useState, useSyncExternalStore, type DragEvent } from 'react'

import { dropImport, fetchImport, parseStoredImport, readStoredImport, subscribeImport } from '@/lib/portalImport'
import { useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import { ANY_FILE, NO_CUES_PASTED, useImport } from './useJobs'

/**
 * What an empty sequence shows where the cues will be: the way in.
 *
 * One place takes any of it — a video or a sound, which the viewer plays and
 * Transcribir sends; subtitles or plain text, which become the cues — chosen,
 * dropped anywhere on this side, or pasted. The viewer and the wave are not
 * drawn until there is something to show in them.
 */
export default function Intake({ onMore }: {
  /** The Importar step, with the format to read pasted text as. */
  onMore: () => void
}) {
  const importJob = useImport()
  const fileRef = useRef<HTMLInputElement>(null)
  const [paste, setPaste] = useState('')
  const [over, setOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pasteError, setPasteError] = useState(false)

  const take = (f: File | undefined): boolean => {
    if (!f) return false
    const ok = importJob.any(f)
    setError(ok ? null : `${f.name} no es un vídeo, un audio ni un archivo de subtítulos o texto.`)
    return ok
  }

  // A video sent from a Frame.io portal through /importar, waiting in this tab.
  const portal = parseStoredImport(useSyncExternalStore(subscribeImport, readStoredImport, () => ''))
  const [progress, setProgress] = useState<number | null | undefined>(undefined)
  const busy = progress !== undefined

  const bring = async () => {
    if (!portal) return
    setError(null)
    setProgress(null)
    try {
      const file = await fetchImport(portal, setProgress)
      dropImport()
      // Remembered with the sequence: what «Enviar al portal» sends back to.
      if (take(file) && portal.video) useSubtitleStore.getState().setSettings({ portal: portal.video })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se ha podido descargar el vídeo.')
    } finally {
      setProgress(undefined)
    }
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    take(e.dataTransfer.files[0])
  }

  return (
    <div className={s.main}>
      <div
        className={s.intake}
        onDragOver={e => { e.preventDefault(); setOver(true) }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) }}
        onDrop={onDrop}
      >
        <div className={s.intakeBody}>
          <h2>Importa el material</h2>
          {portal && (
            <div className="card">
              <span className="caps">Vídeo de Frame.io</span>
              <div className={s.file}>{portal.name}</div>
              <div className={`${s.chips} ${s.follows}`}>
                <button className="btn btn-primary" aria-busy={busy || undefined} onClick={() => void bring()}>Importar</button>
                <button className="btn btn-quiet" disabled={busy} onClick={() => { setError(null); dropImport() }}>Descartar</button>
              </div>
              {busy && <div className={`${s.hint} ${s.follows}`}>{progress === null ? 'Descargando de Frame.io…' : `Descargando de Frame.io… ${progress} %`}</div>}
            </div>
          )}
          <input ref={fileRef} type="file" accept={ANY_FILE} hidden
            onChange={e => { take(e.target.files?.[0]); e.target.value = '' }} />
          <button type="button" className={`${s.drop} ${s.dropLarge}`} data-over={over || undefined} onClick={() => fileRef.current?.click()}>
            <span>Suelta aquí un archivo o elígelo</span>
            <small>Vídeo · audio · SRT · VTT · TXT · CSV</small>
          </button>
          {error && <div className={s.jobMsg} data-tone="danger" role="alert">{error}</div>}
          <div className={s.hint}>El vídeo o el audio se ve en el visor y se transcribe; los subtítulos y el texto entran como cues.</div>
          <div>
            <label className="caps" htmlFor="intakePaste">O pega el texto</label>
            <textarea id="intakePaste" className="field" rows={5} value={paste} onChange={e => { setPaste(e.target.value); setPasteError(false) }}
              placeholder="SRT, VTT, CSV o una línea por cue…" spellCheck={false} />
            <div className={`${s.chips} ${s.follows}`}>
              <button className="btn" disabled={!paste.trim()}
                onClick={() => { if (importJob.fromText(paste, 'auto')) setPaste(''); else setPasteError(true) }}>Leer lo pegado</button>
              <button className="btn btn-quiet" onClick={onMore}>Elegir el formato</button>
            </div>
            {pasteError && <div className={`${s.jobMsg} ${s.follows}`} data-tone="danger" role="alert">{NO_CUES_PASTED}</div>}
          </div>
        </div>
      </div>
    </div>
  )
}
