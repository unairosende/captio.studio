'use client'

import { create } from 'zustand'
// Relative, with extensions, so `node --test` can load this the same way it
// loads lib/. The store holds the undo history now, which makes it worth
// testing outside React — and the alias only resolves under tsc and Next.
import type {
  Subtitle, TranslationStore, BackTranslationStore, ViewMode,
} from '../types/subtitle.ts'
import type { GlossaryEntry, ReviewNote } from '../lib/ai/prompt.ts'
import type { AnchorEdit, AnchorOp, CueAuthor, ProjectComment, Proposal } from '../types/comment.ts'
import type { Playback } from '../types/media.ts'
import { deleteAnchors, followAnchor, reorderAnchors, splitAnchors } from '../types/comment.ts'
import { canAdminSequence } from '../lib/sequence-admin.ts'
import { DEFAULT_SETTINGS, applyTextEdits, deleteCue, inOrder, keyBeforeEdit, mergeGlossaries, qcFor, qcTrack, sameWords, sourceKey, splitCue, srtToSec, trackIn, type SequenceSettings, type TextEdit } from '../lib/subtitles/index.ts'

/**
 * Deep enough to cover a session's worth of second thoughts, shallow enough
 * that a feature-length track does not sit in memory fifty times over.
 */
const UNDO_DEPTH = 50

/**
 * What undo restores.
 *
 * Only the work — not which tab is open, not the scroll position, not whether
 * a translation is running. Undo is for taking back a change to the subtitles,
 * and an undo that also moved the view would be answering a question nobody
 * asked.
 */
interface Snapshot {
  subtitles: Subtitle[]
  translations: TranslationStore
  /**
   * The renumbering this step performed, if any.
   *
   * Carried on the snapshot rather than in a stack of its own because undo has
   * to move the comment anchors back, and only the step that moved them knows
   * by how much.
   */
  edit?: AnchorEdit
}

const snapshot = (s: { subtitles: Subtitle[]; translations: TranslationStore }): Snapshot => ({
  subtitles: s.subtitles,
  translations: s.translations,
})

/**
 * Move the comments on screen the same way the save will move them in the database.
 *
 * Without this the badge counts stay on the old cue numbers until somebody
 * reloads — the comment is on the right line in Postgres and the wrong one in
 * front of the person who just split the cue.
 */
function reanchor<T extends { cue_index: number }>(comments: T[], op: AnchorOp): T[] {
  return comments.flatMap(c => {
    const n = followAnchor(op, c.cue_index)
    return n === null ? [] : n === c.cue_index ? [c] : [{ ...c, cue_index: n }]
  })
}

/**
 * Put a snapshot back, keeping the open tab pointing at something real.
 *
 * Undoing past the moment a language was added leaves the active tab naming a
 * translation that no longer exists — the editor then renders an empty language
 * with no way back to the source.
 */
function restore(state: { activeTab: string; translations: TranslationStore }, snap: Snapshot) {
  const stillThere = snap.translations[state.activeTab] !== undefined
  return {
    subtitles: snap.subtitles,
    // The order of the languages is not an edit: taking back a word leaves the tabs where they are.
    translations: inOrder(snap.translations, Object.keys(state.translations)),
    activeTab: state.activeTab === 'source' || stillThere ? state.activeTab : 'source',
  }
}

/**
 * Apply a change of shape to the source and to every translation at once.
 *
 * Back-translations are dropped rather than carried through. They are a
 * separate set of lines matched to cues by number, so a split or a delete
 * leaves them describing the wrong ones — and a difference shown against the
 * wrong cue is worse than no difference at all. One button rebuilds them.
 */
function structural(
  s: { subtitles: Subtitle[]; translations: TranslationStore },
  apply: (subs: Subtitle[]) => Subtitle[],
) {
  return {
    subtitles: apply(s.subtitles),
    translations: Object.fromEntries(
      Object.entries(s.translations).map(([lang, subs]) => [lang, apply(subs)]),
    ),
    backTranslations: {},
    block: [],
    // Dropped for the same reason, and it is the sharper of the two: a note
    // reads "#41 inverts the meaning", and after a split #41 is a line nobody
    // reviewed. Wrong beside the right cue is worse than absent.
    reviewNotes: {},
    dirty: true,
  }
}

interface TranslationJob {
  running: boolean
  progress: number  // 0-100
  message: string
  error: string | null
}

