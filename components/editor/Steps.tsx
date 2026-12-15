'use client'

import { useRef, useState, type ReactNode } from 'react'

import { LOAD_MEDIA } from '@/components/timeline/Timeline'
import type { Entitlement } from '@/lib/entitlement'
import { TRIAL } from '@/lib/plans'
import { docxText } from '@/lib/docx'
import { DEFAULT_LANGS, shortLang } from '@/lib/lang'
import type { ParseHint, SubtitleFormat } from '@/lib/subtitles'
import { formatDuration } from '@/lib/usage'
import { onlyTheAdmin } from '@/lib/sequence-admin'
import { canAdmin, useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import LangPicker from './LangPicker'
import ReviewLink from './ReviewLink'
import SendToPortal from './SendToPortal'
import {
  AlignIcon, CommentIcon, DeliverIcon, FileIcon, MicIcon, PanelLeftIcon, PropsIcon, ReviewIcon, SendIcon, TranslateIcon,
} from './icons'
import { ANY_FILE, NO_CUES_PASTED, useExport, useImport, useTranscribe, useTranslate } from './useJobs'

export type Step = 'import' | 'transcribe' | 'align' | 'translate' | 'deliver' | 'send'
/** What is not a step, because it never ends. Its controls are Panel.tsx. */
export type Section = 'review' | 'props' | 'comments'
/** Whatever fills the sidebar. */
export type Pane = Step | Section

const STEPS: { id: Step; name: string; icon: ReactNode }[] = [
  { id: 'import', name: 'Importar', icon: <FileIcon /> },
  { id: 'transcribe', name: 'Transcribir', icon: <MicIcon /> },
  { id: 'align', name: 'Alinear', icon: <AlignIcon /> },
  { id: 'translate', name: 'Traducir', icon: <TranslateIcon /> },
  { id: 'deliver', name: 'Entregar', icon: <DeliverIcon /> },
]

/** The last step, at the foot of the rail on its own: what leaves for the client. */
const SEND: { id: Step; name: string; icon: ReactNode } = { id: 'send', name: 'Enviar', icon: <SendIcon /> }

export const SECTIONS: { id: Section; name: string; icon: ReactNode }[] = [
  { id: 'review', name: 'Revisar', icon: <ReviewIcon /> },
  { id: 'props', name: 'Propiedades', icon: <PropsIcon /> },
  { id: 'comments', name: 'Comentarios', icon: <CommentIcon /> },
]

interface Props {
  entitlement: Entitlement
  /** What fills the sidebar — a step, or one of the panel's sections — or null while it is folded. */
  open: Pane | null
  onOpen: (pane: Pane | null) => void
}

/**
 * The sidebar beside the rail: what one icon opened, under its name, until
 * it is folded. A step fills it with its controls, a section with the panel's.
 */
export function Sidebar({ name, onFold, children }: { name: string; onFold: () => void; children: ReactNode }) {
  return (
    <aside className={s.left} aria-label={name}>
      <div className={s.paneHead}>
        <h2>{name}</h2>
        <button className="btn btn-quiet btn-icon" aria-label="Plegar la barra lateral" onClick={onFold}><PanelLeftIcon /></button>
      </div>
      {children}
    </aside>
  )
}

/**
 * The work, as icons down a rail: import, transcribe, align, translate, deliver —
 * then, under a rule, what is not a step because it never ends: review,
 * properties, comments — and at the foot, apart, the last step: send it to
 * the client. The name shows on hover; pressing one fills
 * the sidebar next to it, and the sidebar stays until it is folded, so a job
 * launched from it can be watched from it.
 *
 * Every control here is also reachable from ⌘K whether the sidebar shows
 * it or not, so the rail can stay this quiet.
 */
export default function Steps({ entitlement, open, onOpen }: Props) {
  const {
    subtitles, translations, activeTab, srcLang, tgtLang, playback,
    translateJob, transcribeJob, reviewJob, backTranslateJob,
    setSrcLang, setTgtLang, clearAll, admin, savedSrcLang,
  } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)
  // Anybody chooses the original language the first time; changing it is the administrator's.
  const srcLocked = !mayAdmin && savedSrcLang && savedSrcLang !== 'Auto-detect'
    ? onlyTheAdmin(admin.name, 'cambiar el idioma original')
    : undefined

  const importJob = useImport()
  const translate = useTranslate()
  const transcribe = useTranscribe()
  const exporter = useExport()

  const langs = Object.keys(translations)
  const hasSubs = subtitles.length > 0

  const [hint, setHint] = useState<ParseHint>('auto')
  const [paste, setPaste] = useState('')
  const [pasteError, setPasteError] = useState(false)
  const [exportFmt, setExportFmt] = useState<SubtitleFormat>('srt')
  const [transcriptFmt, setTranscriptFmt] = useState<'docx' | 'txt'>('docx')
  const [allFmt, setAllFmt] = useState<'xlsx' | 'csv'>('xlsx')

  const fileRef = useRef<HTMLInputElement>(null)

  // Alinear: a transcript somebody already has, and the language it is in ('' — the audio's).
  const [given, setGiven] = useState('')
  const [givenLang, setGivenLang] = useState('')
  const [givenError, setGivenError] = useState<string | null>(null)
  const textRef = useRef<HTMLInputElement>(null)
  // Transcribir and Alinear run the same job: it shows in the one that started it.
  const [aligning, setAligning] = useState(false)
  async function openText(f: File) {
    try {
      setGiven(/\.docx$/i.test(f.name) ? await docxText(new Uint8Array(await f.arrayBuffer())) : await f.text())
      setGivenError(null)
    } catch (e) {
      setGivenError(e instanceof Error ? e.message : `No se pudo leer ${f.name}.`)
    }
  }

  const targetLang = tgtLang
  const meter = allowanceOf(entitlement)
  const step = [...STEPS, SEND].find(st => st.id === open)
  // What Transcribir sends is what the viewer plays. Choosing a file here
  // presses the wave's own load button, so media has one way in.
  const media = playback?.file
  const loadMedia = () => document.querySelector<HTMLButtonElement>(`[data-cmd="${LOAD_MEDIA}"]`)?.click()
  const jobOf = (id: Pane) =>
    id === 'transcribe' ? (aligning ? null : transcribeJob)
    : id === 'align' ? (aligning ? transcribeJob : null)
    : id === 'translate' ? translateJob
    : id === 'review' ? { running: reviewJob.running || backTranslateJob.running, error: reviewJob.error ?? backTranslateJob.error }
    : null

  // What both Transcribir and Alinear start from: the audio's language and the file.
  const source = (
    <>
      {/* The sequence's own language, the one Traducir reads from too: one value, wherever it is chosen. */}
      <div>
        <label className="caps" htmlFor="xcLang">Idioma del audio</label>
        <LangPicker id="xcLang" auto value={srcLang} onChange={setSrcLang} locked={srcLocked} />
      </div>
      {media ? (
        <div className={s.file}>
          <span title={media.name}>{media.name}</span>
          <span>{(media.size / 1024 / 1024).toFixed(1)} MB</span>
          <button className="btn btn-quiet" onClick={loadMedia}>Cambiar</button>
        </div>
      ) : (
        <button type="button" className={s.drop} onClick={loadMedia}>
          <span>Elige un audio o un vídeo</span>
          <small>MP3 · MP4 · WAV · M4A · MOV</small>
        </button>
      )}
    </>
  )
  const jobState = (
    <>
      {transcribeJob.running && <div className={s.jobMsg}>{transcribeJob.message}</div>}
      {!transcribeJob.running && transcribeJob.message && <div className={s.jobMsg} data-tone="ok">{transcribeJob.message}</div>}
      {transcribeJob.error && <div className={s.jobMsg} data-tone="danger">{transcribeJob.error}</div>}
    </>
  )

  const railBtn = ({ id, name, icon }: { id: Pane; name: string; icon: ReactNode }) => {
    const job = jobOf(id)
    return (
      <button key={id} className={s.railBtn} data-tip={name} aria-label={name} aria-pressed={open === id}
        aria-busy={job?.running || undefined} data-tone={job?.error ? 'danger' : undefined}
        onClick={() => onOpen(open === id ? null : id)}>
        {icon}
      </button>
    )
  }

  return (
    <>
      <nav className={s.rail} aria-label="Pasos y paneles">
        {STEPS.map(railBtn)}
        <hr className={s.railSep} />
        {SECTIONS.map(railBtn)}
        <hr className={`${s.railSep} ${s.railFoot}`} />
        {railBtn(SEND)}
      </nav>

      {step && (
        <Sidebar name={step.name} onFold={() => onOpen(null)}>
          <div className={s.leftBody}>
            {/* 01 · Importar */}
            {open === 'import' && (
              <>
                <div className={s.chips}>
                  <button className="btn" data-cmd="Importar un archivo" data-cmd-hint="Vídeo · audio · SRT · VTT · TXT · CSV" onClick={() => fileRef.current?.click()}>Abrir archivo</button>
                  <button className="btn btn-quiet" data-cmd="Vaciar los cues" disabled={!hasSubs} onClick={() => { if (confirm('¿Vaciar todos los cues y sus traducciones?')) clearAll() }}>Vaciar</button>
                </div>
                <div>
                  <textarea className="field" rows={4} value={paste} onChange={e => { setPaste(e.target.value); setPasteError(false) }} placeholder="O pega aquí SRT, VTT, CSV o texto…" spellCheck={false} />
                  <button className={`btn ${s.follows}`} data-cmd="Leer el texto pegado" disabled={!paste.trim()}
                    onClick={() => { if (importJob.fromText(paste, hint)) setPaste(''); else setPasteError(true) }}>Leer lo pegado</button>
                  {pasteError && <div className={`${s.jobMsg} ${s.follows}`} data-tone="danger" role="alert">{NO_CUES_PASTED}</div>}
                </div>
                <div>
                  <label className="caps" htmlFor="hint">Formato</label>
                  <div className="select-wrap">
                    <select id="hint" className="field" value={hint} onChange={e => setHint(e.target.value as ParseHint)}>
                      <option value="auto">Detectar</option>
                      <option value="srt">SRT</option>
                      <option value="txt">TXT (una línea por cue)</option>
                      <option value="csv">CSV</option>
                    </select>
                  </div>
                </div>
                <div className={s.hint}>{hasSubs ? `${subtitles.length} cues en la secuencia.` : 'Nada importado todavía.'}</div>
              </>
            )}

            {/* 02 · Transcribir */}
            {open === 'transcribe' && (
              <>
                {source}
                <div>
                  <button className="btn btn-primary" data-cmd="Transcribir el audio" disabled={!media || transcribeJob.running} aria-busy={(transcribeJob.running && !aligning) || undefined}
                    onClick={() => { setAligning(false); void transcribe.start() }}>Transcribir</button>
                </div>
                {!aligning && jobState}
                {meter && <Allowance meter={meter} />}
              </>
            )}

            {/* 03 · Alinear: the text is already written, and only wants timing. */}
            {open === 'align' && (
              <>
                {source}
                <div>
                  <label className="caps" htmlFor="alignText">Tu texto</label>
                  <textarea id="alignText" className="field" rows={4} value={given} spellCheck={false}
                    placeholder="Pega la transcripción o ábrela, y se cuadra con el vídeo tal cual está escrita."
                    onChange={e => { setGiven(e.target.value); setGivenError(null) }} />
                  <div className={`${s.chips} ${s.follows}`}>
                    <button className="btn" onClick={() => textRef.current?.click()}>Abrir .txt o .docx</button>
                  </div>
                  {givenError && <div className={`${s.jobMsg} ${s.follows}`} data-tone="danger" role="alert">{givenError}</div>}
                </div>
                <div>
                  <label className="caps" htmlFor="alignLang">Idioma del texto</label>
                  <LangPicker id="alignLang" same="El del audio" value={givenLang} onChange={setGivenLang} />
                  {givenLang && <div className={`${s.hint} ${s.follows}`}>Se transcribe el audio como original y tu texto entra como su traducción, repartido por sentido.</div>}
                </div>
                <div>
                  <button className="btn btn-primary" data-cmd="Alinear un texto con el vídeo" disabled={!media || !given.trim() || transcribeJob.running} aria-busy={(transcribeJob.running && aligning) || undefined}
                    onClick={() => { setAligning(true); void transcribe.start({ text: given, lang: givenLang || null }) }}>Alinear con el vídeo</button>
                </div>
                {aligning && jobState}
                {meter && <Allowance meter={meter} />}
              </>
            )}

            {/* 04 · Traducir */}
            {open === 'translate' && (
              <>
                <div>
                  <label className="caps" htmlFor="srcLang">Idioma de origen</label>
                  <LangPicker id="srcLang" auto value={srcLang} onChange={setSrcLang} locked={srcLocked} />
                </div>
                <div>
                  <label className="caps" htmlFor="tgtLang">Idioma de destino</label>
                  <LangPicker id="tgtLang" value={tgtLang} onChange={setTgtLang} />
                  <div className={`${s.chips} ${s.follows}`}>
                    {DEFAULT_LANGS.map(l => (
                      <button key={l} className="chip" aria-pressed={tgtLang === l} onClick={() => setTgtLang(l)}>{shortLang(l)}</button>
                    ))}
                  </div>
                </div>
                <div>
                  <button className="btn btn-primary" data-cmd="Traducir al idioma de destino" disabled={!hasSubs || !targetLang || translateJob.running} aria-busy={translateJob.running || undefined}
                    onClick={() => void translate.start(targetLang)}>Traducir a {targetLang ? shortLang(targetLang) : '…'}</button>
                </div>
                {translateJob.running && (
                  <div>
                    <div className={s.jobMsg}>{translateJob.message}</div>
                    <div className={`meter ${s.follows}`}><div className="meter-fill" style={{ width: `${translateJob.progress}%` }} /></div>
                  </div>
                )}
                {!translateJob.running && translateJob.message && <div className={s.jobMsg} data-tone="ok">{translateJob.message}</div>}
                {translateJob.error && <div className={s.jobMsg} data-tone="danger">{translateJob.error}</div>}
                {langs.length > 0 && <div className={s.hint}>Ya traducido a {langs.map(shortLang).join(' · ')}.</div>}
                {meter && <Allowance meter={meter} />}
              </>
            )}

            {/* 05 · Entregar */}
            {open === 'deliver' && (
              <>
                <div>
                  <label className="caps" htmlFor="exportFmt">La pestaña en pantalla</label>
                  <div className="select-wrap">
                    <select id="exportFmt" className="field" value={exportFmt} onChange={e => setExportFmt(e.target.value as SubtitleFormat)}>
                      <option value="srt">SRT</option><option value="vtt">VTT</option><option value="txt">TXT</option><option value="csv">CSV</option>
                    </select>
                  </div>
                  <button className={`btn btn-primary ${s.follows}`} data-cmd="Exportar la pestaña en pantalla" disabled={!hasSubs} onClick={() => exporter.tab(exportFmt)}>
                    Exportar {activeTab === 'source' ? 'el original' : shortLang(activeTab)} <span className="kbd">⌘E</span>
                  </button>
                </div>
                <div>
                  <label className="caps" htmlFor="allFmt">Todos los idiomas en una hoja</label>
                  <div className="select-wrap">
                    <select id="allFmt" className="field" value={allFmt} onChange={e => setAllFmt(e.target.value as 'xlsx' | 'csv')}>
                      <option value="xlsx">XLSX</option><option value="csv">CSV</option>
                    </select>
                  </div>
                  <button className={`btn ${s.follows}`} data-cmd="Exportar todos los idiomas en una hoja" data-cmd-hint="XLSX · CSV" disabled={!langs.length} onClick={() => exporter.all(allFmt)}>
                    {langs.length ? `${langs.length} ${langs.length > 1 ? 'idiomas' : 'idioma'} en una hoja` : 'Una hoja, todos los idiomas'}
                  </button>
                </div>
                <div>
                  <label className="caps" htmlFor="transcriptFmt">Transcripción para leer</label>
                  <div className="select-wrap">
                    <select id="transcriptFmt" className="field" value={transcriptFmt} onChange={e => setTranscriptFmt(e.target.value as 'docx' | 'txt')}>
                      <option value="docx">DOCX</option><option value="txt">TXT</option>
                    </select>
                  </div>
                  <button className={`btn ${s.follows}`} data-cmd="Exportar la transcripción" data-cmd-hint="DOCX · TXT" disabled={!hasSubs} onClick={() => exporter.transcript(transcriptFmt)}>
                    {activeTab === 'source' ? 'Transcripción del original' : `Transcripción en ${shortLang(activeTab)}`}
                  </button>
                  <div className={`${s.hint} ${s.follows}`}>En párrafos, con el tiempo de cada uno: la pestaña en pantalla, para leerla.</div>
                </div>
              </>
            )}

            {/* 06 · Enviar */}
            {open === 'send' && (
              <>
                {!mayAdmin && <div className={s.hint}>{onlyTheAdmin(admin.name, 'enviarla al cliente')}</div>}
                <ReviewLink />
                <SendToPortal />
              </>
            )}
          </div>
        </Sidebar>
      )}

      {/* The palette reads every [data-cmd] on the page, and a folded step
          still has things it can do. These are the same actions, unseen,
          rendered only while their step is not showing so nothing is listed twice. */}
      {/* Outside the step, so the palette can open the chooser with the sidebar folded. */}
      <input ref={fileRef} type="file" accept={ANY_FILE} hidden
        onChange={e => { const f = e.target.files?.[0]; if (f && !importJob.any(f, hint)) alert(`${f.name} no es un vídeo, un audio ni un archivo de subtítulos o texto.`); e.target.value = '' }} />
      <input ref={textRef} type="file" accept=".txt,.docx,text/plain" hidden
        onChange={e => { const f = e.target.files?.[0]; if (f) void openText(f); e.target.value = '' }} />
      <span hidden>
        {open !== 'align' && <button data-cmd="Alinear un texto con el vídeo" onClick={() => onOpen('align')} />}
        {open !== 'import' &&<button data-cmd="Importar un archivo" data-cmd-hint="Vídeo · audio · SRT · VTT · TXT · CSV" onClick={() => fileRef.current?.click()} />}
        {open !== 'transcribe' && <button data-cmd="Transcribir el audio" onClick={() => onOpen('transcribe')} />}
        {open !== 'translate' && hasSubs && !!targetLang && !translateJob.running && <button data-cmd="Traducir al idioma de destino" data-cmd-hint={shortLang(targetLang)} onClick={() => void translate.start(targetLang)} />}
        {open !== 'translate' && <button data-cmd="Elegir el idioma de destino" onClick={() => onOpen('translate')} />}
        {open !== 'deliver' && hasSubs && <button data-cmd="Exportar la pestaña en pantalla" data-cmd-hint={exportFmt.toUpperCase()} onClick={() => exporter.tab(exportFmt)} />}
        {open !== 'deliver' && langs.length > 0 && <button data-cmd="Exportar todos los idiomas en una hoja" data-cmd-hint={allFmt.toUpperCase()} onClick={() => exporter.all(allFmt)} />}
        {open !== 'send' && <button data-cmd="Enviar al cliente" data-cmd-hint="Enlace de revisión · portal" onClick={() => onOpen('send')} />}
        {open !== 'deliver' && hasSubs && <button data-cmd="Exportar la transcripción" data-cmd-hint={transcriptFmt.toUpperCase()} onClick={() => exporter.transcript(transcriptFmt)} />}
        {open ? <button data-cmd="Plegar la barra lateral" onClick={() => onOpen(null)} /> : <button data-cmd="Abrir la barra lateral" onClick={() => onOpen(hasSubs ? 'translate' : 'import')} />}
      </span>
    </>
  )
}

