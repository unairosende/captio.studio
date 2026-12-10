'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState, type ReactNode } from 'react'

import { ago } from '@/lib/ago'
import { api, send } from '@/lib/api'
import { GoIcon } from '@/components/editor/icons'
import ReviewTag from '@/components/ReviewTag'
import GlossaryRows from '@/components/glossary/GlossaryRows'
import type { GlossaryEntry } from '@/lib/ai/prompt'
import type { ClientOption } from '@/lib/db/clients'
import type { ProjectSummary } from '@/lib/db/projects'
import type { ReviewLinkSummary } from '@/lib/db/review-links'
import type { SequenceSummary } from '@/lib/db/sequences'
import { describeSequence, langLabel, projectLangs } from '@/lib/lang'
import { canAdminSequence, onlyTheAdmin } from '@/lib/sequence-admin'
import { learnedKey, suggestionKey, type LearnedTerm, type VariantSuggestion } from '@/lib/subtitles'

import ReviewLinks from './ReviewLinks'
import s from './project.module.css'

interface Props {
  /** Who is reading, for what only a sequence's administrator does (lib/sequence-admin.ts). */
  viewer: { id: string; role: string }
  project: ProjectSummary
  sequences: SequenceSummary[]
  links: ReviewLinkSummary[]
  /** Every client of the organisation, for the picker. */
  clients: ClientOption[]
  /** The one this project is filed under, with the glossary it inherits. */
  client: { id: string; name: string; glossary: GlossaryEntry[] } | null
  /** The organisation's own terms, which every project inherits. */
  org: { name: string; glossary: GlossaryEntry[] }
  /** Corrections the team keeps making to transcriptions, offered as variants. */
  suggestions: VariantSuggestion[]
  /** What the project learned from the team's corrections. See lib/subtitles/learned.ts. */
  learned: LearnedTerm[]
}

/**
 * The inside of a project: its sequences, the client's way in, and the
 * terms every sequence obeys.
 *
 * The glossary sits on this page rather than only in the editor because it
 * is the thing the project exists to hold. Somebody setting up a job spells
 * the character names once, here, before anybody starts on reel one.
 */