/** What a save request was built from — compared with the store when it returns. */
export type Sent = Pick<AppState, 'subtitles' | 'translations' | 'glossary' | 'sequenceName' | 'mediaId' | 'anchorOps' | 'settings' | 'srcLang' | 'loads'>

/** Whether anything a save carries is different now from what `sent` carried. */
export const changedSince = (sent: Sent, now: Sent): boolean =>
  now.subtitles !== sent.subtitles ||
  now.translations !== sent.translations ||
  now.glossary !== sent.glossary ||
  now.sequenceName !== sent.sequenceName ||
  now.mediaId !== sent.mediaId ||
  now.settings !== sent.settings ||
  now.srcLang !== sent.srcLang

interface AppState {
  // Core data
  subtitles: Subtitle[]
  translations: TranslationStore
  backTranslations: BackTranslationStore
  /**
   * What the reviewer pass found, by language.
   *
   * Held here rather than in the editor so that a structural edit can throw it
   * away, which is the whole hazard: every note names a cue number, and
   * splitting or deleting a cue moves the numbers under it. Not saved to the
   * database either — a note is about the draft that was read, and the draft
   * changes the moment somebody acts on it.
   */
  reviewNotes: Record<string, ReviewNote[]>
  /**
   * Terms the translator must respect, for this whole project.
   *
   * One list for every target language, which covers what glossaries are
   * actually used for — character names, brands, the client's own vocabulary.
   * It belongs to the project rather than to the organisation because the same
   * word is a brand in one job and an ordinary noun in the next; and to the
   * project rather than the sequence because a character's name has to survive
   * from reel one to reel six.
   *
   * Which means editing it here changes it for every sequence in the project.
   */
  glossary: GlossaryEntry[]
  /**
   * Whether the glossary has been touched since the last save.
   *
   * Tracked separately because it is stored on a different row from the cues,
   * and because it is shared: writing the local copy back on every save would
   * let somebody who never opened the panel overwrite a term a colleague added
   * while they had the editor open.
   */
  glossaryDirty: boolean
  /**
   * Who the project is for, and the terms it inherits from them.
   *
   * Read-only here: it is edited on the project page, because changing it
   * changes every project the client has. Never written back on save.
   */
  client: { id: string; name: string; glossary: GlossaryEntry[] } | null
  setClient: (client: { id: string; name: string; glossary: GlossaryEntry[] } | null) => void
  /**
   * The organisation's own terms, under the client's and the project's.
   *
   * Edited on the project page, and from a cue when a correction is filed
   * there; never written back on save, like the client's.
   */
  org: { name: string; glossary: GlossaryEntry[] } | null
  setOrg: (org: { name: string; glossary: GlossaryEntry[] } | null) => void

  // UI state
  activeTab: 'source' | string
  /**
   * What the sequence is made to: orientation, lines, line length, SDH.
   * Saved with the cues, so it is part of the work like they are.
   */
  settings: SequenceSettings
  viewMode: ViewMode
  srcLang: string
  tgtLang: string
  allowRephrase: boolean

  // Jobs
  translateJob: TranslationJob
  backTranslateJob: TranslationJob
  reviewJob: TranslationJob
  transcribeJob: TranslationJob

  // History
  past: Snapshot[]
  future: Snapshot[]

  /**
   * The project this editor is working inside.
   *
   * Always set once the editor has been reached properly, because every sequence
   * belongs to one and a new sequence has to know where to be created. Null only
   * in the moment before a project has been chosen.
   */
  projectId: string | null
  projectName: string

  /**
   * The upload the current material came from, if it was transcribed here.
   *
   * Kept because two separate places need it later and neither is the component
   * that obtained it: the save, which attaches the recording to the sequence so
   * the sweeper stops treating it as abandoned, and a translation, which has to
   * name the material it belongs to now that plans are sold in minutes.
   */
  mediaId: string | null
  setMediaId: (id: string | null) => void

  /**
   * What the timeline plays: the sequence's upload, signed by the server, or a
   * file somebody just dropped on the editor, straight from disk.
   *
   * In the store rather than inside the timeline because it arrives from three
   * directions — the page that opened the editor, the route that switches
   * sequences, and a transcription that has just finished — and the timeline
   * is the one that should not have to know which.
   */
  playback: Playback | null
  setPlayback: (playback: Playback | null) => void

