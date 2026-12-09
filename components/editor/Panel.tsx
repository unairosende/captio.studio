'use client'

import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'

import CommentThread from '@/components/comments/CommentThread'
import { shortLang } from '@/lib/lang'
import { applyFix, qcFor, qcTrack, srtToSec, trackIn, wordDiff } from '@/lib/subtitles'
import { seekTo } from '@/lib/timeline/playhead'
import { send } from '@/lib/api'
import { onlyTheAdmin } from '@/lib/sequence-admin'
import { canAdmin, termsInForce, useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import type { Proposal } from '@/types/comment'

import type { Filter } from './CueTable'
import SequenceFields, { GlossaryFields, type Changed } from './SequenceFields'
import { SECTIONS, Sidebar, type Pane } from './Steps'
import { useFeedback, useTranscribe, useTranslate } from './useJobs'
import { saveBeforeJob } from './useSave'
import { usePasses } from './usePasses'

interface Props {
  userId: string
  /** What fills the sidebar; this draws it only when that is one of its sections. The commands exist either way. */
  open: Pane | null
  onOpen: (pane: Pane | null) => void
  filter: Filter
  onFilter: (f: Filter) => void
}

/**
 * What the table is not, in the sidebar the steps use.
 *
 * Reviewing — the model's notes, the corrections that touch every cue at
 * once, what the checks say of the cue in hand, for a translation or for
 * the original — then the properties of the sequence and the project's
 * glossary, and the comments: three icons on the rail, under the steps and
 * a rule. A review asked for from the palette opens its section.
 *
 * Every action here is also a ⌘K command whether its section shows or not:
 * the palette reads the hidden buttons at the bottom when the visible ones
 * are not on screen.
 */
export default function Panel({ userId, open, onOpen, filter, onFilter }: Props) {
  const {
    subtitles, translations, backTranslations, reviewNotes, activeTab, settings, allowRephrase, glossary, client, org, comments, proposals, sequenceId,
    selected, select, playback, translateJob, reviewJob, backTranslateJob, transcribeJob,
    setAllowRephrase, setGlossary, setComments, clearReviewNotes, pushUndo, updateSource, updateSubtitle,
    admin, members, me, sequenceName, setAdmin,
  } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)
  const passes = usePasses()
  const [handing, setHanding] = useState(false)
  const [handError, setHandError] = useState<string | null>(null)

  /** Hand the sequence to somebody else. Not an edit: nothing to save, no version, no conflict. */
  async function handOver(to: string) {
    const who = members.find(m => m.id === to)
    if (!sequenceId || !who || to === admin.id) return
    const keeps = me && (me.role === 'owner' || me.role === 'admin')
    if (!confirm(`¿Pasar «${sequenceName}» a ${who.name}?${keeps ? '' : ' Dejarás de poder borrarla, enviarla o aplicar el feedback del cliente.'}`)) return
    setHanding(true)
    setHandError(null)
    const r = await send(`/api/sequences/${sequenceId}`, { adminId: to }, 'PATCH')
    setHanding(false)
    if (!r.ok) { setHandError(r.error); return }
    setAdmin({ id: who.id, name: who.name })
  }
  const translate = useTranslate()
  const transcribe = useTranscribe()
  const langs = Object.keys(translations)

  const isSource = activeTab === 'source'
  const qc = useMemo(() => qcFor(settings), [settings])
  const track = useMemo(() => (isSource ? subtitles : translations[activeTab] ?? []), [isSource, subtitles, translations, activeTab])
  const quality = useMemo(
    () => qcTrack(track, qc, isSource ? [] : termsInForce({ glossary, client, org })),
    [track, qc, isSource, glossary, client, org],
  )
  const errs = [...quality.values()].filter(q => q.status === 'error').length

  const cue = selected === null ? undefined : track.find(c => c.index === selected)
  const source = selected === null ? undefined : subtitles.find(c => c.index === selected)
  const cueQc = cue ? quality.get(cue.index) : undefined
  const notes = reviewNotes[activeTab]
  const note = cue ? notes?.find(n => n.cue === cue.index) : undefined
  const label = isSource ? 'el original' : shortLang(activeTab)
  const reviewCmd = isSource ? 'Revisar el original y señalar lo que está mal' : 'Revisar la traducción y señalar lo que está mal'
  const reviseCmd = isSource ? 'Corregir el original con una nota' : 'Corregir la traducción con una nota'
  const back = !isSource && cue ? backTranslations[activeTab]?.find(b => b.index === cue.index) : undefined
  const diff = back && source ? wordDiff(source.text, back.text) : null
  const hasBack = !isSource && !!backTranslations[activeTab]

  const onCue = cue ? comments.filter(c => c.cue_index === cue.index) : []
  const proposedOnCue = cue ? proposals.filter(p => p.cue_index === cue.index) : []
  // The client's corrections still waiting, in cue order: accepted or turned down right here.
  const pending = useMemo(() => proposals.filter(p => !p.applied_at).sort((a, b) => a.cue_index - b.cue_index), [proposals])
  const feedback = useFeedback()
  const settleRefusal = mayAdmin ? undefined : onlyTheAdmin(admin.name, 'aplicar o descartar el feedback del cliente')
  const router = useRouter()
  const nowOf = (p: Proposal) => (p.lang === 'source' ? subtitles : trackIn(translations, p.lang))?.find(c => c.index === p.cue_index)?.text
  const openOnCue = onCue.filter(c => !c.resolved).length + proposedOnCue.filter(p => !p.applied_at).length
  const langOf = (lang: string) => (lang === 'source' ? 'original' : shortLang(lang))
  const flat = (text: string) => text.replace(/\n/g, ' ')
  // One line per comment and per client's proposal taken in, in cue order —
  // within a cue as they were written — what is still open, then what is
  // settled. Those waiting have their own list, with what settles them.
  const lines = [
    ...comments.map(c => ({
      key: c.id, cue: c.cue_index, open: !c.resolved, what: c.body,
      who: <><strong>{c.author_name ?? 'Alguien'}</strong>{c.guest_id ? ' · cliente' : ''}{c.lang ? ` · ${shortLang(c.lang)}` : ''}</>,
    })),
    ...proposals.filter(p => p.applied_at).map(p => ({
      key: p.id, cue: p.cue_index, open: !p.applied_at, what: `${flat(p.base_text)} → ${flat(p.text)}`,
      who: <><strong>{p.author_name}</strong> · {p.applied_at ? 'aplicada' : 'propone'} · {langOf(p.lang)}</>,
    })),
  ].sort((a, b) => a.cue - b.cue)
  const openList = lines.filter(l => l.open)
  const doneList = lines.filter(l => !l.open)

  const [reviseText, setReviseText] = useState('')

  /*
   * What moved in Propiedades since the cues were made, so the panel can offer
   * the way to adapt them: re-cut the lines locally, transcribe again, or
   * translate again. Nothing to adapt while there are no cues.
   */
  const [changed, setChanged] = useState<Set<Changed | 'glossary'>>(new Set())
  const [adapted, setAdapted] = useState<string | null>(null)
  const mark = (what: Changed | 'glossary') => {
    if (!subtitles.length) return
    setChanged(c => new Set(c).add(what))
    setAdapted(null)
  }
  const reanalyze = () => {
    const left = passes.relayout()
    setChanged(c => { const n = new Set(c); n.delete('layout'); return n })
    setAdapted(left ? `Líneas rehechas. ${left} cues siguen sin caber: acórtalos en Revisar o retranscribe.` : 'Líneas rehechas: todas caben en la nueva medida.')
  }
  const retranscribe = () => {
    if (!confirm('Retranscribir sustituye todos los cues y borra las traducciones, y gasta minutos. ¿Seguir?')) return
    setChanged(new Set())
    void transcribe.start()
  }
  const retranslate = async () => {
    if (!confirm(`Retraducir ${langs.map(shortLang).join(', ')} pisa lo corregido a mano en esos idiomas. ¿Seguir?`)) return
    setChanged(new Set())
    for (const lang of langs) await translate.start(lang)
  }

  const section = SECTIONS.find(x => x.id === open)
  const showing = (sec: Pane) => open === sec
  const goTo = (index: number) => {
    select(index)
    document.querySelector(`[data-cue="${index}"]`)?.scrollIntoView({ block: 'nearest' })
  }
  // A comment in the list goes where its cue is, as pressing the row would:
  // selected, in view, and under the playhead.
  const visit = (index: number) => {
    goTo(index)
    const at = subtitles.find(c => c.index === index)
    if (at) seekTo(srtToSec(at.start))
  }
  const proposal = (p: Proposal, list: boolean) => (
    <ProposalCard key={p.id} p={p} now={nowOf(p)} where={list ? () => visit(p.cue_index) : undefined}
      lang={langOf(p.lang)} current={list && selected === p.cue_index}
      busy={feedback.busy} refusal={settleRefusal}
      onAccept={() => void feedback.accept([p.id])} onDiscard={() => void feedback.discard(p.id)} />
  )
  const mention = (l: (typeof lines)[number]) => (
    <button key={l.key} className={s.note} aria-current={selected === l.cue} onClick={() => visit(l.cue)}>
      <b data-level="comment">#{l.cue}</b>
      <span className={s.clamp}>{l.who} · {l.what}</span>
    </button>
  )
  const tone = (st?: string) => (st === 'error' ? 'danger' : st === 'warn' ? 'warn' : undefined)

  /** What a note's fix would make of its cue, or null when there is nothing to apply. */
  const fixed = (n: NonNullable<typeof notes>[number]) => {
    const text = track.find(c => c.index === n.cue)?.text
    return text === undefined || n.quote === undefined || n.fix === undefined ? null : applyFix(text, n.quote, n.fix)
  }
  // One undo step per note. The note stays: once applied its words are gone and
  // the button with them, and undoing brings both back.
  const applyNote = (index: number, text: string) => {
    pushUndo()
    if (isSource) updateSource(index, text)
    else updateSubtitle(activeTab, index, text)
    goTo(index)
  }

  const review = () => { onOpen('review'); void passes.review() }
  const backTranslate = () => { onOpen('review'); void passes.backTranslate() }

  /* Unseen: the same actions as the visible ones, listed only while those
     are off screen, so ⌘K names each thing exactly once. */
  const hidden = (
    <span hidden>
      {!showing('review') && !reviewJob.running && <button data-cmd={reviewCmd} onClick={review} />}
      {!showing('review') && !isSource && <button data-cmd={hasBack ? 'Ocultar la retrotraducción' : 'Retrotraducir para comprobar el sentido'} onClick={backTranslate} />}
      {!showing('review') && errs > 0 && <button data-cmd="Acortar los cues demasiado largos" onClick={() => { onOpen('review'); void passes.fixOverlength() }} />}
      {!showing('review') && <button data-cmd={reviseCmd} onClick={() => onOpen('review')} />}
      {!showing('props') && <button data-cmd="Abrir el glosario" onClick={() => onOpen('props')} />}
      {!showing('props') && <button data-cmd="Añadir un término al glosario" onClick={() => { onOpen('props'); setGlossary([...glossary, { term: '', translation: '' }]) }} />}
      {!showing('comments') && <button data-cmd="Ver los comentarios" onClick={() => onOpen('comments')} />}
    </span>
  )

  if (!section) return hidden

  return (
    <Sidebar name={section.name} onFold={() => onOpen(null)}>
      <div className={s.sideBody}>
        {/* ── Revisar: la revisión, las notas, las correcciones en lote y el cue ── */}
        {open === 'review' && (
          <>
            <div className={s.section}>
              <div className={s.chips}>
                <button className="btn btn-primary" data-cmd={reviewCmd} disabled={reviewJob.running} aria-busy={reviewJob.running || undefined}
                  onClick={() => void passes.review()}>Revisar con IA</button>
                {!isSource && (
                  <button className="btn" data-cmd={hasBack ? 'Ocultar la retrotraducción' : 'Retrotraducir para comprobar el sentido'} aria-busy={backTranslateJob.running || undefined}
                    onClick={() => void passes.backTranslate()}>{hasBack ? 'Ocultar retrotraducción' : 'Retrotraducir'}</button>
                )}
              </div>
              <div className={s.hint}>
                {isSource
                  ? 'La revisión lee el original y señala lo que la transcripción oyó mal, las faltas y los términos escritos de dos maneras.'
                  : `La revisión lee ${label} contra el original y señala lo que lo contradice. La retrotraducción lo vuelve a traducir al original para comparar el sentido.`}
              </div>
              {reviewJob.running && <div className={s.jobMsg}>{reviewJob.message}</div>}
              {(reviewJob.error || backTranslateJob.error) && <div className={s.jobMsg} data-tone="danger">{reviewJob.error ?? backTranslateJob.error}</div>}
            </div>

            {notes && (
              <div className={s.section}>
                <span className="caps"><span>Notas · {label}</span><span>{notes.length}</span></span>
                {notes.length === 0
                  ? <div className={s.hint}>{isSource ? 'Nada que señalar en el original.' : 'Nada que señalar: nada contradice el original.'}</div>
                  : <div className={s.notes}>
                      {notes.map(n => {
                        const text = fixed(n)
                        return (
                          <div key={n.cue} className={s.noteRow}>
                            <button className={s.note} aria-current={selected === n.cue} onClick={() => goTo(n.cue)}>
                              <b data-level={n.level}>#{n.cue}</b><span>{n.note}</span>
                            </button>
                            {text !== null && (
                              <button className="btn btn-quiet" title={n.fix ? `«${n.quote}» → «${n.fix}»` : `Quitar «${n.quote}»`}
                                onClick={() => applyNote(n.cue, text)}>Aplicar</button>
                            )}
                          </div>
                        )
                      })}
                    </div>}
                <div className={s.chips}>
                  {notes.length > 0 && <button className="btn btn-quiet" aria-pressed={filter === 'noted'} onClick={() => onFilter(filter === 'noted' ? null : 'noted')}>{filter === 'noted' ? 'Ver todos' : 'Solo estos'}</button>}
                  <button className="btn btn-quiet" onClick={() => { clearReviewNotes(activeTab); if (filter === 'noted') onFilter(null) }}>Descartar</button>
                </div>
              </div>
            )}

            <div className={s.section}>
              <span className="caps">Acortar los largos</span>
              <div className={s.hint}>{errs ? `${errs} cues pasan el límite de ${qc.maxChars} caracteres por línea.` : `Ningún cue pasa el límite de ${qc.maxChars} caracteres por línea.`} {allowRephrase ? 'El modelo reescribe solo esos, más cortos; el resto vuelve intacto.' : 'Se vuelven a partir en líneas, sin cambiar una palabra.'}</div>
              <div className={s.radios}>
                <label><input type="checkbox" checked={allowRephrase} onChange={e => setAllowRephrase(e.target.checked)} /> Permitir reformular para que quepa</label>
              </div>
              <div>
                <button className="btn" data-cmd="Acortar los cues demasiado largos" disabled={!errs || translateJob.running} aria-busy={translateJob.running || undefined}
                  onClick={() => void passes.fixOverlength()}>{errs ? `Acortar ${errs} cues` : 'Acortar'}</button>
              </div>
            </div>

            <div className={s.section}>
              <span className="caps">Corregir con una nota</span>
              <textarea className="field" rows={5} maxLength={2000} value={reviseText} onChange={e => setReviseText(e.target.value)}
                placeholder={'¿Qué hay que cambiar? Nombra los números de cue — el resto vuelve intacto.\n\np. ej. 18: quita el final repetido, ya está en el 19. 53: «Reserva de la Familia» con mayúsculas.'} />
              <div className={s.chips}>
                <button className="btn btn-primary" data-cmd={reviseCmd} disabled={!reviseText.trim() || translateJob.running} aria-busy={translateJob.running || undefined}
                  onClick={() => void passes.revise(reviseText)}>Aplicar {isSource ? 'al original' : `a ${label}`}</button>
                <span className={s.counter}>{reviseText.length}/2000</span>
              </div>
              {translateJob.running && <div className={s.jobMsg}>{translateJob.message}</div>}
              {translateJob.error && <div className={s.jobMsg} data-tone="danger">{translateJob.error}</div>}
            </div>

            {cue ? (
              <div className={s.section}>
                <span className="caps">
                  <span>Cue {cue.index}</span>
                  <span data-tone={tone(cueQc?.status)}>{!cueQc || cueQc.status === 'ok' ? 'limpio' : cueQc.status === 'warn' ? 'aviso' : 'error'}</span>
                </span>
                {source && !isSource && <div className={s.original}>{source.text}</div>}
                {cueQc && cueQc.issues.length > 0 && (
                  <div className={s.issues}>
                    {cueQc.issues.map((issue, i) => <div key={i} className={s.issue} data-level={issue.level}>{issue.msg}</div>)}
                  </div>
                )}
                {note && <div className={s.issue} data-level={note.level}>{note.note}</div>}
                {diff && (
                  <>
                    <div className={s.diff}>
                      {diff.map((op, i) =>
                        op.type === 'eq' ? <span key={i}>{op.val} </span>
                        : op.type === 'ins' ? <span key={i} className={s.ins}>{op.val} </span>
                        : <span key={i} className={s.del}>{op.val} </span>,
                      )}
                    </div>
                    <div className={s.hint}>Lo tachado está en el original y no vuelve; lo verde vuelve sin estar. Es una pista, no un veredicto.</div>
                  </>
                )}
              </div>
            ) : (
              <div className={s.section}><div className={s.hint}>Elige un cue en la tabla y aquí sale lo que el control de calidad y la revisión dicen de él.</div></div>
            )}
          </>
        )}

        {/* ── Propiedades ─────────────────────────────────────────────────── */}
        {open === 'props' && (
          <>
            {sequenceId && (
              <div className={s.section}>
                <label className="caps" htmlFor="pAdmin">Administra</label>
                {mayAdmin ? (
                  <div className="select-wrap">
                    <select id="pAdmin" className="field" value={admin.id ?? ''} aria-busy={handing || undefined}
                      disabled={handing} onChange={e => void handOver(e.target.value)}>
                      {!members.some(m => m.id === admin.id) && <option value={admin.id ?? ''}>{admin.name ?? 'Los administradores del equipo'}</option>}
                      {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                  </div>
                ) : (
                  <div>{admin.name ?? 'Los administradores del equipo'}</div>
                )}
                <div className={s.hint}>
                  {mayAdmin
                    ? 'Borra la secuencia, cambia su nombre, sus idiomas y sus propiedades, la envía al cliente y aplica su feedback. Los demás escriben, comentan y traducen.'
                    : onlyTheAdmin(admin.name, 'cambiar lo de esta sección, enviarla o aplicar el feedback del cliente')}
                </div>
                {handError && <div className={s.jobMsg} data-tone="danger" role="alert">{handError}</div>}
              </div>
            )}
            <div className={s.section}>
              <span className="caps">Secuencia</span>
              <SequenceFields key={sequenceId ?? 'new'} idPrefix="p" onChange={mark}
                locked={mayAdmin ? undefined : onlyTheAdmin(admin.name, 'cambiar las propiedades')} />
              <div className={s.radios}>
                <label><input type="checkbox" checked={allowRephrase} onChange={e => setAllowRephrase(e.target.checked)} /> Permitir reformular para que quepa</label>
              </div>
            </div>
            {changed.size > 0 && (
              <div className={s.section}>
                <span className="caps">Adaptar el contenido</span>
                <div className={s.hint}>Los cues que hay se hicieron con la configuración anterior.</div>
                <div className={s.adapt}>
                  {changed.has('layout') && (
                    <>
                      <button className="btn" onClick={reanalyze}>Reanalizar</button>
                      <span className={s.hint}>Vuelve a partir las líneas de todos los cues a la nueva medida. Sin modelo, no gasta.</span>
                    </>
                  )}
                  {playback && (
                    <>
                      <button className="btn" disabled={!playback.file || transcribeJob.running} aria-busy={transcribeJob.running || undefined} onClick={retranscribe}>Retranscribir</button>
                      <span className={s.hint}>{playback.file
                        ? 'Vuelve a transcribir el audio con la nueva configuración. Sustituye los cues y las traducciones; gasta minutos.'
                        : 'Para retranscribir, vuelve a cargar el vídeo o el audio con Sustituir, en la barra de la onda.'}</span>
                    </>
                  )}
                  {langs.length > 0 && !(changed.size === 1 && changed.has('sdh')) && (
                    <>
                      <button className="btn" disabled={translateJob.running} aria-busy={translateJob.running || undefined} onClick={() => void retranslate()}>Retraducir</button>
                      <span className={s.hint}>Traduce de nuevo {langs.map(shortLang).join(' · ')}. Pisa lo corregido a mano.</span>
                    </>
                  )}
                </div>
                <div><button className="btn btn-quiet" onClick={() => setChanged(new Set())}>Dejarlo así</button></div>
              </div>
            )}
            {adapted && <div className={s.section}><div className={s.jobMsg} data-tone="ok" role="status">{adapted}</div></div>}
            <div className={s.section}>
              <GlossaryFields commands onChange={() => mark('glossary')} />
            </div>
          </>
        )}

        {/* ── Comentarios ─────────────────────────────────────────────────── */}
        {open === 'comments' && (!sequenceId ? (
          <div className={s.section}>
            <div className={s.hint}>Guarda la secuencia para poder comentar: una nota necesita una secuencia de la que colgar.</div>
          </div>
        ) : (
          <>
            {pending.length > 0 && (
              <div className={s.section}>
                <span className="caps"><span>Feedback del cliente</span><span>{pending.length}</span></span>
                <div className={s.proposals}>{pending.map(p => proposal(p, true))}</div>
                <div className={s.chips}>
                  <button className="btn btn-primary" data-cmd="Aplicar todo el feedback del cliente"
                    aria-busy={feedback.busy === 'all' || undefined} disabled={!!feedback.busy || !!settleRefusal} title={settleRefusal}
                    onClick={() => void feedback.accept(pending.map(p => p.id))}>
                    Aplicar todo · {pending.length}
                  </button>
                  <button className="btn btn-quiet" onClick={() => void saveBeforeJob().then(() => router.push(`/review/${sequenceId}`))}>Hoja de revisión</button>
                </div>
                {feedback.error && <div className={s.jobMsg} data-tone="danger" role="alert">{feedback.error}</div>}
                <div className={s.hint}>Lo aceptado se guarda como una versión numerada: se vuelve atrás desde Versiones, en la hoja de revisión.</div>
              </div>
            )}
            {cue ? (
              <div className={s.section}>
                <span className="caps"><span>Cue {cue.index}</span><span>{openOnCue ? `${openOnCue} ${openOnCue === 1 ? 'abierto' : 'abiertos'}` : onCue.length + proposedOnCue.length ? 'todo resuelto' : 'sin comentarios'}</span></span>
                {proposedOnCue.map(p => proposal(p, false))}
                <CommentThread
                  key={cue.index}
                  sequenceId={sequenceId}
                  cueIndex={cue.index}
                  lang={isSource ? null : activeTab}
                  comments={comments}
                  onChange={setComments}
                  isMine={c => c.author_id === userId}
                />
              </div>
            ) : (
              <div className={s.section}><div className={s.hint}>Elige un cue para ver su hilo o comentarlo.</div></div>
            )}
            <div className={s.section}>
              <span className="caps"><span>Abiertos</span><span>{openList.length}</span></span>
              {openList.length === 0
                ? <div className={s.hint}>Nada abierto.</div>
                : <div className={s.notes}>{openList.map(mention)}</div>}
            </div>
            {doneList.length > 0 && (
              <div className={s.section}>
                <details className={s.fold}>
                  <summary className="caps"><span>Resueltos</span><span>{doneList.length}</span></summary>
                  <div className={s.notes}>{doneList.map(mention)}</div>
                </details>
              </div>
            )}
          </>
        ))}
      </div>

      {hidden}
    </Sidebar>
  )
}

/**
 * One of a client's corrections: what the line says now against what they
 * propose, and — while it waits — accepting or turning it down. In the list it
 * also says which cue, and goes there.
 */
function ProposalCard({ p, now, lang, where, current, busy, refusal, onAccept, onDiscard }: {
  p: Proposal
  /** What the line says here now; undefined when the cue is gone. */
  now: string | undefined
  lang: string
  where?: () => void
  current?: boolean
  busy: string | null
  refusal?: string
  onAccept: () => void
  onDiscard: () => void
}) {
  const waiting = !p.applied_at
  return (
    <div className={s.proposal} aria-current={current || undefined}>
      <div className={s.hint}>
        {where && <button type="button" className={s.cueRef} onClick={where}>#{p.cue_index}</button>}
        <strong>{p.author_name}</strong> · {waiting ? 'propone' : 'aplicada'} · {lang}
      </div>
      <div className={s.diff}>
        {waiting
          ? wordDiff(now ?? '', p.text).map((op, i) =>
              op.type === 'eq' ? <span key={i}>{op.val} </span>
              : op.type === 'ins' ? <ins key={i} className={s.ins}>{op.val} </ins>
              : <del key={i} className={s.del}>{op.val} </del>)
          : <><span className={s.del}>{p.base_text}</span> → <span className={s.ins}>{p.text}</span></>}
      </div>
      {waiting && (now === undefined
        ? <div className={s.hint}>Esa línea ya no existe: no se aplicará.</div>
        : now !== p.base_text && <div className={s.hint}>La línea ha cambiado desde que la propuso: aceptarla sustituye lo que pone ahora.</div>)}
      {waiting && (
        <div className={s.chips}>
          <button className="btn" aria-busy={busy === p.id || undefined} disabled={!!busy || !!refusal} title={refusal} onClick={onAccept}>Aceptar</button>
          <button className="btn btn-quiet" disabled={!!busy || !!refusal} title={refusal} onClick={onDiscard}>Descartar</button>
        </div>
      )}
    </div>
  )
}
