/**
 * Comments, and the renumberings they have to survive.
 *
 * These live outside `lib/db` because the store needs them too, and `lib/db`
 * reaches for `pg` on import — which the browser bundle and `node --test` both
 * do without.
 */

/** A comment as the editor receives it. */
export interface ProjectComment {
  id: string
  cue_index: number
  lang: string | null
  body: string
  /** The user who wrote it, or null when a client did through a review link. */
  author_id: string | null
  /** The client who wrote it, or null when a user did. */
  guest_id: string | null
  author_name: string | null
  resolved: boolean
  /** ISO-8601, straight from `timestamptz`. */
  resolved_at: string | null
  created_at: string
}

/**
 * A client's correction, as the editor marks it: waiting while `applied_at` is
 * null, then — applied — the record that the client changed that line. Read
 * only here; it is applied or discarded in the review view.
 */
export interface Proposal {
  id: string
  /** 'source', or the translation's key. */
  lang: string
  cue_index: number
  text: string
  /** What the line said when it was proposed. */
  base_text: string
  author_name: string
  applied_at: string | null
}

/** Who last wrote a line, as the editor shows it (lib/db/authors.ts). */
export interface CueAuthor {
  cue_index: number
  /** 'source', or the translation's key. */
  lang: string
  name: string | null
  /** The client, through a review link. */
  guest: boolean
  at: string
}

/**
 * One structural edit, described so the anchors can follow it.
 *
 * Comments point at a cue *number*, and cue numbers are positional: splitting
 * cue 7 makes a new cue 8 and pushes everything below it down one. Unless the
 * same save moves the anchors, every note under the edit ends up quoting a line
 * nobody wrote.
 */
export interface AnchorOp {
  /** Comments on this cue go with it. Set when a cue is deleted outright. */
  dropIndex?: number
  fromIndex: number
  delta: number
  /**
   * A reorder rather than a shift: [old number, new number] for every cue that
   * changed place, when cues moved in time past each other — a new cut of the
   * film, a block dragged along the timeline. `delta` is 0 alongside it.
   */
  moves?: [number, number][]
}

/** Where an anchor on cue `n` is after `op`; null when its cue was deleted. */
export function followAnchor(op: AnchorOp, n: number): number | null {
  if (op.dropIndex === n) return null
  if (op.moves) return op.moves.find(([from]) => from === n)?.[1] ?? n
  return n >= op.fromIndex ? n + op.delta : n
}

/** The shift and the shift that takes it back, recorded together so undo can replay it. */
export interface AnchorEdit {
  op: AnchorOp
  undo: AnchorOp
}

export const splitAnchors = (index: number): AnchorEdit => ({
  op:   { fromIndex: index + 1, delta:  1 },
  undo: { fromIndex: index + 1, delta: -1 },
})

/** Cues that changed places: every note goes with its cue, and comes back with it on undo. */
export const reorderAnchors = (moves: [number, number][]): AnchorEdit => ({
  op:   { fromIndex: 0, delta: 0, moves },
  undo: { fromIndex: 0, delta: 0, moves: moves.map(([from, to]) => [to, from]) },
})

/**
 * Deleting a cue takes its own notes with it.
 *
 * The undo shift puts the numbering back but not the notes: by the time an undo
 * reaches the database those rows are gone. Keeping them would mean tombstones,
 * which is a lot of machinery for a case that ends in "I meant to delete it".
 */
export const deleteAnchors = (index: number): AnchorEdit => ({
  op:   { dropIndex: index, fromIndex: index + 1, delta: -1 },
  undo: { fromIndex: index, delta: 1 },
})
