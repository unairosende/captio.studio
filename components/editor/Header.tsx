'use client'

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'

import Dialog from '@/components/Dialog'
import { api } from '@/lib/api'
import { signOut as endSession } from '@/lib/auth/client'
import { initials } from '@/lib/initials'
import { onlyTheAdmin } from '@/lib/sequence-admin'
import { canAdmin, useSubtitleStore } from '@/store/useSubtitleStore'

import s from './editor.module.css'
import { provideSave, useSave } from './useSave'

/** How long after the last change an autosave goes: a pause in the typing, not every key. */
const AUTOSAVE_MS = 2000

/**
 * Whether saving happens by itself.
 *
 * On unless somebody switched it off, and a preference of this browser rather
 * than of the sequence. Read through useSyncExternalStore so the server render
 * and the first client one agree; a browser that refuses storage still
 * switches, and forgets on reload.
 */
const AUTOSAVE_KEY = 'captio.autosave'
let autosaveOff: boolean | null = null
const autosaveListeners = new Set<() => void>()

function readAutosave(): boolean {
  if (autosaveOff === null) {
    try { autosaveOff = localStorage.getItem(AUTOSAVE_KEY) === 'off' } catch { autosaveOff = false }
  }
  return !autosaveOff
}

function writeAutosave(on: boolean) {
  autosaveOff = !on
  try { if (on) localStorage.removeItem(AUTOSAVE_KEY); else localStorage.setItem(AUTOSAVE_KEY, 'off') } catch {}
  autosaveListeners.forEach(l => l())
}

function subscribeAutosave(listener: () => void) {
  autosaveListeners.add(listener)
  return () => { autosaveListeners.delete(listener) }
}

interface Props {
  user: { id: string; email: string; name: string; role: string }
  project: { id: string; name: string }
  onPalette: () => void
  onTeam: () => void
  onShortcuts: () => void
}

/**
 * The bar across the top: where you are, the way out, and the account.
 *
 * Identity, place, the save beside the name it saves, and the account — in
 * that order, and nothing else. The palette has no field up here any more:
 * ⌘K opens it from anywhere, and the account menu names it for whoever has
 * not learnt that yet.
 */
