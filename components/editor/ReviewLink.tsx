'use client'

import { useState } from 'react'

import { send } from '@/lib/api'
import { REVIEW_LINK_EXPIRY_DAYS } from '@/lib/auth/expiry'
import type { ReviewLinkRow } from '@/lib/db/review-links'
import { canAdmin, useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'

/**
 * «Enlace de revisión», in Enviar: a link that opens this sequence and no
 * other, for a client outside Keweke's portal — the portal's clients get the
 * same link through «Enviar al portal». The one the sequence already has comes
 * back while it has time left, so the client keeps one address.
 *
 * The project page still makes links to a whole project.
 */
export default function ReviewLink() {
  const { projectId, sequenceId, sequenceName } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<{ url: string; until: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!projectId) return null

  const make = async () => {
    setBusy(true)
    setError(null)
    const r = await send<{ link: ReviewLinkRow }>(`/api/projects/${projectId}/review-links`, { sequenceId })
    setBusy(false)
    if (!r.ok) { setError(r.error); return }
    const url = `${window.location.origin}/r/${r.json.link.token}/${sequenceId}`
    const until = new Date(r.json.link.expires_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })
    setLink({ url, until })
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      // Refused: the URL is on screen to copy by hand.
    }
  }

  const copy = async () => {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link.url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div>
      <span className="caps">Revisión del cliente</span>
      {link ? (
        <>
          <input className={`field ${s.follows}`} readOnly value={link.url} aria-label="Enlace de revisión"
            onFocus={e => e.currentTarget.select()} />
          <button className={`btn ${s.follows}`} onClick={() => void copy()}>{copied ? 'Copiado' : 'Copiar enlace'}</button>
          <div className={`${s.hint} ${s.follows}`}>
            Abre solo «{sequenceName}» hasta el {link.until}. El cliente comenta y propone correcciones sin cuenta, y te llega un correo cuando pulsa «Enviar revisión».
          </div>
        </>
      ) : (
        <>
          <button className={`btn ${s.follows}`} aria-busy={busy || undefined} disabled={!sequenceId || !mayAdmin} onClick={() => void make()}>
            Enlace de revisión de esta secuencia
          </button>
          <div className={`${s.hint} ${s.follows}`}>
            {sequenceId
              ? `Para un cliente de fuera del portal: abre solo esta secuencia y caduca a los ${REVIEW_LINK_EXPIRY_DAYS} días.`
              : 'Guarda la secuencia para poder enviársela al cliente.'}
          </div>
        </>
      )}
      {error && <div className={`err ${s.follows}`}>{error}</div>}
    </div>
  )
}