  // The saved sequence this editor is a view of, if any
  sequenceId: string | null
  sequenceName: string
  /**
   * The version that was opened.
   *
   * Sent back on save so the server can refuse if somebody else saved in the
   * meantime. Without it the second person to save silently erases the first.
   */
  sequenceVersion: number | null
  /**
   * Who is at the keyboard, set once by the page. With `admin` it decides what
   * the editor offers: see `canAdmin` below and lib/sequence-admin.ts.
   */
  me: { id: string; name: string; role: string } | null
  setMe: (me: { id: string; name: string; role: string }) => void
  /** Everybody in the organisation, whom the sequence can be handed to. */
  members: { id: string; name: string }[]
  setMembers: (members: { id: string; name: string }[]) => void
  /** Who administers the open sequence; null id leaves it to the organisation's admins. */
  admin: { id: string | null; name: string | null }
  setAdmin: (admin: { id: string | null; name: string | null }) => void
  /**
   * The original language as stored. Anybody may choose it the first time;
   * changing it afterwards is the administrator's, and the server compares
   * with what it holds, not with what is on screen.
   */
  savedSrcLang: string | null
  /** Whether there is work here that is not in the database. */
  dirty: boolean
  /**
   * Which opening of a sequence this is, bumped by openSequence and newSequence.
   * A save or a job notes it when it starts and drops its answer if it changed:
   * otherwise the answer for the sequence that was left lands in the one now
   * open — its id and version included, so the next autosave overwrites it.
   */
  epoch: number
  /**
   * Bumped whenever cue numbers move: a split, a deletion, undoing or redoing
   * one, a file loaded over the track. A job that writes by cue number notes
   * it when it starts; if it changed, number 40 is no longer the cue it read.
   */
  renumbered: number

  /**
   * The notes on the open sequence, as last read from the server.
   *
   * Empty for a sequence that has never been saved: a comment needs a sequence
   * id to hang from, and there is nobody to read it yet anyway.
   */
  comments: ProjectComment[]
  /** The clients' corrections on the open sequence, waiting or applied: they follow their cue as comments do. */
  proposals: Proposal[]
  /** Who last wrote each line, as the last save or opening read it; they follow their cue as comments do. */
  authors: CueAuthor[]
  /**
   * Bumped by a file loaded over the track. A save made since says so, and
   * the server credits nobody with those lines (lib/subtitles/authors.ts).
   */
  loads: number
  /** `loads` as of the last save or opening. */
  savedLoads: number
  /**
   * Renumberings made since the last save, in the order they happened.
   *
   * Sent with the save and applied to the anchors in the same transaction as
   * the cues. Held rather than sent as they happen because these edits are not
   * committed until somebody saves, and moving the anchors for a split that is
   * later undone would be worse than not moving them at all.
   */
  anchorOps: AnchorOp[]

  openSequence: (sequence: {
    id: string
    name: string
    version: number
    subtitles: Subtitle[]
    translations: TranslationStore
    /** The project it lives in, whose glossary comes with it. */
    projectId: string
    projectName: string
    glossary?: GlossaryEntry[]
    playback?: Playback | null
    settings?: SequenceSettings
    /** The language spoken in it, as saved; null when never chosen. */
    srcLang?: string | null
    /** Who administers it, as the server read it. */
    admin?: { id: string | null; name: string | null }
    authors?: CueAuthor[]
  }) => void
  /**
   * The save came back. `sent` is the state the request was built from, when
   * it differs from now — an autosave goes out while somebody keeps typing.
   * `authors` is who wrote each line as that save left them.
   */
  markSaved: (id: string, name: string, version: number, sent?: Sent, authors?: CueAuthor[]) => void
  /** A blank sequence in the given project. The glossary is the project's, so it stays. */
  newSequence: (project: { id: string; name: string; glossary?: GlossaryEntry[] }) => void
  setSequenceName: (name: string) => void

  // Actions
  /**
   * Mark the start of one undoable action, before it changes anything.
   *
   * Called by whoever is about to act, rather than automatically on every
   * mutation, because "one action" is a human idea the store cannot infer: a
   * drag fires a retime on every pointer move, and undoing one frame of a drag
   * is not undoing anything anybody did.
   */
  pushUndo: (edit?: AnchorEdit) => void
  undo: () => void
  redo: () => void

  setComments: (comments: ProjectComment[]) => void
  setProposals: (proposals: Proposal[]) => void
  /**
   * What the server did on accepting client proposals, done to the copy here:
   * the same lines rewritten, the version it made, the proposals marked applied
   * and, when nothing is waiting to be saved, who wrote each line now. Not a
   * change to save — the server has it — so `dirty` stays as it was.
   */
  adoptFeedback: (version: number, edits: TextEdit[], ids: string[], authors?: CueAuthor[]) => void