export default function ProjectClient({ viewer, project, sequences, links, clients, client, org, suggestions, learned }: Props) {
  const who = { userId: viewer.id, role: viewer.role }
  const mayAdmin = (q: SequenceSummary) => canAdminSequence(who, q.admin_id)
  const linkRefusal = (sequenceId: string | null): string | null => {
    if (!sequenceId) return canAdminSequence(who, null) ? null : 'Solo los administradores del equipo pueden dar o retirar enlaces a todo el proyecto.'
    const q = sequences.find(x => x.id === sequenceId)
    return !q || mayAdmin(q) ? null : onlyTheAdmin(q.admin_name, 'retirar su enlace')
  }
  const router = useRouter()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Said under the client picker, where it was chosen; the page's own error is far above it.
  const [clientError, setClientError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [copying, setCopying] = useState(false)
  const [draftName, setDraftName] = useState(project.name)
  const [naming, setNaming] = useState(false)
  const [clientName, setClientName] = useState('')
  const [assigning, setAssigning] = useState(false)
  // The suggestion being filed or declined, by its key.
  const [deciding, setDeciding] = useState<string | null>(null)
  // The learned term being forgotten, by its key.
  const [forgetting, setForgetting] = useState<string | null>(null)
  // Which glossary is open under «Terminología»: one at a time, the project's first.
  const [scope, setScope] = useState<'project' | 'client' | 'org'>('project')

  /**
   * Renaming, inline rather than through `prompt()`.
   *
   * The browser dialog is not something to rely on: it is blocked outright in
   * a sandboxed frame, browsers disable it after a page uses it a few times,
   * and a refused call throws — which turns the button into one that silently
   * does nothing while looking perfectly fine.
   */
  async function rename(next: string) {
    const name = next.trim()
    setRenaming(false)
    if (!name || name === project.name) return

    const r = await send(`/api/projects/${project.id}`, { name }, 'PATCH')
    if (!r.ok) {
      setError(r.error)
      return
    }
    router.refresh()
  }

  /** File the project under a client, or under nobody. The page reloads with its glossary. */
  async function assign(clientId: string | null) {
    setAssigning(true)
    setClientError(null)
    const r = await send(`/api/projects/${project.id}`, { clientId }, 'PATCH')
    setAssigning(false)

    if (!r.ok) {
      setClientError(r.error)
      return
    }
    router.refresh()
  }

  /**
   * File a suggestion as a variant — into this project's glossary, the
   * client's or the organisation's — or decline it for good. Either way it
   * leaves the list.
   */
  async function decide(s: VariantSuggestion, into: 'project' | 'client' | 'org' | 'dismiss') {
    setDeciding(suggestionKey(s))
    setError(null)
    const pick = { term: s.term, variant: s.variant }
    const r =
      into === 'dismiss'
        ? await send(`/api/projects/${project.id}`, { dismissVariant: suggestionKey(s) }, 'PATCH')
        : into === 'client' && client
          ? await send(`/api/clients/${client.id}`, { addVariant: pick }, 'PATCH')
          : into === 'org'
            ? await send('/api/organization/glossary', { addVariant: pick }, 'PATCH')
            : await send(`/api/projects/${project.id}`, { addVariant: pick }, 'PATCH')
    setDeciding(null)

    if (!r.ok) {
      setError(r.error)
      return
    }
    router.refresh()
  }

  /** Take back something the project learned wrong. The next save may teach it again if the team keeps correcting it. */
  async function forget(t: LearnedTerm) {
    setForgetting(learnedKey(t))
    setError(null)
    const r = await send(`/api/projects/${project.id}`, { forgetLearned: learnedKey(t) }, 'PATCH')
    setForgetting(null)
    if (!r.ok) {
      setError(r.error)
      return
    }
    router.refresh()
  }

  async function createClient() {
    const name = clientName.trim()
    if (!name) return

    setAssigning(true)
    setClientError(null)
    const r = await send<{ client: { id: string } }>('/api/clients', { name })
    if (!r.ok) {
      setAssigning(false)
      setClientError(r.error)
      return
    }
    setNaming(false)
    setClientName('')
    await assign(r.json.client.id)
  }

  async function removeSequence(sequence: SequenceSummary) {
    if (!confirm(`¿Borrar «${sequence.name}»? Sus subtítulos y sus comentarios se van con ella.`)) return

    setBusyId(sequence.id)
    setError(null)
    const r = await api(`/api/sequences/${sequence.id}`, { method: 'DELETE' })
    setBusyId(null)

    if (!r.ok) {
      setError(r.error)
      return
    }

    router.refresh()
  }

  const newSequence = () => router.push(`/translate?project=${project.id}`)

  /** Opens the copy straight away: making one is how the next job starts. */
  async function duplicate() {
    setCopying(true)
    setError(null)
    const r = await send<{ project: { id: string } }>(`/api/projects/${project.id}/duplicate`, {})
    if (!r.ok) {
      setCopying(false)
      setError(r.error)
      return
    }
    router.push(`/projects/${r.json.project.id}`)
  }

  /** Who the project is for; picked under «Terminología», where it decides whether there is a client's glossary. */
  const clientPicker = (
    <>
      <div className={s.client}>
        <div className={`select-wrap ${s.pick}`}>
          <select
            className="field"
            aria-label="Cliente"
            value={naming ? NEW_CLIENT : project.client_id ?? ''}
            disabled={assigning}
            aria-busy={assigning || undefined}
            onChange={e => {
              if (e.target.value === NEW_CLIENT) { setNaming(true); return }
              setNaming(false)
              void assign(e.target.value || null)
            }}
          >
            <option value="">Sin cliente</option>
            {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            <option value={NEW_CLIENT}>Nuevo cliente…</option>
          </select>
        </div>
        {naming && (
          <>
            <input
              className={`field appear ${s.pick}`}
              autoFocus
              value={clientName}
              placeholder="Nombre del cliente"
              aria-label="Nombre del cliente nuevo"
              onChange={e => setClientName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); void createClient() }
                if (e.key === 'Escape') { setNaming(false); setClientName('') }
              }}
            />
            <button
              className="btn btn-primary"
              disabled={!clientName.trim() || assigning}
              aria-busy={assigning || undefined}
              onClick={() => void createClient()}
            >
              Crear
            </button>
          </>
        )}
      </div>
      {clientError && <div className="err" role="alert">{clientError}</div>}
    </>
  )

  return (
    <div className={s.page}>
      <header className={`topbar ${s.head}`}>
        <Link href="/dashboard" className="brand">captio</Link>
        <span className="topbar-sep" />
        <nav className="crumbs" aria-label="Dónde estás">
          <Link href="/dashboard">Proyectos</Link>
          <span>/</span>
          <span>{project.name}</span>
        </nav>
      </header>

      <main className={s.main}>
        <div className={s.title}>
          {renaming ? (
            <input
              className={`field appear ${s.rename}`}
              autoFocus
              value={draftName}
              aria-label="Nombre del proyecto"
              onChange={e => setDraftName(e.target.value)}
              onBlur={() => void rename(draftName)}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); void rename(draftName) }
                if (e.key === 'Escape') { setDraftName(project.name); setRenaming(false) }
              }}
            />
          ) : (
            <>
              <h1>{project.name}</h1>
              <button className="btn btn-quiet" onClick={() => { setDraftName(project.name); setRenaming(true) }}>Renombrar</button>
              <button className="btn btn-quiet" disabled={copying} aria-busy={copying || undefined}
                title="Una copia con el glosario, el cliente y cada secuencia con su vídeo; sin comentarios, enlaces ni historial"
                onClick={() => void duplicate()}>Duplicar</button>
            </>
          )}
        </div>
        <div className={s.meta}>
          {client && `Para ${client.name} · `}
          {sequences.length} {sequences.length === 1 ? 'secuencia' : 'secuencias'}
          {project.cue_count > 0 && ` · ${project.cue_count.toLocaleString('es-ES')} cues`}
          {projectLangs(project) && ` · ${projectLangs(project)}`}
        </div>

        {error && <div className={`err ${s.err}`} role="alert">{error}</div>}

        {/* ── Secuencias ─────────────────────────────────────────────────── */}
        <div className={s.sectionHead}>
          <h2>Secuencias</h2>
          <span className={s.spacer} />
          <button className="btn btn-primary btn-lg" onClick={newSequence}>Nueva secuencia</button>
        </div>

        {sequences.length === 0 ? (
          <div className="card">
            <div className="empty">
              <span className="empty-title">Nada en este proyecto todavía</span>
              <p>Una secuencia es una pista de subtítulos — un rollo, un episodio, un corte. Transcribe un archivo o importa un SRT, y guárdalo aquí.</p>
              <button className="btn btn-primary" onClick={newSequence}>Empezar una</button>
            </div>
          </div>
        ) : (
          <div className={s.grid}>
            {sequences.map(q => (
              <div key={q.id} className="card">
                <Link href={`/translate?sequence=${q.id}`} className="card-open">
                  <div className={s.seqName}>{q.name}</div>
                  <div className={s.seqMeta}>{describeSequence(q)}{q.admin_name && ` · Administra ${q.admin_name}`}</div>
                  <ReviewTag open={q.review_open} done={q.review_done} />
                  <span className="card-go"><GoIcon /></span>
                </Link>
                <div className="card-foot">
                  {/* When, and by whom: the last line written, by a member or the client. */}
                  <span>
                    <time dateTime={q.updated_at} suppressHydrationWarning>{ago(q.updated_at)}</time>
                    {q.last_author && ` · ${q.last_author}`}
                  </span>
                  {/* Every language side by side, with the client's notes: the
                      view the client gets through a link, opened from inside. */}
                  <Link className="btn btn-quiet" href={`/review/${q.id}`}>Revisión</Link>
                  {/* Only for whoever may. Disabled, with the reason in a title,
                      it said nothing: a disabled button takes no pointer, so the
                      title never showed. The card already says who administers it. */}
                  {mayAdmin(q) && (
                    <button className="btn btn-danger" disabled={busyId === q.id} aria-busy={busyId === q.id || undefined}
                      onClick={() => void removeSequence(q)}>Borrar</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* The client's way in. Below the sequences because it opens all of
            them, and above the glossary because it is used far more often. */}
        <ReviewLinks projectId={project.id} initial={links} refusal={linkRefusal} />

        {/* ── Sugerencias ─────────────────────────────────────────────────
            Only when there are any. Above the glossaries because accepting
            one changes them, and the change should land in view. */}
        {suggestions.length > 0 && (
          <>
            <div className={s.sectionHead}>
              <h2>Sugerencias</h2>
              <span className={s.spacer} />
              <span className="muted">{suggestions.length}</span>
            </div>
            <div className={`card ${s.stack}`}>
              <div className={s.hint}>
                Correcciones que el equipo ha hecho a mano más de una vez en las transcripciones
                {client ? ` de ${client.name}` : ''}. Como variante, las próximas transcripciones ya saldrán bien escritas.
              </div>
              <div className={s.suggestions}>
                {suggestions.map(sg => {
                  const key = suggestionKey(sg)
                  const busy = deciding === key
                  return (
                    <div key={key} className={s.suggestion}>
                      <span className={s.suggestionText}>
                        «{sg.variant}» → <strong>{sg.term}</strong>
                        <span className="muted"> · {sg.count} veces</span>
                      </span>
                      <button className="btn" disabled={deciding !== null} aria-busy={busy || undefined} onClick={() => void decide(sg, 'project')}>
                        Al proyecto
                      </button>
                      {client && (
                        <button className="btn" disabled={deciding !== null} aria-busy={busy || undefined} onClick={() => void decide(sg, 'client')}>
                          A {client.name}
                        </button>
                      )}
                      <button className="btn" disabled={deciding !== null} aria-busy={busy || undefined} onClick={() => void decide(sg, 'org')}>
                        A {org.name}
                      </button>
                      <button className="btn btn-quiet" disabled={deciding !== null} onClick={() => void decide(sg, 'dismiss')}>
                        Descartar
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}

        {/* ── Terminología ────────────────────────────────────────────────
            What makes this a project and not a folder: one list of terms,
            obeyed by every sequence in it — and the client's, obeyed by every
            project of theirs, and the organisation's, by all of them. One list
            open at a time, the project's first; they used to be four sections
            of equal weight, and the page read as a form. The client is chosen
            here because it decides whether there is a client's list at all. */}
        <div className={s.sectionHead}>
          <h2>Terminología</h2>
          <span className={s.spacer} />
          <div className="seg" role="group" aria-label="Qué glosario">
            <button aria-pressed={scope === 'project'} onClick={() => setScope('project')}>Proyecto</button>
            <button aria-pressed={scope === 'client'} onClick={() => setScope('client')}>{client ? client.name : 'Cliente'}</button>
            <button aria-pressed={scope === 'org'} onClick={() => setScope('org')}>{org.name}</button>
          </div>
        </div>
        {scope === 'project' && (
          <GlossaryCard
            // Remounted when the stored list changes under it — an accepted
            // suggestion — and not when it is only re-rendered.
            key={JSON.stringify(project.glossary)}
            hint="Cada secuencia de este proyecto traduce estos términos igual; sin traducción, el término se queda tal cual. La transcripción los espera y corrige sus variantes mal escritas."
            initial={project.glossary ?? []}
            url={`/api/projects/${project.id}`}
          />
        )}
        {scope === 'client' && (client ? (
          <GlossaryCard
            // A different client is a different list, not an edit to this one;
            // and, as above, a stored list that changed is a fresh start.
            key={`${client.id}:${JSON.stringify(client.glossary)}`}
            hint={`Lo heredan todos los proyectos de ${client.name}. Si un término coincide, gana el del proyecto.`}
            initial={client.glossary ?? []}
            url={`/api/clients/${client.id}`}
          >
            {clientPicker}
          </GlossaryCard>
        ) : (
          <div className={`card ${s.stack}`}>
            {clientPicker}
            <div className={s.hint}>
              Los proyectos de un mismo cliente comparten su glosario: lo que se fija en uno vale en los siguientes.
            </div>
          </div>
        ))}
        {scope === 'org' && (
          <GlossaryCard
            key={`org:${JSON.stringify(org.glossary)}`}
            hint={`Lo heredan todos los proyectos de ${org.name}, sea cual sea su cliente. Si un término coincide, gana el del proyecto o el del cliente.`}
            initial={org.glossary}
            url="/api/organization/glossary"
          />
        )}

        {/* ── Aprendido ───────────────────────────────────────────────────
            Below the glossaries because it ranks below them: what somebody
            typed wins any term the project only learned. */}
        {learned.length > 0 && (
          <>
            <div className={s.sectionHead}>
              <h2>Aprendido</h2>
              <span className={s.spacer} />
              <span className="muted">{learned.length}</span>
            </div>
            <div className={`card ${s.stack}`}>
              <div className={s.hint}>
                Lo aprendido de las correcciones del equipo: nombres bien escritos y cómo traducís cada término. Un
                glosario gana siempre; si algo está mal, olvídalo.
              </div>
              <div className={s.suggestions}>
                {[...learned].reverse().map(t => {
                  const key = learnedKey(t)
                  return (
                    <div key={key} className={s.suggestion}>
                      <span className={s.suggestionText}>
                        {t.lang
                          ? <><strong>{t.term}</strong> → {t.translation}<span className="muted"> · {langLabel(t.lang)}</span></>
                          : <>«{t.variants?.join('», «')}» → <strong>{t.term}</strong><span className="muted"> · transcripción</span></>}
                      </span>
                      <button className="btn btn-quiet" disabled={forgetting !== null} aria-busy={forgetting === key || undefined} onClick={() => void forget(t)}>
                        Olvidar
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  )
}

/** What the client picker answers when somebody wants one that does not exist yet. */
const NEW_CLIENT = 'new'

/**
 * One glossary, saved where it lives.
 *
 * Saved on blur rather than on every keystroke — these lists are shared, and a
 * PATCH per character would be a fight between two people typing at once.
 */
function GlossaryCard({ hint, initial, url, children }: {
  hint: string
  initial: GlossaryEntry[]
  /** Where it is saved: a project, a client or the organisation. All take `{ glossary }`. */
  url: string
  /** Drawn above the list: the client picker, on the client's glossary. */
  children?: ReactNode
}) {
  const [terms, setTerms] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // Under the list that failed to save, not at the top of a long page.
  const [error, setError] = useState<string | null>(null)
  // "Guardado" is news, not a state: it says so for a moment and gives the count back.
  useEffect(() => {
    if (!saved) return
    const t = setTimeout(() => setSaved(false), 2000)
    return () => clearTimeout(t)
  }, [saved])

  async function save(next: GlossaryEntry[]) {
    setTerms(next)
    setSaving(true)
    setSaved(false)
    setError(null)

    // Blank rows are dropped server-side; sending them keeps the row on
    // screen while somebody is still typing into it.
    const r = await send(url, { glossary: next }, 'PATCH')
    setSaving(false)

    if (!r.ok) {
      setError(r.error)
      return
    }
    setSaved(true)
  }

  return (
    <div className={`card ${s.stack}`}>
      {children}
      <div className={s.glossaryHead}>
        <div className={s.hint}>{hint}</div>
        <span className="muted" aria-live="polite">
          {saving ? 'Guardando…' : saved
            ? <span key="saved" className="appear">Guardado</span>
            : `${terms.length} ${terms.length === 1 ? 'término' : 'términos'}`}
        </span>
      </div>
      <GlossaryRows entries={terms} onChange={setTerms} onCommit={next => void save(next)} />
      {error && <div className="err" role="alert">{error}</div>}
      <button className={`btn ${s.add}`} onClick={() => setTerms([...terms, { term: '', translation: '' }])}>Añadir término</button>
    </div>
  )
}
