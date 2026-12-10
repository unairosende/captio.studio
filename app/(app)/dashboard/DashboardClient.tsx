'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'

import { GoIcon } from '@/components/editor/icons'
import ReviewTag from '@/components/ReviewTag'
import TeamPanel from '@/components/team/TeamPanel'
import { ago } from '@/lib/ago'
import { api, send } from '@/lib/api'
import { signOut as endSession } from '@/lib/auth/client'
import type { MemberRow } from '@/lib/db/organizations'
import type { ProjectSummary } from '@/lib/db/projects'
import type { Entitlement } from '@/lib/entitlement'
import { TRIAL } from '@/lib/plans'
import { projectLangs } from '@/lib/lang'
import { roleLabel } from '@/lib/roles'
import { formatDuration, formatMonth, type MonthUsage } from '@/lib/usage'
import { initials } from '@/lib/initials'

import s from './dashboard.module.css'

interface Props {
  user: { id: string; email: string; role: string }
  organizationName: string
  projects: ProjectSummary[]
  members: MemberRow[]
  pendingInvitations: number
  entitlement: Entitlement
  subscription: {
    plan: string
    status: string
    seats: number
    currentPeriodEnd: string | null
    /** Set once it has been cancelled and will not renew; it stays live until then. */
    cancelAt: string | null
  } | null
  /** Newest month first. Empty for an organisation that has run nothing. */
  usage: MonthUsage[]
}

/**
 * The first thing a customer sees after signing in.
 *
 * Three questions, in the order people ask them: what am I working on, who
 * else is here, and what have I used. The editor answers none of them, and
 * every figure below was already in the database waiting for a page to read
 * it.
 *
 * Read, not operated: direction B's own rule for a surface like this one.
 * Bigger type, more room between things, and the accent allowed back in —
 * inside the editor it cedes to the quality checks, but there is nothing
 * here for it to collide with.
 */