  loadSubtitles: (subs: Subtitle[]) => void
  clearAll: () => void
  setTranslation: (lang: string, subs: Subtitle[]) => void
  /**
   * Some cues put in place by number, without switching tabs: a regeneration's
   * answer in one language, or — with 'source' — Claude's pass over a transcription.
   */
  setCues: (lang: string, cues: Pick<Subtitle, 'index' | 'text' | 'machine' | 'sourceKey' | 'heard'>[]) => void
  /** A translation rewritten by hand, which makes it current with the original as it reads now. See stale.ts. */
  updateSubtitle: (lang: string, index: number, text: string) => void
  /**
   * The original's text. Its translations are left as they are, and the ones
   * written from what it said before now show as stale: whoever changed it
   * decides whether they need redoing.
   */
  updateSource: (index: number, text: string) => void
  /** Timings belong to the cue, not to any one language. */
  retimeSubtitle: (index: number, start: string, end: string) => void
  /** Several cues at once, by number. No undo step: the caller marks one. */
  retimeMany: (times: Map<number, { start: string; end: string }>) => void
  /**
   * The cues back in the order they play, once a move took some past others:
   * renumbered in every language, the notes going with their cue. Recorded on
   * the undo step the move began with, so undoing the move undoes this too.
   * Old number → new, or null when nothing changed places.
   */
  reorderByTime: () => Map<number, number> | null
  /**
   * Structural edits, applied to every language at once.
   *
   * Unlike the others these mark their own undo step: there is exactly one of
   * them per click, so there is nothing for a caller to decide.
   */
  splitSubtitle: (index: number, atSec?: number) => void
  deleteSubtitle: (index: number) => void
  setBackTranslation: (lang: string, subs: Subtitle[]) => void
  clearBackTranslation: (lang: string) => void
  setReviewNotes: (lang: string, notes: ReviewNote[]) => void
  clearReviewNotes: (lang: string) => void
  closeTab: (lang: string) => void
  /** A language to another place among the tabs, counted without it; the save keeps it for everybody. */
  moveLang: (lang: string, to: number) => void
  switchToTab: (tab: string) => void
  /**
   * The cue the inspector is showing, by index. Not part of the undo
   * snapshots: taking back an edit should not also move the selection.
   */
  selected: number | null
  /**
   * Cues picked together on the timeline, to be dragged as one. Cleared by
   * anything that renumbers them other than their own reorder: a stale pick
   * would drag lines nobody chose.
   */
  block: number[]
  setBlock: (block: number[]) => void
  select: (index: number | null) => void
  setSettings: (patch: Partial<SequenceSettings>) => void
  setViewMode: (mode: ViewMode) => void
  setSrcLang: (l: string) => void
  setTgtLang: (l: string) => void
  setAllowRephrase: (v: boolean) => void
  /**
   * Replaces the whole list. The table is edited a cell at a time and there are
   * a few dozen rows at most, so nothing is gained by patching one entry.
   */
  setGlossary: (entries: GlossaryEntry[]) => void
  setTranslateJob: (j: Partial<TranslationJob>) => void
  setBackTranslateJob: (j: Partial<TranslationJob>) => void
  setReviewJob: (j: Partial<TranslationJob>) => void
  setTranscribeJob: (j: Partial<TranslationJob>) => void
}

const defaultJob: TranslationJob = { running: false, progress: 0, message: '', error: null }

