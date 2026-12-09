'use client'

import { useState } from 'react'

import { DEFAULT_LANGS, langLabel, resolveLanguage } from '@/lib/lang'

import s from './editor.module.css'

const OTHER = '__other__'

/**
 * A language: the short list, or any other typed in.
 *
 * What is typed is resolved to the English name the app stores and prompts
 * with — «euskera» becomes Basque, code EU — and kept as written when it is not
 * a language this can name, since the translator still understands it. It is
 * committed on Enter or on leaving the field, not per keystroke: the sequence
 * fields save on every change.
 */
export default function LangPicker({ id, value, onChange, auto = false, same, locked }: {
  id: string
  value: string
  onChange: (lang: string) => void
  /** Offer 'Auto-detect': the language of the audio, never a target. */
  auto?: boolean
  /** Offer '' under this name: «the audio's», for a language that may be no other. */
  same?: string
  /** Why it cannot be changed here, when it cannot: shown as its tooltip. */
  locked?: string
}) {
  const [typing, setTyping] = useState(false)
  const [draft, setDraft] = useState('')

  const options = [...(same ? [''] : []), ...(auto ? ['Auto-detect'] : []), ...DEFAULT_LANGS]
  // A language picked here before, or saved with the sequence, stays visible as what is chosen.
  if (value && !options.includes(value)) options.push(value)

  const resolved = resolveLanguage(draft)
  const commit = () => {
    const text = draft.trim()
    if (text) onChange(resolved?.name ?? text)
    setTyping(false)
  }

  return (
    <>
      <div className="select-wrap">
        <select id={id} className="field" value={typing ? OTHER : value} disabled={!!locked} title={locked}
          onChange={e => {
            if (e.target.value === OTHER) { setDraft(''); setTyping(true) } else { setTyping(false); onChange(e.target.value) }
          }}>
          {options.map(l => <option key={l} value={l}>{l ? langLabel(l) : same}</option>)}
          <option value={OTHER}>Otro…</option>
        </select>
      </div>
      {typing && (
        <>
          <input className={`field ${s.follows}`} aria-label="Otro idioma" placeholder="Escribe el idioma: euskera, gallego, árabe…"
            autoFocus value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit() } }} />
          {draft.trim() && (
            <div className={`${s.hint} ${s.follows}`}>
              {resolved
                ? `${langLabel(resolved.name)} · ${resolved.code.toUpperCase()}`
                : `No lo reconozco: se usará tal como lo escribas${auto ? ', y al transcribir se detectará solo' : ''}.`}
            </div>
          )}
        </>
      )}
    </>
  )
}
