'use client'

import { useState } from 'react'

import { send } from '@/lib/api'
import { resolveLanguage } from '@/lib/lang'
import { useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import { langCode, tabText } from './useJobs'

/**
 * «Enviar al portal», in Entregar: the tab on screen, as the file Exportar
 * would download, to the video in Keweke's portal the sequence was opened from.
 * Only there when it was — the sequence remembers which video (settings.portal).
 *
 * What is on screen goes, saved or not, the way an export would. The portal
 * keeps one subtitle per video and language: a new one arrives hidden until it
 * is published there, and one already published is replaced where the client
 * sees it.
 */
export default function SendToPortal() {
  const { settings, activeTab, srcLang, sequenceName, subtitles, translations } = useSubtitleStore()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const video = settings.portal
  if (!video) return null

  const lang = activeTab === 'source' ? srcLang : activeTab
  const idioma = resolveLanguage(lang)?.code.toLowerCase() ?? null
  const label = activeTab === 'source' ? 'el original' : langCode(activeTab)
  const cues = activeTab === 'source' ? subtitles : translations[activeTab]

  const go = async () => {
    const texto = tabText('vtt')
    if (!texto || !idioma) return
    setBusy(true)
    setResult(null)
    const r = await send('/api/portal-subtitles', { project: video.project, file: video.file, idioma, texto, nombre: sequenceName })
    setBusy(false)
    setResult(r.ok
      ? { ok: true, text: `Enviado al portal en ${idioma.toUpperCase()}. Si es nuevo, llega oculto: publícalo allí.` }
      : { ok: false, text: r.error })
  }

  return (
    <div>
      <span className="caps">Portal de Keweke</span>
      <button className={`btn ${s.follows}`} data-cmd="Enviar al portal la pestaña en pantalla" aria-busy={busy || undefined}
        disabled={!cues?.length || !idioma} onClick={() => void go()}>
        Enviar {label} al portal
      </button>
      <div className={`${s.hint} ${s.follows}`}>
        {idioma
          ? <>Al vídeo «{video.name || 'Vídeo de Frame.io'}». Si ese idioma ya está publicado, el cliente verá el cambio.</>
          : activeTab === 'source'
            ? 'Di en Propiedades en qué idioma está el original para poder enviarlo.'
            : `No sé qué código de idioma es «${activeTab}», y el portal lo necesita.`}
      </div>
      {result && <div className={`${s.jobMsg} ${s.follows}`} data-tone={result.ok ? 'ok' : 'danger'} role={result.ok ? 'status' : 'alert'}>{result.text}</div>}
    </div>
  )
}