export const useSubtitleStore = create<AppState>((set, get) => ({
  subtitles: [],
  translations: {},
  backTranslations: {},
  reviewNotes: {},
  glossary: [],
  activeTab: 'source',
  settings: DEFAULT_SETTINGS,
  viewMode: 'list',
  srcLang: 'Auto-detect',
  tgtLang: 'Spanish',
  allowRephrase: false,
  translateJob: defaultJob,
  backTranslateJob: defaultJob,
  reviewJob: defaultJob,
  transcribeJob: defaultJob,
  past: [],
  future: [],
  glossaryDirty: false,
  client: null,
  setClient: client => set({ client }),
  org: null,
  setOrg: org => set({ org }),
  projectId: null,
  projectName: '',
  mediaId: null,
  // A new upload under cues that exist is unsaved until a save attaches it. Not
  // before there are cues: a transcription sets this halfway, and its cues
  // arriving is what makes the work unsaved.
  setMediaId: id => set(s => ({ mediaId: id, dirty: s.dirty || s.subtitles.length > 0 })),
  playback: null,
  // A blob: URL holds the file it points at until it is revoked, and the file
  // being replaced is the one thing nobody will ask for again.
  setPlayback: playback =>
    set(state => {
      if (state.playback?.url.startsWith('blob:')) URL.revokeObjectURL(state.playback.url)
      return { playback }
    }),
  sequenceId: null,
  sequenceName: 'Sin título',
  me: null,
  members: [],
  admin: { id: null, name: null },
  savedSrcLang: null,
  sequenceVersion: null,
  dirty: false,
  epoch: 0,
  renumbered: 0,
  comments: [],
  proposals: [],
  authors: [],
  loads: 0,
  savedLoads: 0,
  anchorOps: [],

  openSequence: s => set(st => ({
    epoch: st.epoch + 1,
    subtitles: s.subtitles,
    translations: s.translations,
    backTranslations: {},
    reviewNotes: {},
    glossary: s.glossary ?? [],
    glossaryDirty: false,
    activeTab: 'source',
    projectId: s.projectId,
    projectName: s.projectName,
    sequenceId: s.id,
    sequenceName: s.name,
    // Not known when opening from storage, and not needed: a saved sequence is
    // already attached to its upload and already paid for.
    mediaId: null,
    playback: s.playback ?? null,
    sequenceVersion: s.version,
    admin: s.admin ?? { id: null, name: null },
    savedSrcLang: s.srcLang ?? null,
    settings: s.settings ?? DEFAULT_SETTINGS,
    srcLang: s.srcLang || 'Auto-detect',
    // Freshly loaded is by definition identical to what is stored.
    dirty: false,
    past: [],
    future: [],
    // The notes are fetched separately, and the anchors of the sequence being
    // closed have nothing to do with the one being opened.
    comments: [],
    proposals: [],
    authors: s.authors ?? [],
    savedLoads: st.loads,
    anchorOps: [],
  })),

  // The anchors that went with the save are done, so replaying them would move
  // every comment a second time. Anything changed while the request was in
  // flight did not go, and stays unsaved — with the anchors it added.
  markSaved: (id, name, version, sent, authors) =>
    set(s => {
      const was = sent ?? s
      const later = changedSince(was, s)
      const since = s.anchorOps.slice(was.anchorOps.length)
      return {
        // As the save left them, moved by whatever was split or deleted since it went.
        authors: authors ? since.reduce(reanchor, authors) : s.authors,
        savedLoads: was.loads,
        sequenceId: id,
        sequenceName: s.sequenceName === was.sequenceName ? name : s.sequenceName,
        sequenceVersion: version,
        savedSrcLang: was.srcLang,
        dirty: later,
        glossaryDirty: s.glossaryDirty && s.glossary !== was.glossary,
        anchorOps: since,
      }
    }),

  // The glossary survives, because it belongs to the project rather than to the
  // sequence being left behind: starting reel two should not mean re-typing
  // every character's name.
  newSequence: project => set(st => ({
    epoch: st.epoch + 1,
    subtitles: [],
    translations: {},
    backTranslations: {},
    reviewNotes: {},
    glossary: project.glossary ?? [],
    glossaryDirty: false,
    activeTab: 'source',
    projectId: project.id,
    projectName: project.name,
    sequenceId: null,
    sequenceName: 'Sin título',
    sequenceVersion: null,
    // Whoever starts it makes it, so administers it (lib/db/sequences.ts createSequence).
    admin: { id: st.me?.id ?? null, name: st.me?.name ?? null },
    savedSrcLang: null,
    mediaId: null,
    playback: null,
    // A new sequence starts from the defaults; the dialog that opens it sets its own.
    settings: DEFAULT_SETTINGS,
    srcLang: 'Auto-detect',
    dirty: false,
    past: [],
    future: [],
    comments: [],
    proposals: [],
    authors: [],
    savedLoads: st.loads,
    anchorOps: [],
  })),

  setSequenceName: name => set({ sequenceName: name, dirty: true }),

  // Opening a different file starts a different piece of work. Carrying the
  // history across would let undo paste the previous job's cues into this one.
  //
  // ponytail: the anchors are dropped rather than remapped. A new file renumbers
  // the whole track at once, which no sequence of one-cue shifts describes — the
  // existing notes then point at whatever cue now holds their old number. Worth
  // solving if importing over a commented project turns out to be something
  // people do.
  loadSubtitles: subs => set(s => ({
    subtitles: subs,
    translations: {},
    backTranslations: {},
    reviewNotes: {},
    activeTab: 'source',
    translateJob: defaultJob,
    past: [],
    future: [],
    anchorOps: [],
    renumbered: s.renumbered + 1,
    authors: [],
    block: [],
    loads: s.loads + 1,
    dirty: true,
  })),

  clearAll: () => set({
    subtitles: [],
    translations: {},
    authors: [],
    block: [],
    backTranslations: {},
    reviewNotes: {},
    activeTab: 'source',
    translateJob: defaultJob,
    backTranslateJob: defaultJob,
    transcribeJob: defaultJob,
    past: [],
    future: [],
    anchorOps: [],
    // Emptying the editor is itself a change worth saving or abandoning; the
    // project row is still there with the old cues in it. The glossary stays:
    // it is the terminology of the job, not of the file that was loaded, and
    // re-importing a corrected export should not cost somebody their terms.
    dirty: true,
  }),

  setTranslation: (lang, subs) => set(s => ({
    translations: { ...s.translations, [lang]: subs },
    activeTab: lang,
    dirty: true,
  })),

  setCues: (lang, cues) => set(s => {
    const fresh = new Map(cues.map(c => [c.index, c]))
    // Over the cue as it stands, so a retime made meanwhile keeps its timing.
    const over = (track: Subtitle[]) => track.map(sub => (fresh.has(sub.index) ? { ...sub, ...fresh.get(sub.index) } : sub))
    if (lang === 'source') return { subtitles: over(s.subtitles), dirty: true }
    const subs = s.translations[lang] && over(s.translations[lang])
    return subs ? { translations: { ...s.translations, [lang]: subs }, dirty: true } : {}
  }),

  updateSubtitle: (lang, index, text) => set(s => {
    const original = s.subtitles.find(c => c.index === index)?.text
    const subs = s.translations[lang]?.map(sub => {
      if (sub.index !== index) return sub
      // Rewritten against the original as it reads now. A reflow is not a
      // rewrite: the layout pass passes through here too, and must not clear
      // what an edit to the original made stale.
      const rewritten = original !== undefined && !sameWords(sub.text, text)
      return { ...sub, text, ...(rewritten ? { sourceKey: sourceKey(original) } : {}) }
    }) ?? []
    return { translations: { ...s.translations, [lang]: subs }, dirty: true }
  }),

  updateSource: (index, text) => set(s => {
    const before = s.subtitles.find(c => c.index === index)?.text
    return {
      subtitles: s.subtitles.map(sub => (sub.index === index ? { ...sub, text } : sub)),
      translations: before === undefined ? s.translations : keyBeforeEdit(s.translations, index, before),
      dirty: true,
    }
  }),

  pushUndo: edit => set(s => ({
    past: [...s.past, { ...snapshot(s), edit }].slice(-UNDO_DEPTH),
    // Any new action abandons the branch that redo would have replayed. Keeping
    // it would let redo paste work from a timeline that no longer happened.
    future: [],
  })),

  undo: () => set(s => {
    const previous = s.past.at(-1)
    if (!previous) return {}
    const back = previous.edit?.undo
    return {
      ...restore(s, previous),
      past: s.past.slice(0, -1),
      future: [...s.future, { ...snapshot(s), edit: previous.edit }],
      // Taking back a split has to take back the renumbering with it, or the
      // comments stay one line below where they belong.
      ...(back
        ? { comments: reanchor(s.comments, back), proposals: reanchor(s.proposals, back), authors: reanchor(s.authors, back), anchorOps: [...s.anchorOps, back], renumbered: s.renumbered + 1, block: [] }
        : {}),
      // Undoing back to the saved state still counts as unsaved: the store
      // does not know which snapshot the database holds, and claiming "saved"
      // when it might not be is the wrong way to be wrong.
      dirty: true,
    }
  }),

  redo: () => set(s => {
    const next = s.future.at(-1)
    if (!next) return {}
    const again = next.edit?.op
    return {
      ...restore(s, next),
      future: s.future.slice(0, -1),
      past: [...s.past, { ...snapshot(s), edit: next.edit }],
      ...(again
        ? { comments: reanchor(s.comments, again), proposals: reanchor(s.proposals, again), authors: reanchor(s.authors, again), anchorOps: [...s.anchorOps, again], renumbered: s.renumbered + 1, block: [] }
        : {}),
      dirty: true,
    }
  }),

  setComments: comments => set({ comments }),
  setProposals: proposals => set({ proposals }),
  adoptFeedback: (version, edits, ids, authors) => set(s => {
    // A cue deleted here meanwhile has nothing to take the edit.
    const here = edits.filter(e => (e.lang === 'source' ? s.subtitles : trackIn(s.translations, e.lang))?.some(c => c.index === e.index))
    const next = applyTextEdits(s.subtitles, s.translations, here)
    const at = new Date().toISOString()
    return {
      subtitles: next.subtitles,
      translations: next.translations as TranslationStore,
      sequenceVersion: version,
      proposals: s.proposals.map(p => (ids.includes(p.id) ? { ...p, applied_at: at } : p)),
      ...(authors && !s.dirty ? { authors } : {}),
    }
  }),
  setMe: me => set({ me }),
  setMembers: members => set({ members }),
  setAdmin: admin => set({ admin }),

  /**
   * Move a cue in time, in every language at once.
   *
   * A cue is one moment of the recording that happens to have been written
   * several times over. Retiming only the tab somebody is looking at would let
   * the Spanish and the English drift apart until an export silently disagreed
   * with itself — and nothing in the editor would show it, because each tab
   * looks right on its own.
   */
  retimeSubtitle: (index, start, end) => set(s => {
    const move = (subs: Subtitle[]) =>
      subs.map(sub => (sub.index === index ? { ...sub, start, end } : sub))

    return {
      subtitles: move(s.subtitles),
      translations: Object.fromEntries(
        Object.entries(s.translations).map(([lang, subs]) => [lang, move(subs)]),
      ),
      dirty: true,
    }
  }),

  retimeMany: times => set(s => {
    const move = (subs: Subtitle[]) =>
      subs.map(sub => {
        const t = times.get(sub.index)
        return t ? { ...sub, start: t.start, end: t.end } : sub
      })
    return {
      subtitles: move(s.subtitles),
      translations: Object.fromEntries(Object.entries(s.translations).map(([lang, subs]) => [lang, move(subs)])),
      dirty: true,
    }
  }),

  reorderByTime: () => {
    const order = [...get().subtitles].sort((a, b) => srtToSec(a.start) - srtToSec(b.start) || a.index - b.index)
    const renumber = new Map(order.map((c, i) => [c.index, i + 1]))
    const moves = [...renumber].filter(([from, to]) => from !== to)
    if (!moves.length) return null
    const edit = reorderAnchors(moves)
    const apply = (subs: Subtitle[]) =>
      subs.map(c => ({ ...c, index: renumber.get(c.index) ?? c.index })).sort((a, b) => a.index - b.index)
    set(s => ({
      ...structural(s, apply),
      // The step the move pushed: undoing it puts the old order back, and the notes with it.
      past: s.past.length ? [...s.past.slice(0, -1), { ...s.past[s.past.length - 1], edit }] : s.past,
      comments: reanchor(s.comments, edit.op),
      proposals: reanchor(s.proposals, edit.op),
      authors: reanchor(s.authors, edit.op),
      anchorOps: [...s.anchorOps, edit.op],
      renumbered: s.renumbered + 1,
      selected: s.selected === null ? null : followAnchor(edit.op, s.selected),
      block: s.block.map(n => renumber.get(n) ?? n),
    }))
    return renumber
  },

  splitSubtitle: (index, atSec) => {
    const edit = splitAnchors(index)
    get().pushUndo(edit)
    set(s => ({
      ...structural(s, subs => splitCue(subs, index, atSec)),
      comments: reanchor(s.comments, edit.op),
      proposals: reanchor(s.proposals, edit.op),
      authors: reanchor(s.authors, edit.op),
      anchorOps: [...s.anchorOps, edit.op],
      renumbered: s.renumbered + 1,
    }))
  },

  deleteSubtitle: index => {
    const edit = deleteAnchors(index)
    get().pushUndo(edit)
    set(s => ({
      ...structural(s, subs => deleteCue(subs, index)),
      comments: reanchor(s.comments, edit.op),
      proposals: reanchor(s.proposals, edit.op),
      authors: reanchor(s.authors, edit.op),
      anchorOps: [...s.anchorOps, edit.op],
      renumbered: s.renumbered + 1,
    }))
  },

  setBackTranslation: (lang, subs) => set(s => ({
    backTranslations: { ...s.backTranslations, [lang]: subs },
  })),

  setReviewNotes: (lang, notes) => set(s => ({
    reviewNotes: { ...s.reviewNotes, [lang]: notes },
  })),

  clearReviewNotes: lang => set(s => {
    const reviewNotes = { ...s.reviewNotes }
    delete reviewNotes[lang]
    return { reviewNotes }
  }),

  clearBackTranslation: lang => set(s => {
    const bt = { ...s.backTranslations }
    delete bt[lang]
    return { backTranslations: bt }
  }),

  closeTab: lang => set(s => {
    const translations   = { ...s.translations };    delete translations[lang]
    const backTranslations = { ...s.backTranslations }; delete backTranslations[lang]
    const reviewNotes = { ...s.reviewNotes }; delete reviewNotes[lang]
    return {
      translations,
      backTranslations,
      reviewNotes,
      activeTab: s.activeTab === lang ? 'source' : s.activeTab,
    }
  }),

  moveLang: (lang, to) => set(s => {
    const was = Object.keys(s.translations)
    const order = was.filter(l => l !== lang)
    order.splice(Math.max(0, Math.min(to, order.length)), 0, lang)
    if (!was.includes(lang) || order.every((l, i) => l === was[i])) return {}
    return { translations: inOrder(s.translations, order), dirty: s.dirty || s.subtitles.length > 0 }
  }),

  switchToTab: tab => set({ activeTab: tab }),
  selected: null,
  select: index => set({ selected: index }),
  block: [],
  setBlock: block => set({ block }),
  // Part of the work, so unsaved once there is work to save; before the first
  // cue there is nothing to save them with yet.
  setSettings: patch => set(s => ({ settings: { ...s.settings, ...patch }, dirty: s.dirty || s.subtitles.length > 0 })),
  setViewMode:      mode => set({ viewMode: mode }),
  setSrcLang:       l    => set(s => ({ srcLang: l, dirty: s.dirty || s.subtitles.length > 0 })),
  setTgtLang:       l    => set({ tgtLang: l }),
  setAllowRephrase: v    => set({ allowRephrase: v }),

  // Not part of the undo history: the history is for the cues, and a table of
  // terminology is edited a field at a time by somebody who can see it.
  // `dirty` too, so the unsaved dot appears: the terms are part of the work even
  // though they are written to a different row.
  setGlossary: entries => set({ glossary: entries, glossaryDirty: true, dirty: true }),

  setTranslateJob:    j => set(s => ({ translateJob:    { ...s.translateJob,    ...j } })),
  setBackTranslateJob:j => set(s => ({ backTranslateJob:{ ...s.backTranslateJob,...j } })),
  setReviewJob:       j => set(s => ({ reviewJob:       { ...s.reviewJob,       ...j } })),
  setTranscribeJob:   j => set(s => ({ transcribeJob:   { ...s.transcribeJob,   ...j } })),

}))

