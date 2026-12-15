'use client'

import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'

import { DRAFT } from '@/components/comments/CommentThread'
import CueTable, { type Filter } from '@/components/editor/CueTable'
import Header from '@/components/editor/Header'
import Panel from '@/components/editor/Panel'
import Steps, { type Pane } from '@/components/editor/Steps'
import NewSequence from '@/components/editor/NewSequence'
import Viewer, { type ViewerMode } from '@/components/editor/Viewer'
import s from '@/components/editor/editor.module.css'
import CommandPalette from '@/components/palette/CommandPalette'
import Shortcuts from '@/components/editor/Shortcuts'
import TeamPanel from '@/components/team/TeamPanel'
import Timeline from '@/components/timeline/Timeline'
import type { GlossaryEntry } from '@/lib/ai/prompt'
import type { Entitlement } from '@/lib/entitlement'
import type { SequenceSettings } from '@/lib/subtitles/settings'
import { useSubtitleStore } from '@/store/useSubtitleStore'
import type { CueAuthor, ProjectComment, Proposal } from '@/types/comment'
import type { Playback } from '@/types/media'
import type { Subtitle, TranslationStore } from '@/types/subtitle'

interface Props {
  /**
   * The id decides one thing only: whose comments carry a delete button. The
   * role decides who may invite and remove — read from the session on the
   * server, so the panel cannot be talked into offering buttons that would be
   * refused anyway.
   */
  user: { id: string; email: string; name: string; role: string }
  /** Everybody in the organisation: whom a sequence can be handed to. */
  members: { id: string; name: string }[]
  /** Keweke's portal, to pick a video from; only for its own organisation (lib/portalSend.ts). */
  portal: string | null
  entitlement: Entitlement
  /** The project being worked inside. Always present: the page refuses without one. */
  project: {
    id: string
    name: string
    glossary: GlossaryEntry[]
    /** Who it is for, whose terms it inherits; null when it is for nobody in particular. */
    client: { id: string; name: string; glossary: GlossaryEntry[] } | null
    /** The organisation's own terms, under the client's. */
    org: { name: string; glossary: GlossaryEntry[] }
  }
  /**
   * The sequence to open, when the URL named one.
   *
   * Resolved on the server rather than fetched here on mount. The page is
   * already a round trip that knows who is asking; doing it again from the
   * browser would draw an empty editor first and fill it a moment later.
   */
  sequence: {
    id: string
    name: string
    version: number
    subtitles: Subtitle[]
    translations: TranslationStore
    comments: ProjectComment[]
    proposals: Proposal[]
    /** Who last wrote each line (lib/db/authors.ts). */
    authors: CueAuthor[]
    /** Its upload, signed on the server, when there is one to play. */
    playback: Playback | null
    settings: SequenceSettings
    srcLang: string | null
    /** Who administers it (lib/sequence-admin.ts). */
    admin: { id: string | null; name: string | null }
  } | null
}

/**
 * The editor: a rail down the left edge — the four steps, a rule, then
 * review, properties and comments — with the sidebar each icon
 * opens, the cues in the middle with a tab per language and the text
 * corrected in place, the picture on the right, and the waveform along the
 * bottom — the instrument timing depends on. Both sides fold.
 *
 * Structure B from the redesign, twice reviewed by Unai, with the picture
 * where the panel was. The logic underneath is the one that was already
 * here; what changed is where each control appears, which is only where it
 * applies.
 */
