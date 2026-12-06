'use client'

import { useState } from 'react'

import type { GlossaryEntry } from '@/lib/ai/prompt'
import { send } from '@/lib/api'
import { addVariant, compileVariants, qcFor, reflowText, type Substitution } from '@/lib/subtitles'
import { useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'

/**
 * A name just corrected by hand, offered to correct in every other line of the
 * sequence and to remember for the next transcription.
 *
 * Remembering files the misspelling as a glossary variant — the project's, the
 * client's or the organisation's — so Scribe's next attempt is respelled on
 * arrival. Every choice also corrects the rest of this sequence: remembering
 * a spelling and leaving it wrong three lines down would be a strange answer.
 */
export default function RespellOffer({ fix, onClose }: { fix: Substitution; onClose: () => void }) {
  const {
    subtitles, translations, settings, glossary, client, org,
    pushUndo, updateSource, updateSubtitle, setGlossary, setClient, setOrg,
  } = useSubtitleStore()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const respell = compileVariants([{ term: fix.to, variants: [fix.from] }])
  const others = [subtitles, ...Object.values(translations)].flat().filter(c => respell(c.text) !== c.text).length

  /** Every line still saying it wrong, in every language: names are the same in all of them. */
  function correct() {
    if (!others) return
    const qc = qcFor(settings)
    // Line breaks a person chose are kept unless the new spelling no longer fits them.
    const fit = (t: string) => (t.split('\n').every(l => l.length <= qc.maxChars) ? t : reflowText(t, qc.maxChars, qc.maxLines))
    pushUndo()
    for (const c of subtitles) if (respell(c.text) !== c.text) updateSource(c.index, fit(respell(c.text)))
    for (const [lang, cues] of Object.entries(translations)) {
      for (const c of cues) if (respell(c.text) !== c.text) updateSubtitle(lang, c.index, fit(respell(c.text)))
    }
  }

  async function remember(into: 'project' | 'client' | 'org') {
    const pick = { term: fix.to, variant: fix.from }
    if (into === 'project') {
      // Saved with the sequence, like any other edit to the project's list here.
      setGlossary(addVariant(glossary, pick.term, pick.variant) as GlossaryEntry[])
    } else {
      setBusy(into)
      setError(null)
      if (into === 'client' && client) {
        const r = await send<{ client: { glossary: GlossaryEntry[] } }>(`/api/clients/${client.id}`, { addVariant: pick }, 'PATCH')
        if (!r.ok) { setBusy(null); setError(r.error); return }
        setClient({ ...client, glossary: r.json.client.glossary })
      } else if (into === 'org' && org) {
        const r = await send<{ glossary: GlossaryEntry[] }>('/api/organization/glossary', { addVariant: pick }, 'PATCH')
        if (!r.ok) { setBusy(null); setError(r.error); return }
        setOrg({ ...org, glossary: r.json.glossary })
      }
    }
    correct()
    onClose()
  }

  return (
    <div className={s.respell} role="status">
      <span>
        «{fix.from}» → <b>{fix.to}</b>
        {others > 0 && <span className={s.respellMuted}> · {others === 1 ? 'queda 1 más' : `quedan ${others} más`} en esta secuencia</span>}
      </span>
      {others > 0 && (
        <button className="btn" disabled={busy !== null} onClick={() => { correct(); onClose() }}>
          {others === 1 ? 'Corregirla' : `Corregir las ${others}`}
        </button>
      )}
      <span className="caps">Recordar en</span>
      <button className="btn" disabled={busy !== null} onClick={() => void remember('project')}>Proyecto</button>
      {client && (
        <button className="btn" disabled={busy !== null} aria-busy={busy === 'client' || undefined} onClick={() => void remember('client')}>
          {client.name}
        </button>
      )}
      {org && (
        <button className="btn" disabled={busy !== null} aria-busy={busy === 'org' || undefined} onClick={() => void remember('org')}>
          {org.name}
        </button>
      )}
      {error && <span className={s.respellError}>{error}</span>}
      <button className="btn btn-quiet btn-icon" aria-label="Descartar" disabled={busy !== null} onClick={onClose}>×</button>
    </div>
  )
}