export default function Header({ user, project, onPalette, onTeam, onShortcuts }: Props) {
  const router = useRouter()
  const { sequenceName, setSequenceName, subtitles, translations, glossary, mediaId, admin } = useSubtitleStore()
  const mayAdmin = useSubtitleStore(canAdmin)
  const save = useSave()
  const autosave = useSyncExternalStore(subscribeAutosave, readAutosave, () => true)

  // The jobs that translate what is on screen save through this instance, so
  // only one save is ever in flight (see saveBeforeJob).
  const saveRef = useRef(save.save)
  useEffect(() => { saveRef.current = save.save })
  useEffect(() => provideSave(() => saveRef.current()), [])

  // The same save ⌘S does, a moment after the last change — the version check
  // included, so a colleague's work still raises the question rather than
  // being overwritten. Not while one is going or that question is open, and a
  // save that failed waits for the next change instead of retrying in a loop.
  const autosaveNow = useEffectEvent(() => void save.autosave())
  useEffect(() => {
    if (!autosave || !save.dirty || save.busy || save.conflict || !subtitles.length) return
    const t = setTimeout(autosaveNow, AUTOSAVE_MS)
    return () => clearTimeout(t)
  }, [autosave, save.dirty, save.busy, save.conflict, subtitles, translations, glossary, sequenceName, mediaId])

  const [seqMenu, setSeqMenu] = useState(false)
  const [meMenu, setMeMenu] = useState(false)
  // What the page was stamped with before paint (see app/layout.tsx).
  const [theme, setThemeState] = useState<'light' | 'dark' | 'system'>(() =>
    typeof document === 'undefined' ? 'system' : ((document.documentElement.getAttribute('data-theme') as 'light' | 'dark' | null) ?? 'system'),
  )
  function setTheme(t: 'light' | 'dark' | 'system') {
    const root = document.documentElement
    if (t === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', t)
    try { if (t === 'system') localStorage.removeItem('theme'); else localStorage.setItem('theme', t) } catch {}
    setThemeState(t)
  }
  const menusRef = useRef<HTMLDivElement>(null)

  // A menu closes when the pointer goes somewhere else.
  useEffect(() => {
    if (!seqMenu && !meMenu) return
    function onDown(e: PointerEvent) {
      if (!menusRef.current?.contains(e.target as Node)) { setSeqMenu(false); setMeMenu(false) }
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [seqMenu, meMenu])

  const { refresh } = save
  useEffect(() => {
    if (seqMenu) void refresh()
  }, [seqMenu, refresh])

  /**
   * The way out of the editor to elsewhere in the app. Leaving that way fires
   * no beforeunload, and the autosave's timer dies with the page — so what is
   * unsaved goes first, and the navigation waits for it. A save that fails or
   * conflicts keeps you here, where the header says why.
   */
  async function leave(href: string) {
    const st = useSubtitleStore.getState()
    if (st.dirty && (!st.subtitles.length || !st.projectId)) {
      // Nothing a save would take — an emptied editor, or work opened outside
      // any project — so waiting for one would keep you here for good. The
      // saved sequence keeps what it had.
      if (!confirm('¿Salir sin guardar? La secuencia guardada se queda como estaba.')) return
    } else if (st.dirty) {
      await save.save()
      if (useSubtitleStore.getState().dirty) return
    }
    router.push(href)
  }
  /** For a link: the same, stepping in only when there is something to save. */
  const saveFirst = (href: string) => (e: { preventDefault: () => void }) => {
    if (!useSubtitleStore.getState().dirty) return
    e.preventDefault()
    void leave(href)
  }

  async function signOut() {
    await endSession()
    router.push('/login')
    // Server components cache the session; without this the next render
    // could still be the signed-in one.
    router.refresh()
  }

  // The address stands in when the account was created without a name.
  const mine = initials(user.name, user.email)
  const savedLabel = save.busy
    ? 'guardando…'
    : save.dirty
    ? 'sin guardar'
    : save.savedAt
      ? `guardado ${save.savedAt.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`
      : 'guardado'

  // What clients proposed through a review link and nobody has applied yet: the
  // way to it is the review view, where «Aplicar feedback» lives.
  // Kept with the sequence it was counted for, so switching never shows the last one's.
  const [counted, setCounted] = useState<{ id: string; n: number } | null>(null)
  useEffect(() => {
    const id = save.sequenceId
    if (!id) return
    let live = true
    void api<{ count?: number }>(`/api/sequences/${id}/feedback`).then(r => { if (live && r.ok) setCounted({ id, n: r.json.count ?? 0 }) })
    return () => { live = false }
  }, [save.sequenceId])
  const feedback = counted && counted.id === save.sequenceId ? counted.n : 0

  return (
    <header className={`topbar ${s.head}`} ref={menusRef}>
      <Link href="/dashboard" className="brand" onNavigate={saveFirst('/dashboard')}>captio</Link>
      <span className="topbar-sep" />

      <nav className="crumbs" aria-label="Dónde estás">
        <Link href="/dashboard" onNavigate={saveFirst('/dashboard')}>Proyectos</Link>
        <span>/</span>
        <Link href={`/projects/${project.id}`} className={s.project} title={project.name} onNavigate={saveFirst(`/projects/${project.id}`)}>{project.name}</Link>
        <span>/</span>
        <div className={s.anchor}>
          <input
            className={s.seqName}
            value={sequenceName}
            onChange={e => setSequenceName(e.target.value)}
            aria-label="Nombre de la secuencia"
            spellCheck={false}
            disabled={!mayAdmin}
            title={mayAdmin ? undefined : onlyTheAdmin(admin.name, 'cambiar el nombre')}
          />
          <button className="btn btn-quiet" aria-label="Otras secuencias" aria-expanded={seqMenu} onClick={() => setSeqMenu(v => !v)}>▾</button>
          {seqMenu && (
            <div className={`menu ${s.pop} ${s.popLeft}`} role="menu">
              <span className="caps">Secuencias de {project.name}</span>
              {save.list.length === 0 && <span className={s.hint}>Nada guardado en este proyecto todavía</span>}
              {save.list.map(q => (
                <button key={q.id} className="menu-item" role="menuitemcheckbox" aria-checked={q.id === save.sequenceId}
                  onClick={() => { if (save.dirty && !confirm('¿Descartar los cambios sin guardar?')) return; setSeqMenu(false); void save.load(q.id) }}>
                  {q.name}
                  <span className="kbd">{new Date(q.updated_at).toLocaleDateString('es', { day: '2-digit', month: 'short' })}</span>
                </button>
              ))}
              <div className="menu-sep" />
              <button className="menu-item" role="menuitem" onClick={() => { setSeqMenu(false); save.startNew() }}>Nueva secuencia</button>
            </div>
          )}
        </div>
        {save.sequenceId && admin.name && <span className={s.admin}>Administra: {admin.name}</span>}
      </nav>

      <div className={s.saveGroup}>
        <button className="btn" data-cmd="Guardar la secuencia" onClick={() => void save.save()} aria-busy={save.busy || undefined}>
          Guardar <span className="kbd">⌘S</span>
        </button>
        <span className={s.saved} data-dirty={save.dirty}>{savedLabel}</span>
        {save.error && <span className="err">{save.error}</span>}
      </div>

      {feedback > 0 && save.sequenceId && (
        <button className="btn" data-cmd="Ver el feedback del cliente" onClick={() => void leave(`/review/${save.sequenceId}`)}>
          Feedback del cliente · {feedback}
        </button>
      )}

      <div className={s.headEnd}>
        <div className={s.anchor}>
          <button className={s.avatar} onClick={() => setMeMenu(v => !v)} aria-label="Cuenta" aria-expanded={meMenu} title={user.email}>
            {mine}
          </button>
          {meMenu && (
            <div className={`menu ${s.pop}`} role="menu">
              <span className="caps">{user.name || user.email}</span>
              <button className="menu-item" role="menuitem" onClick={() => { setMeMenu(false); onPalette() }}>Buscar o ejecutar una acción <span className="kbd">⌘K</span></button>
              <button className="menu-item" role="menuitem" onClick={() => { setMeMenu(false); onShortcuts() }}>Atajos de teclado <span className="kbd">⌘/</span></button>
              <button className="menu-item" role="menuitem" onClick={() => { setMeMenu(false); onTeam() }}>Equipo</button>
              {save.sequenceId && (
                <button className="menu-item" role="menuitem" onClick={() => void leave(`/review/${save.sequenceId}`)}>Vista de revisión</button>
              )}
              <button className="menu-item" role="menuitemcheckbox" aria-checked={autosave} onClick={() => writeAutosave(!autosave)}>Autoguardado</button>
              <div className="menu-sep" />
              <span className="caps">Tema</span>
              {([['light', 'Claro'], ['system', 'Como el sistema'], ['dark', 'Oscuro']] as const).map(([id, label]) => (
                <button key={id} className="menu-item" role="menuitemradio" aria-checked={theme === id} onClick={() => setTheme(id)}>{label}</button>
              ))}
              <div className="menu-sep" />
              <button className="menu-item" role="menuitem" onClick={() => void signOut()}>Cerrar sesión</button>
            </div>
          )}
        </div>
      </div>

      {/* The palette reads every [data-cmd] on the page. What lives inside a
          closed menu is still a command, so it is also here, unseen. */}
      <span hidden>
        <button data-cmd="Nueva secuencia" onClick={save.startNew} />
        <button data-cmd="Abrir otra secuencia" onClick={() => setSeqMenu(true)} />
        <button data-cmd="Gestionar el equipo" onClick={onTeam} />
        <button data-cmd={autosave ? 'Desactivar el autoguardado' : 'Activar el autoguardado'} onClick={() => writeAutosave(!autosave)} />
        <button data-cmd="Ver los atajos de teclado" data-cmd-hint="⌘/" onClick={onShortcuts} />

        <button data-cmd="Volver al proyecto" onClick={() => void leave(`/projects/${project.id}`)} />
        {save.sequenceId && <button data-cmd="Abrir la vista de revisión" onClick={() => void leave(`/review/${save.sequenceId}`)} />}
      </span>

      {save.conflict && save.sequenceId && (
        <Dialog label="Conflicto al guardar" onClose={() => save.setConflict(false)}>
            <div className="panel-head"><span className="panel-title">Alguien guardó antes que tú</span></div>
            <div className="panel-body">
              Otra persona guardó esta secuencia después de que la abrieras. Si guardas ahora, su trabajo se pierde.
            </div>
            <div className="panel-foot">
              <button className="btn btn-quiet" onClick={() => save.setConflict(false)}>Cancelar</button>
              <button className="btn btn-danger" onClick={() => void save.save(true)}>Sobrescribir</button>
              <button className="btn btn-primary" onClick={() => void save.load(save.sequenceId!)}>Cargar la suya</button>
            </div>
        </Dialog>
      )}
    </header>
  )
}