function Allowance({ meter }: { meter: NonNullable<ReturnType<typeof allowanceOf>> }) {
  return (
    <div className={s.meter}>
      <div className={s.meterRow}>
        <span className="caps">{meter.label}</span>
        <span className={s.meterVal} data-tone={meter.tone}>{meter.figures}</span>
      </div>
      <div className="meter"><div className={`meter-fill ${meter.tone === 'danger' ? 'none' : meter.tone === 'warn' ? 'low' : ''}`} style={{ width: `${Math.round(meter.fraction * 100)}%` }} /></div>
      {meter.tone && <a className={s.hint} href="/pricing">{meter.tone === 'danger' ? 'Agotado — ver planes' : 'Queda poco — ver planes'}</a>}
    </div>
  )
}

/**
 * What is left before any of it is spent — of the trial, or of the month a
 * paid plan includes. The paywall lives in the API routes; this is the
 * warning, which is what decides whether hitting the limit feels like a
 * product or an ambush. Warned at a fifth left: a warning at zero is not one.
 */
function allowanceOf(e: Entitlement): { label: string; figures: string; fraction: number; tone?: 'warn' | 'danger' } | null {
  const m = e.status === 'subscribed'
    ? e.monthly && {
        label: e.monthly.plan,
        figures: `${formatDuration(e.monthly.remaining * 60)} de ${formatDuration(e.monthly.limit * 60)}`,
        fraction: e.monthly.remaining / e.monthly.limit,
      }
    : {
        label: 'Prueba',
        figures: `${Math.floor(e.remaining.mediaSeconds / 60)} min de material`,
        fraction: e.remaining.mediaSeconds / (TRIAL.mediaMinutes * 60),
      }
  if (!m) return null
  const tone = m.fraction <= 0 ? 'danger' : m.fraction <= 0.2 ? 'warn' : undefined
  return { ...m, tone }
}
