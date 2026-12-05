'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useSyncExternalStore } from 'react'

import { keepImport, parseStoredImport, readImportHash, readStoredImport, subscribeImport } from '@/lib/portalImport'

import s from './importar.module.css'

function subscribeHash(listener: () => void): () => void {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

/**
 * The video and the projects it could go in.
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

  // Out of the address as soon as it is read, and kept for the editor.
  useEffect(() => {
    const link = hash && readImportHash(hash)
    if (!link) return
    keepImport(link)
    history.replaceState(null, '', window.location.pathname)
  }, [hash])

  if (hash === null) return null

  return (
    <main className={s.page}>
      <div className={`card ${s.box}`}>
        {item ? (
          <>
            <div className="card-head">
              <h2>Importar un vídeo de Frame.io</h2>
            </div>
            <p className={s.name}>{item.name}</p>
            {projects.length ? (
              <>
                <span className="caps">¿En qué proyecto?</span>
                <div className={s.list}>
                  {projects.map(p => (
                    <button key={p.id} type="button" className="row" onClick={() => router.push(`/translate?project=${p.id}`)}>
                      {p.name}
                    </button>
                  ))}
                </div>
                <p className={s.hint}>Se abre una secuencia nueva, y el vídeo se descarga cuando le des a Importar.</p>
              </>
            ) : (
              <p className={s.hint}>Aún no hay ningún proyecto. <Link href="/dashboard">Crea uno</Link> y vuelve a abrir el vídeo desde el portal.</p>
            )}
          </>
        ) : (
          <>
            <div className="card-head">
              <h2>No hay ningún vídeo que importar</h2>
            </div>
            <p className={s.hint}>
              Este enlace no trae un vídeo de Frame.io, o ya se ha usado. Vuelve a abrirlo desde el portal; si te ha pedido entrar,
              el enlace se ha perdido por el camino y hay que pulsarlo otra vez. <Link href="/dashboard">Ir a los proyectos</Link>
            </p>
          </>
        )}
      </div>
    </main>
  )
}
