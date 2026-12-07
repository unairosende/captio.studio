'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState, useSyncExternalStore } from 'react'

import { api, send } from '@/lib/api'
import type { SequenceSummary } from '@/lib/db/sequences'
import { keepImport, parseStoredImport, readImportHash, readStoredImport, subscribeImport } from '@/lib/portalImport'

import s from './importar.module.css'

function subscribeHash(listener: () => void): () => void {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

/**
 * The video and the project it goes in: one already there, or a new one
 * named here — unless the video is in captio already, from an earlier trip
 * through here: then its sequence opens, or the list of them when there are
 * several.
 *
 * The link leaves the address bar as soon as it is read — it is a key to the
 * video while it lasts — and waits in this tab; the editor of the project
 * picked offers it where a file would be dropped, and nothing is downloaded
 * until someone there says so.
 */
export default function ImportarClient({ projects }: { projects: { id: string; name: string }[] }) {
  const router = useRouter()
  // null on the server, which never sees the fragment: nothing is drawn until the browser has read it.
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash, () => null)
  const stored = useSyncExternalStore(subscribeImport, readStoredImport, () => '')
  const fromLink = hash === null ? null : readImportHash(hash)
  // After a reload the address has nothing left, and the video still waits.
  const item = fromLink ?? parseStoredImport(stored)
  const file = item?.video?.file

  // The sequences already made from this very video, once asked.
  const [found, setFound] = useState<{ file: string; sequences: SequenceSummary[] } | null>(null)
  useEffect(() => {
    if (!file) return
    let live = true
    void api<{ sequences: SequenceSummary[] }>(`/api/sequences?frameio=${file}`).then(r => {
      if (!live) return
      // Not found, or not asked: the choice of project, as before.
      const sequences = r.ok ? r.json.sequences : []
      // Replaced, so Back does not land here and send them straight on again.
      if (sequences.length === 1) router.replace(`/translate?sequence=${sequences[0].id}`)
      else setFound({ file, sequences })
    })
    return () => { live = false }
  }, [file, router])
  const many = found && found.file === file ? found.sequences : []

  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const create = async () => {
    const n = name.trim()
    if (!n || creating) return
    setCreating(true)
    setError(null)
    const r = await send<{ project: { id: string } }>('/api/projects', { name: n })
    if (!r.ok) {
      setCreating(false)
      setError(r.error)
      return
    }
    // Still busy while the editor loads: a second click would make a second project.
    router.push(`/translate?project=${r.json.project.id}`)
  }

  // Out of the address as soon as it is read, and kept for the editor.
  useEffect(() => {
    const link = hash && readImportHash(hash)
    if (!link) return
    keepImport(link)
    history.replaceState(null, '', window.location.pathname)
  }, [hash])

  if (hash === null) return null
  // Said, not left blank: a database asleep can take seconds to answer.
  const checking = Boolean(file) && found?.file !== file
  const projectName = new Map(projects.map(p => [p.id, p.name]))

  return (
    <main className={s.page}>
      <div className={`card ${s.box}`}>
        {item ? (
          <>
            <div className="card-head">
              <h2>Importar un vídeo de Frame.io</h2>
            </div>
            <p className={s.name}>{item.name}</p>
            {checking ? (
              <p className={s.hint} role="status">Buscando si ya está en captio…</p>
            ) : (
              <>
                {many.length > 0 && (
                  <>
                    <span className="caps">Ya está en captio</span>
                    <div className={s.list}>
                      {many.map(q => (
                        <button key={q.id} type="button" className="row" disabled={creating} onClick={() => router.push(`/translate?sequence=${q.id}`)}>
                          {q.name} · {projectName.get(q.project_id) ?? 'otro proyecto'} · {new Date(q.updated_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
                        </button>
                      ))}
                    </div>
                  </>
                )}
                {projects.length > 0 && (
                  <>
                    <span className="caps">{many.length > 0 ? 'O una secuencia nueva, ¿en qué proyecto?' : '¿En qué proyecto?'}</span>
                    <div className={s.list}>
                      {projects.map(p => (
                        <button key={p.id} type="button" className="row" disabled={creating} onClick={() => router.push(`/translate?project=${p.id}`)}>
                          {p.name}
                        </button>
                      ))}
                    </div>
                  </>
                )}
                <form className={s.create} onSubmit={e => { e.preventDefault(); void create() }}>
                  <label className="caps" htmlFor="importarNuevo">{projects.length ? 'O en un proyecto nuevo' : 'En un proyecto nuevo'}</label>
                  <div className={s.createRow}>
                    <input id="importarNuevo" className="field" value={name} placeholder="La película, la serie, la campaña…"
                      aria-invalid={error ? true : undefined} onChange={e => { setName(e.target.value); setError(null) }} />
                    <button type="submit" className="btn btn-primary" disabled={!name.trim()} aria-busy={creating || undefined}>Crear y abrir</button>
                  </div>
                  {error && <p className="err" role="alert">{error}</p>}
                </form>
                <p className={s.hint}>Se abre una secuencia nueva, y el vídeo se descarga cuando le des a Importar.</p>
              </>
            )}
          </>
        ) : (
          <>
            <div className="card-head">
              <h2>No hay ningún vídeo que importar</h2>
            </div>
            <p className={s.hint}>
              Este enlace no trae un vídeo de Frame.io, o ya se ha usado. Vuelve a abrirlo desde el portal.{' '}
              <Link href="/dashboard">Ir a los proyectos</Link>
            </p>
          </>
        )}
      </div>
    </main>
  )
}