export default function TranslateClient({ user, members, portal, entitlement, project, sequence }: Props) {
  // Actions only, picked out: the whole store here re-rendered the entire editor on every keystroke.
  const { undo, redo, openSequence, newSequence, setComments, setProposals, setClient, setOrg, setMe, setMembers } = useSubtitleStore(
    useShallow(st => ({ undo: st.undo, redo: st.redo, openSequence: st.openSequence, newSequence: st.newSequence, setComments: st.setComments, setProposals: st.setProposals, setClient: st.setClient, setOrg: st.setOrg, setMe: st.setMe, setMembers: st.setMembers })),
  )
  const [team, setTeam] = useState(false)
  const [palette, setPalette] = useState(false)
  const [shortcuts, setShortcuts] = useState(false)
  // A sequence that does not exist yet is asked what it is made to before anything goes in it.
  const [creating, setCreating] = useState(!sequence)
  const [filter, setFilter] = useState<Filter>(null)
  // The viewer starts open and the sidebar folded: the rail is icons, and
  // the empty table has its own button to the first step.
  const [pane, setPane] = useState<Pane | null>(null)
  const [viewer, setViewer] = useState<ViewerMode>('open')
  // Where the timeline draws the picture. The element is the timeline's —
  // it is the clock — and the room for it is this layout's.
  const [screen, setScreen] = useState<HTMLElement | null>(null)
  // Nothing to show in the viewer or along the wave until there is material;
  // they stay mounted underneath, the wave holding the element that plays it.
  const empty = useSubtitleStore(st => !st.subtitles.length && !st.playback)

  // Media loaded into an empty sequence has one next step, and the step
  // has the file ready: what was just loaded is what it transcribes.
  useEffect(() => useSubtitleStore.subscribe((st, prev) => {
    const file = st.playback?.file
    // Alinear asks for the file too, and keeps its pane when it gets one.
    if (file && file !== prev.playback?.file && !st.subtitles.length) setPane(p => p === 'align' ? p : 'transcribe')
    // "Nueva secuencia" from the header's menu leaves the one that was open.
    if (prev.sequenceId && !st.sequenceId && !st.subtitles.length) setCreating(true)
  }), [])

  /**
   * Seed the store from what the server already resolved.
   *
   * Keyed on the sequence id so that arriving at a different sequence replaces
   * the editor's contents, and re-rendering for any other reason does not — the
   * store is where the unsaved work lives, and re-seeding it would throw away
   * whatever is being typed.
   */
  useEffect(() => {
    setClient(project.client)
    setOrg(project.org)
    // Before either branch: a new sequence is administered by whoever starts it.
    setMe({ id: user.id, name: user.name, role: user.role })
    setMembers(members)
    if (sequence) {
      openSequence({
        id: sequence.id,
        name: sequence.name,
        version: sequence.version,
        subtitles: sequence.subtitles,
        translations: sequence.translations,
        playback: sequence.playback,
        settings: sequence.settings,
        srcLang: sequence.srcLang,
        admin: sequence.admin,
        authors: sequence.authors,
        projectId: project.id,
        projectName: project.name,
        glossary: project.glossary,
      })
      setComments(sequence.comments)
      setProposals(sequence.proposals)
    } else {
      newSequence({ id: project.id, name: project.name, glossary: project.glossary })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sequence?.id, project.id])

  /**
   * The shortcuts, one listener.
   *
   * ⌘K opens the palette from anywhere, including out of a half-typed
   * subtitle: it is how you leave where you are. ⌘S saves and ⌘E exports by
   * pressing the button that would — so a shortcut can never do something the
   * page does not offer. ⌘Z is the opposite: while a field has focus the
   * browser's own undo is the right one, per character and caret-aware, and
   * hijacking it would throw away a half-written line to take back a drag.
   */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey)) return
      const key = e.key.toLowerCase()
      const press = (cmd: string) => {
        const el = document.querySelector<HTMLButtonElement>(`[data-cmd="${cmd}"]`)
        if (!el || el.disabled) return
        e.preventDefault()
        // As a click would: the field being typed in hands over its text first,
        // or ⌘S saves the line as it was before the edit on screen.
        ;(document.activeElement as HTMLElement | null)?.blur()
        el.click()
      }

      if (key === 'k') { e.preventDefault(); setPalette(p => !p); return }
      if (key === '/') { e.preventDefault(); setShortcuts(v => !v); return }
      if (key === 's') { press('Guardar la secuencia'); return }
      if (key === 'e') { press('Exportar la pestaña en pantalla'); return }
      if (key !== 'z') return

      const el = e.target as HTMLElement | null
      const typing = el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.isContentEditable
      if (typing) return

      e.preventDefault()
      if (e.shiftKey) redo()
      else undo()
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [redo, undo])

  return (
    <div className={s.editor} data-viewer={viewer} data-empty={empty || undefined}>
      {team && <TeamPanel currentUserId={user.id} role={user.role} onClose={() => setTeam(false)} />}
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      {shortcuts && <Shortcuts onClose={() => setShortcuts(false)} />}
      {creating && <NewSequence onClose={() => setCreating(false)} />}

      <Header user={user} project={project} onPalette={() => setPalette(true)} onTeam={() => setTeam(true)} onShortcuts={() => setShortcuts(true)}
        onFeedback={() => { setPane('comments'); setFilter('proposed') }} />

      {/* In the order they sit, left to right, so Tab walks them as they are seen. */}
      <Steps entitlement={entitlement} open={pane} onOpen={setPane} />
      <Panel userId={user.id} open={pane} onOpen={setPane} filter={filter} onFilter={setFilter} />
      <CueTable filter={filter} onFilter={setFilter} onImport={() => setPane('import')}
        onComment={() => { setPane('comments'); requestAnimationFrame(() => document.querySelector<HTMLInputElement>(DRAFT)?.focus()) }}
        viewer={viewer !== 'folded'} onViewer={() => setViewer(v => (v === 'folded' ? 'open' : 'folded'))} beside={viewer === 'max'} />
      <Viewer mode={viewer} onMode={setViewer} onScreen={setScreen} />
      <div className={s.wave}><Timeline screen={screen} portal={portal} /></div>
    </div>
  )
}
