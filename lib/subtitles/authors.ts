import { trackIn, type SequenceCues } from './data.ts'
import type { Subtitle } from './types.ts'

/**
 * Who last wrote each line: one mark per cue and language.
 *
 * Worked out on the server from the track before a save and the track after
 * it, never taken from the editor: a cell whose text changed belongs to
 * whoever saved, one that did not keeps its mark, wherever its cue moved to.
 * Timings are not writing, so retiming changes nobody's mark. What the machine
 * wrote — transcription, translation — is nobody's: a line whose text is its
 * `machine` carries no mark until a person changes it.
 *
 * Pure, so the save, the first-open rebuild from history and the tests run the
 * same rule.
 */

export interface Mark {
  cue_index: number
  /** As TextEdit says it: 'source', or the translation's key. */
  lang: string
  /** A member of the team, or… */
  author_id: string | null
  /** …the client, through a review link. Exactly one of the two is set. */
  guest_id: string | null
  at: string
}

/** Who is saving. Neither set — or null — means nobody to credit. */
export type Writer = { userId?: string | null; guestId?: string | null }

/** The editor's record of a split or a delete: types/comment.ts AnchorOp. */
export interface Shift {
  dropIndex?: number
  fromIndex: number
  delta: number
}

const key = (lang: string, cue: number) => `${lang}\u0000${cue}`

/**
 * Where each cue of the old track sits in the new one: old number → new number.
 *
 * The editor's shifts say exactly, replayed as applyAnchorOps replays them on
 * the comments. Without them — a restore, «Sobrescribir», the history — the
 * same count means the same numbers, and a different count is followed by
 * start time, as remapAnchorsByTiming does. A cue whose start is gone is gone.
 */
export function followCues(
  before: Pick<Subtitle, 'index' | 'start'>[],
  after: Pick<Subtitle, 'index' | 'start'>[],
  shifts: Shift[],
): Map<number, number> {
  const moved = new Map<number, number>()
  if (shifts.length) {
    for (const c of before) {
      let n: number | null = c.index
      for (const op of shifts) {
        if (op.dropIndex === n) n = null
        else if (n !== null && n >= op.fromIndex) n += op.delta
      }
      if (n !== null) moved.set(c.index, n)
    }
  } else if (before.length === after.length) {
    for (const c of before) moved.set(c.index, c.index)
  } else {
    const at = new Map<string, number>()
    for (const c of after) if (!at.has(c.start)) at.set(c.start, c.index)
    for (const c of before) {
      const n = at.get(c.start)
      if (n !== undefined) moved.set(c.index, n)
    }
  }
  return moved
}

/** Every language of a track, the original first. */
const tracks = (cues: SequenceCues): [string, Subtitle[]][] => [['source', cues.subtitles], ...Object.entries(cues.translations)]

/**
 * The marks after a save: kept where the text is the same, the writer's where
 * it changed, none where the machine's words are back or nobody is credited
 * (an import, a restore).
 */
export function stampAuthors(
  prev: Mark[],
  before: SequenceCues,
  after: SequenceCues,
  shifts: Shift[],
  by: Writer | null,
  at: string,
): Mark[] {
  const from = new Map<number, number>()
  for (const [o, n] of followCues(before.subtitles, after.subtitles, shifts)) if (!from.has(n)) from.set(n, o)
  const had = new Map(prev.map(m => [key(m.lang, m.cue_index), m]))
  const writer = by?.userId ? { author_id: by.userId, guest_id: null } : by?.guestId ? { author_id: null, guest_id: by.guestId } : null

  const out: Mark[] = []
  for (const [lang, cues] of tracks(after)) {
    const old = lang === 'source' ? before.subtitles : trackIn(before.translations, lang) ?? []
    const was = new Map(old.map(c => [c.index, c.text]))
    for (const cue of cues) {
      const o = from.get(cue.index)
      if (o !== undefined && was.get(o) === cue.text) {
        const kept = had.get(key(lang, o))
        if (kept) out.push({ ...kept, cue_index: cue.index })
        continue
      }
      if (writer && cue.machine !== cue.text) out.push({ cue_index: cue.index, lang, ...writer, at })
    }
  }
  return out
}

/**
 * The track as the machine left it, where it says: what a sequence's first
 * save is compared with, so the lines a person corrected before it are theirs
 * and an imported file — which has no `machine` — is nobody's.
 */
export function asMachineWrote(cues: SequenceCues): SequenceCues {
  const back = (subs: Subtitle[]) => subs.map(c => (c.machine === undefined ? c : { ...c, text: c.machine }))
  return {
    subtitles: back(cues.subtitles),
    translations: Object.fromEntries(Object.entries(cues.translations).map(([l, subs]) => [l, back(subs)])),
  }
}

/** One saved version, as the rebuild reads it. */
export interface Saved {
  cues: SequenceCues
  created_by: string | null
  guest_id: string | null
  created_at: string
}

/** A client's proposal that was applied, as the rebuild reads it. */
export interface Applied {
  cue_index: number
  lang: string
  text: string
  guest_id: string
  applied_at: string
}

/**
 * The marks of a sequence that was written before anybody kept them, read
 * back from its saved versions.
 *
 * Each version is credited to whoever saved it, compared with the one before.
 * The first is compared with `baseline` — the last version older than the
 * window (the one just before it) — or, when there is none, with what the
 * machine wrote. Versions do
 * not record splits and deletes, so cues are followed by timing: approximate,
 * as agreed. The client's applied proposals were saved by whoever applied
 * them; a line still saying what the client proposed is the client's.
 */
export async function replayAuthors(
  baseline: SequenceCues | null,
  versions: Iterable<Saved> | AsyncIterable<Saved>,
  applied: Applied[],
  current: SequenceCues,
): Promise<Mark[]> {
  // One version at a time, oldest first: each is the whole track, so only the
  // one before it is kept.
  let marks: Mark[] = []
  let before: SequenceCues | null = null
  for await (const v of versions) {
    before ??= baseline ?? asMachineWrote(v.cues)
    marks = stampAuthors(marks, before, v.cues, [], { userId: v.created_by, guestId: v.guest_id }, v.created_at)
    before = v.cues
  }
  if (!before) return []
  // Nothing saved since the last version, normally; if something was, nobody is credited for it.
  marks = stampAuthors(marks, before, current, [], null, '')

  const text = new Map<string, string>()
  for (const [lang, cues] of tracks(current)) for (const c of cues) text.set(key(lang, c.index), c.text)
  const byCell = new Map(marks.map(m => [key(m.lang, m.cue_index), m]))
  for (const p of applied) {
    if (text.get(key(p.lang, p.cue_index)) !== p.text) continue
    byCell.set(key(p.lang, p.cue_index), { cue_index: p.cue_index, lang: p.lang, author_id: null, guest_id: p.guest_id, at: p.applied_at })
  }
  return [...byCell.values()]
}

/** What to delete and what to insert to turn `prev` into `next`. */
export function diffMarks(prev: Mark[], next: Mark[]): { gone: Mark[]; added: Mark[] } {
  const same = (a: Mark, b: Mark) => a.author_id === b.author_id && a.guest_id === b.guest_id && a.at === b.at
  const was = new Map(prev.map(m => [key(m.lang, m.cue_index), m]))
  const now = new Map(next.map(m => [key(m.lang, m.cue_index), m]))
  return {
    gone: prev.filter(m => { const n = now.get(key(m.lang, m.cue_index)); return !n || !same(m, n) }),
    added: next.filter(m => { const p = was.get(key(m.lang, m.cue_index)); return !p || !same(m, p) }),
  }
}