/** The project's terms, its client's and the organisation's: what every check and every request obeys. */
export const termsInForce = (s: Pick<AppState, 'glossary' | 'client' | 'org'>): GlossaryEntry[] =>
  mergeGlossaries(s.glossary, s.client?.glossary, s.org?.glossary)

/**
 * The checks one track is held to: the sequence's own limits, and the glossary
 * for a translation only. One place, so the table and the waveform colour the
 * same cue the same way.
 */
export const qualityOf = (
  s: Pick<AppState, 'settings' | 'glossary' | 'client' | 'org'>,
  track: Subtitle[],
  isSource: boolean,
) => qcTrack(track, qcFor(s.settings), isSource ? [] : termsInForce(s))

/** Whether another sequence has been opened since `epoch` was read: a job's answer is then not for this one. */
export const reopened = (epoch: number): boolean => useSubtitleStore.getState().epoch !== epoch

/** Whether cue numbers have moved since `renumbered` was read: a job's answer by number is then misplaced. */
export const renumberedSince = (renumbered: number): boolean => useSubtitleStore.getState().renumbered !== renumbered

/**
 * Whether the person at the keyboard may do what only the open sequence's
 * administrator does. A sequence not saved yet is theirs: saving makes them its
 * maker. The server asks the same question and has the last word.
 */
export function canAdmin(st: Pick<AppState, 'me' | 'admin' | 'sequenceId'>): boolean {
  if (!st.me) return false
  return !st.sequenceId || canAdminSequence({ userId: st.me.id, role: st.me.role }, st.admin.id)
}
