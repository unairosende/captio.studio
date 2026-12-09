'use client'

import { useEffect, useRef, useState } from 'react'

import { send } from '@/lib/api'
import { knownSource, resolveLanguage, shortLang } from '@/lib/lang'
import { PORTAL_IDIOMA, type PortalReply } from '@/lib/portalSend'
import { canAdmin, useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import { tabText } from './useJobs'

/**
 * «Enviar al portal», in Enviar: the tab on screen, as the file Exportar
 * would download, to the video in Keweke's portal the sequence was opened from.
 * Only there when it was — the sequence remembers which video (settings.portal).
 *
 * What is on screen goes, saved or not, the way an export would. The portal
 * keeps one subtitle per video and language: a new one arrives hidden until it
 * is published there, and one already published is replaced where the client
 * sees it.
 *
 * Once it has gone, the panel says so in a way that can be seen from across
 * the room, and links to the video in the portal when the portal gives one.
 * The sequence goes too, saved: the portal offers its client a review link to
 * it from the same video (app/api/portal-subtitles).
 * What it says belongs to the language it was sent in: switch tab and the
 * button is ready for the next one.
 *
 * A language this app cannot name — «vlaams» — still goes: whoever sends it
 * types the code the portal files it under, and the portal names it from there.
 */
export default function SendToPortal() {
  const { settings, activeTab, srcLang, sequenceId, sequenceName, subtitles, translations } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<PortalReply & { idioma: string; at: string } | null>(null)
  const [error, setError] = useState<{ idioma: string; text: string } | null>(null)
  // Codes typed for languages resolveLanguage cannot name, by language, for as long as the editor is open.
  const [codes, setCodes] = useState<Record<string, string>>({})
  // This sits at the bottom of Enviar, under the review link: bring the answer into view.
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { if (sent) box.current?.scrollIntoView({ block: 'nearest' }) }, [sent])
  const video = settings.portal
  if (!video) return null

  const lang = activeTab === 'source' ? knownSource(srcLang) : activeTab
  const known = lang ? resolveLanguage(lang)?.code.toLowerCase() ?? null : null
  const typed = lang && !known ? (codes[lang] ?? '').trim().toLowerCase() : ''
  const idioma = known ?? (PORTAL_IDIOMA.test(typed) ? typed : null)
  // A language captio cannot name goes under the tab's name, not the bare code the portal would show
  const etiqueta = lang && !known ? lang.charAt(0).toUpperCase() + lang.slice(1) : null
  const label = activeTab === 'source' ? 'el original' : shortLang(activeTab)
  const cues = activeTab === 'source' ? subtitles : translations[activeTab]

  const go = async () => {
    const texto = tabText('vtt')
    if (!texto || !idioma) return
    setBusy(true)
    setError(null)
    const r = await send<PortalReply>('/api/portal-subtitles', { project: video.project, file: video.file, idioma, etiqueta, texto, nombre: sequenceName, sequence: sequenceId })
    setBusy(false)
    if (!r.ok) {
      setError({ idioma, text: r.error })
      return
    }
    const at = new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
    setSent({ idioma, at, publicado: r.json.publicado ?? null, url: r.json.url ?? null })
  }
  const done = sent && sent.idioma === idioma ? sent : null

  return (
    <div>
      <span className="caps">Portal de Keweke</span>
      {lang && !known && (
        <input className={`field ${s.follows}`} value={codes[lang] ?? ''} placeholder="Código del idioma, p. ej. nl-be"
          aria-label={`Código de «${lang}» en el portal`} aria-invalid={(typed && !idioma) || undefined}
          autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={35}
          onChange={e => setCodes(c => ({ ...c, [lang]: e.target.value }))} />
      )}
      <button className={`btn ${s.follows}`} data-cmd="Enviar al portal la pestaña en pantalla" aria-busy={busy || undefined}
        disabled={!cues?.length || !idioma || !mayAdmin} onClick={() => void go()}>
        {done ? `Volver a enviar ${label}` : `Enviar ${label} al portal`}
      </button>
      {!done && <div className={`${s.hint} ${s.follows}`}>
        {idioma
          ? <>Al vídeo «{video.name || 'Vídeo de Frame.io'}». Si ese idioma ya está publicado, el cliente verá el cambio.</>
          : !lang
            ? 'Di en Propiedades en qué idioma está el original para poder enviarlo.'
            : `captio no sabe qué código lleva «${lang}». Escribe el que quieras para el portal: nl-be es el flamenco; pt-br, el portugués de Brasil. Allí saldrá como «${etiqueta}».`}
      </div>}
      {done && (
        <div ref={box} className={`${s.portalSent} ${s.follows}`} role="status">
          <strong>✓ En el portal · {etiqueta ?? done.idioma.toUpperCase()} · {done.at}</strong>
          <span>Al vídeo «{video.name || 'Vídeo de Frame.io'}».</span>
          <span>
            {done.publicado === true ? 'Ya estaba publicado: el cliente ve el cambio.'
              : done.publicado === false ? 'Llega oculto: publícalo en el portal cuando quieras que el cliente lo vea.'
                : 'Si es nuevo, llega oculto: publícalo en el portal cuando quieras que el cliente lo vea.'}
          </span>
          {sequenceId && <span>Con los subtítulos publicados, el cliente puede revisarlos en captio desde el mismo vídeo.</span>}
          {done.url && <a className="btn" href={done.url} target="_blank" rel="noopener noreferrer">Ver en el portal</a>}
        </div>
      )}
      {error && error.idioma === idioma && <div className={`${s.jobMsg} ${s.follows}`} data-tone="danger" role="alert">{error.text}</div>}
    </div>
  )
}