export default function DashboardClient({
  user,
  organizationName,
  projects,
  members,
  pendingInvitations,
  entitlement,
  subscription,
  usage,
}: Props) {
  const router = useRouter()
  const [team, setTeam] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [copyingId, setCopyingId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [portalBusy, setPortalBusy] = useState(false)
  const [portalError, setPortalError] = useState<string | null>(null)
  /**
   * The name being typed for a new project, and whether the field is showing.
   *
   * An inline field rather than `prompt()`. The browser dialog is not something
   * to rely on: it is blocked outright in a sandboxed frame, browsers disable it
   * after a page uses it a few times, and when it is refused the call throws —
   * which is how this button came to do nothing at all, silently, while looking
   * perfectly fine.
   */
  const [naming, setNaming] = useState(false)
  const [newName, setNewName] = useState('')
  /** The projects that were here when the page was drawn: one that is not arrived since — a copy — and says so. */
  const [known] = useState(() => new Set(projects.map(p => p.id)))

  /**
   * This month by name, not by position.
   *
   * `usage[0]` is the most recent month with anything in it, which in the first
   * week of September is still August — and labelling that "este mes" turns a
   * quiet start into a report that somebody has been busy.
   */
  const currentMonth = new Date().toISOString().slice(0, 7)
  const thisMonth = usage.find(m => m.month === currentMonth)

  const trial = entitlement.status === 'trial' ? entitlement.remaining : null

  async function create() {
    const name = newName.trim()
    if (!name) return

    setCreating(true)
    setError(null)
    const r = await send<{ project: { id: string } }>('/api/projects', { name })
    setCreating(false)

    if (!r.ok) {
      setError(r.error)
      return
    }
    setNaming(false)
    setNewName('')
    // Straight into it: nobody creates a project in order to look at it empty.
    router.push(`/projects/${r.json.project.id}`)
  }

  /**
   * Hand over to Stripe's portal rather than answering the question here.
   *
   * The link is single-use and short-lived, which is why it is fetched on the
   * click instead of rendered into the page.
   */
  async function manageBilling() {
    setPortalBusy(true)
    setPortalError(null)

    const r = await api<{ url?: string }>('/api/portal', { method: 'POST' })

    if (r.ok && r.json.url) {
      // Left busy on purpose: the navigation is already happening, and a button
      // that re-enables first invites a second portal session nobody asked for.
      window.location.assign(r.json.url)
      return
    }

    setPortalBusy(false)
    setPortalError(r.error || 'No se pudo abrir el portal de facturación')
  }

  /** The field, wherever it is shown — under the heading, or in the empty state. */
  const nameField = (
    <div className={`card appear ${s.namingCard}`}>
      <input
        className={`field ${s.namingField}`}
        autoFocus
        value={newName}
        placeholder="La película, la serie, la campaña…"
        aria-label="Nombre del proyecto nuevo"
        onChange={e => setNewName(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); void create() }
          if (e.key === 'Escape') { setNaming(false); setNewName('') }
        }}
      />
      <button className="btn btn-primary btn-lg" disabled={creating || !newName.trim()}
        onClick={() => void create()}>
        {creating ? 'Creando…' : 'Crear'}
      </button>
      <button className="btn btn-quiet" onClick={() => { setNaming(false); setNewName('') }}>
        Cancelar
      </button>
    </div>
  )

  async function remove(project: ProjectSummary) {
    // The count, not "are you sure?" — which is a question nobody has the
    // information to answer. Everything inside goes: sequences, their comments
    // and their history.
    const inside =
      project.sequence_count === 0
        ? 'No tiene nada dentro.'
        : `Sus ${project.sequence_count} secuencia${project.sequence_count === 1 ? '' : 's'} se van con él, y sus comentarios.`
    if (!confirm(`¿Borrar «${project.name}»? ${inside}`)) return

    setBusyId(project.id)
    setError(null)
    const r = await api(`/api/projects/${project.id}`, { method: 'DELETE' })
    setBusyId(null)

    if (!r.ok) {
      setError(r.error)
      return
    }

    // The list was drawn on the server, so the server has to draw it again.
    router.refresh()
  }

  /** A copy to start the next job from. It lands first in the list, being the newest. */
  async function duplicate(project: ProjectSummary) {
    setCopyingId(project.id)
    setError(null)
    const r = await send(`/api/projects/${project.id}/duplicate`, {})
    setCopyingId(null)

    if (!r.ok) {
      setError(r.error)
      return
    }
    router.refresh()
  }

  async function signOut() {
    await endSession()
    router.push('/login')
    // Server components cache the session; without this the next render could
    // still be the signed-in one.
    router.refresh()
  }

  return (
    <div className={s.page}>
      {team && (
        <TeamPanel
          currentUserId={user.id}
          role={user.role}
          orgName={organizationName}
          onClose={() => {
            setTeam(false)
            // Somebody may have been invited or removed while it was open, and
            // the counts on this page were rendered before that happened.
            router.refresh()
          }}
        />
      )}

      <header className={`topbar ${s.head}`}>
        <Link href="/dashboard" className="brand">captio</Link>
        <span className={s.org}>{organizationName}</span>
        <span className={s.plan}>{entitlement.plan}</span>
        <div className={s.headEnd}>
          <span className={s.email}>{user.email}</span>
          <button className="btn btn-quiet" onClick={() => void signOut()}>Cerrar sesión</button>
        </div>
      </header>

      <main className={s.main}>
        {/* The account in one line, above the work and not in front of it.
            Three equal cards used to come first, and at phone width the first
            project began below the fold. What is used, who is here and what is
            paid for are still all here — said at the size of a status, not of
            a headline. The plan only has a cell when there is one to manage:
            a trial is the first cell already, and an uncapped account has
            nothing to show but the badge in the bar. */}
        <section className={s.status} aria-label="La cuenta">
          <div className={s.cell}>
            <span className="caps">{trial ? 'Prueba gratuita' : 'Este mes'}</span>
            {trial ? (
              <>
                {/* One meter, because there is one pool now. Two bars for two
                    limits was how a customer discovered, mid-job, that the one
                    they were not watching had run out. */}
                <span className={s.value}>quedan {formatDuration(trial.mediaSeconds)}</span>
                <Meter used={TRIAL.mediaMinutes * 60 - trial.mediaSeconds} total={TRIAL.mediaMinutes * 60} />
                <a href="/pricing" className="link">Ver planes</a>
              </>
            ) : entitlement.status === 'subscribed' && entitlement.monthly ? (
              <>
                {/* Minutes of material, which is what the plans are sold in and
                    what monthlyFrom() counts — not subtitles. A subscriber gets
                    the same warning here as in the editor's pipeline rather
                    than meeting the wall on a deadline. */}
                <span className={s.value}>quedan {formatDuration(entitlement.monthly.remaining * 60)}</span>
                <Meter used={entitlement.monthly.used} total={entitlement.monthly.limit} />
                <span className="muted">{formatDuration(thisMonth?.transcribeSeconds ?? 0)} de audio transcrito</span>
              </>
            ) : (
              /* A plan this build cannot price is left uncapped on purpose, and
                 a meter would draw a ceiling nobody is enforcing: figures. */
              <>
                <span className={s.value}>
                  {(thisMonth?.translatedCues ?? 0).toLocaleString('es-ES')} subtítulos traducidos
                </span>
                <span className="muted">
                  {formatDuration(thisMonth?.transcribeSeconds ?? 0)} de audio transcrito
                  {' · '}{(thisMonth?.calls ?? 0).toLocaleString('es-ES')} pasadas de IA
                </span>
              </>
            )}
          </div>

          <div className={s.cell}>
            <span className="caps">Equipo</span>
            {/* The first few, by face; the panel is where the whole list lives. */}
            <span className={s.faces}>
              {members.slice(0, 4).map(m => (
                <span key={m.id} className={s.face} title={`${m.name || m.email} · ${roleLabel(m.role)}`}>
                  {initials(m.name || m.email)}
                </span>
              ))}
            </span>
            <span className={s.value}>{members.length} {members.length === 1 ? 'persona' : 'personas'}</span>
            {pendingInvitations > 0 && (
              <span className={s.pending}>
                {pendingInvitations} invitación{pendingInvitations === 1 ? '' : 'es'} sin aceptar
              </span>
            )}
            <button className="btn btn-quiet" onClick={() => setTeam(true)}>
              {user.role === 'member' ? 'Ver equipo' : 'Gestionar equipo'}
            </button>
          </div>

          {subscription && (
            <div className={s.cell}>
              <span className="caps">Plan</span>
              <span className={s.value}>{subscription.plan}</span>
              <span className="muted">
                {members.length} de {subscription.seats} plaza{subscription.seats === 1 ? '' : 's'}
                {(subscription.cancelAt ?? subscription.currentPeriodEnd) && <>
                  {' · '}
                  {/* Formatted in UTC on purpose: the same instant rendered in
                      the server's timezone and again in the reader's is two
                      different strings, and React calls that a hydration
                      mismatch on a date nobody was reading that closely. */}
                  {subscription.cancelAt ? 'termina el' : 'renueva el'}{' '}
                  {new Date((subscription.cancelAt ?? subscription.currentPeriodEnd)!).toLocaleDateString('es-ES', {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    timeZone: 'UTC',
                  })}
                </>}
              </span>
              {subscription.status !== 'active' && <span className="err">Estado: {subscription.status}</span>}
              {user.role !== 'member' && (
                <button className="btn btn-quiet" disabled={portalBusy} aria-busy={portalBusy || undefined}
                  onClick={() => void manageBilling()}>
                  Gestionar facturación
                </button>
              )}
              {portalError && <span className="err" role="alert">{portalError}</span>}
            </div>
          )}
        </section>

        <div className={s.projectsHead}>
          <h1>Proyectos</h1>
          <span className="muted">{projects.length}</span>
          <div className={s.spacer} />
          <button className="btn btn-primary btn-lg" disabled={naming} onClick={() => setNaming(true)}>
            Nuevo proyecto
          </button>
        </div>

        {error && <div className={`err ${s.actionErr}`} role="alert">{error}</div>}

        {naming && nameField}

        {projects.length === 0 ? (
          <div className="empty">
            <span className="empty-title">Ningún proyecto todavía</span>
            <p>
              Un proyecto es un encargo — una película, un episodio, una
              campaña — y agrupa las secuencias en las que se divide, junto
              con la terminología que todas comparten. Todo el mundo en{' '}
              {organizationName} lo ve.
            </p>
            {!naming && (
              <button className="btn btn-primary btn-lg" onClick={() => setNaming(true)}>
                Empezar un proyecto
              </button>
            )}
          </div>
        ) : (
          <div className={s.projectsGrid}>
            {projects.map(p => (
              <div key={p.id} className="card" data-born={!known.has(p.id) || undefined}>
                {/* A link, not a button that pushes: the way in answers the
                    keyboard, opens in a new tab with ⌘-clic, and is prefetched. */}
                <Link href={`/projects/${p.id}`} className="card-open">
                  {p.client_name && <div className={s.projectClient}>{p.client_name}</div>}
                  <div className={s.projectName}>{p.name}</div>
                  <div className={s.projectMeta}>
                    {p.sequence_count} secuencia{p.sequence_count === 1 ? '' : 's'}
                    {p.cue_count > 0 && ` · ${p.cue_count.toLocaleString('es-ES')} cues`}
                  </div>
                  {projectLangs(p) && <div className={s.projectLangs}>{projectLangs(p)}</div>}
                  <ReviewTag open={p.review_open} done={p.review_done} />
                  <span className="card-go"><GoIcon /></span>
                </Link>

                <div className="card-foot">
                  {/* Last activity anywhere inside, not the project row's own
                      timestamp — that only moves on a rename. */}
                  <time dateTime={p.last_activity} suppressHydrationWarning>{ago(p.last_activity)}</time>
                  <button className="btn btn-quiet" disabled={copyingId !== null} aria-busy={copyingId === p.id || undefined}
                    onClick={() => void duplicate(p)}>
                    Duplicar
                  </button>
                  <button className="btn btn-danger" disabled={busyId === p.id} aria-busy={busyId === p.id || undefined}
                    onClick={() => void remove(p)}>
                    Borrar
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Only once there is a past to look at: a table with one row in it is
            the card above, said twice. */}
        {usage.length > 1 && (
          <div className={`card ${s.history}`}>
            <div className="card-head">
              <span className="caps">Historial de uso</span>
            </div>
            {usage.map(m => (
              <div key={m.month} className={s.historyRow}>
                <span className={s.historyMonth}>{formatMonth(m.month)}</span>
                <span className={`muted ${s.num}`}>
                  {formatDuration(m.transcribeSeconds)} de audio
                </span>
                <span className={`muted ${s.num} ${s.end}`}>
                  {m.translatedCues.toLocaleString('es-ES')} subtítulos
                </span>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  )
}

/** One allowance, spent and remaining. The same thresholds the editor's
 *  pipeline warns on, so the two can never disagree about whether an
 *  allowance is nearly gone. */
function Meter({ used, total }: { used: number; total: number }) {
  const spent = Math.min(100, Math.round((used / total) * 100))
  const state = spent >= 100 ? 'none' : spent >= 80 ? 'low' : ''
  return (
    <div className="meter" role="meter" aria-label="Gastado" aria-valuemin={0} aria-valuemax={100} aria-valuenow={spent}
      aria-valuetext={`${spent} % gastado`}>
      <div className={`meter-fill ${state}`} style={{ width: `${spent}%` }} />
    </div>
  )
}
