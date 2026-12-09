import type { AnchorOp } from '../../types/comment.ts'
import { query, queryOne, requireOrg } from './client.ts'

export type { AnchorOp }

export interface CommentRow {
  id: string
  org_id: string
  sequence_id: string
  cue_index: number
  lang: string | null
  body: string
  /** The user who wrote it — or null when a guest did (see `guest_id`). */
  author_id: string | null
  /** The client who wrote it through a review link, if a client did. */
  guest_id: string | null
  resolved: boolean
  resolved_at: string | null
  created_at: string
}

/** A comment as the editor shows it: the author is a person, not an id. */
export interface CommentWithAuthor extends CommentRow {
  author_name: string | null
}

/**
 * Who is acting: a signed-in user or a guest holding a review link.
 *
 * Passed to the mutations that care who you are, so "only the author may delete"
 * means the same thing whichever kind of author wrote the note.
 */
export type CommentActor = { userId: string } | { guestId: string }

/**
 * Every comment on a sequence, oldest first within each cue.
 *
 * The author is joined in rather than looked up by the caller: a thread of six
 * notes would otherwise be six queries, and printing `user_01H9…` over somebody's
 * note is no better than printing nothing.
 */
export async function listComments(
  orgId: string,
  sequenceId: string,
): Promise<CommentWithAuthor[]> {
  return query<CommentWithAuthor>(
    `select c.*, coalesce(u."name", g.name) as author_name
       from comments c
       left join "user" u on u."id" = c.author_id
       left join review_guests g on g.id = c.guest_id and g.org_id = c.org_id
      where c.org_id = $1 and c.sequence_id = $2
      order by c.cue_index, c.created_at`,
    [requireOrg(orgId), sequenceId],
  )
}

export async function createComment(
  orgId: string,
  input: {
    sequenceId: string
    cueIndex: number
    lang?: string | null
    body: string
    /** One of the two. The check constraint refuses a note nobody wrote. */
    authorId?: string | null
    guestId?: string | null
  },
): Promise<CommentRow> {
  const rows = await query<CommentRow>(
    `insert into comments (org_id, sequence_id, cue_index, lang, body, author_id, guest_id)
     values ($1, $2, $3, $4, $5, $6, $7)
     returning *`,
    [
      requireOrg(orgId),
      input.sequenceId,
      input.cueIndex,
      input.lang ?? null,
      input.body,
      input.authorId ?? null,
      input.guestId ?? null,
    ],
  )
  return rows[0]
}

/**
 * Settle a note, or reopen it.
 *
 * Scoped by sequence as well as by organisation. The organisation is no longer
 * the narrowest door into these rows: a guest holds one project, and matching
 * on the sequence in the URL is what keeps them from reaching a note on
 * another of the same productora's projects by guessing its id.
 */
export async function setCommentResolved(
  orgId: string,
  sequenceId: string,
  id: string,
  resolved: boolean,
): Promise<CommentRow | null> {
  return queryOne<CommentRow>(
    `update comments
        set resolved = $4, resolved_at = case when $4 then now() else null end
      where org_id = $1 and sequence_id = $2 and id = $3
      returning *`,
    [requireOrg(orgId), sequenceId, id, resolved],
  )
}

/** Only the author may delete their own comment; org scope alone is not enough. */
export async function deleteComment(
  orgId: string,
  sequenceId: string,
  id: string,
  by: CommentActor,
): Promise<boolean> {
  const rows =
    'userId' in by
      ? await query<{ id: string }>(
          `delete from comments
            where org_id = $1 and sequence_id = $2 and id = $3 and author_id = $4
            returning id`,
          [requireOrg(orgId), sequenceId, id, by.userId],
        )
      : await query<{ id: string }>(
          `delete from comments
            where org_id = $1 and sequence_id = $2 and id = $3 and guest_id = $4
            returning id`,
          [requireOrg(orgId), sequenceId, id, by.guestId],
        )
  return rows.length > 0
}

// ── Anchors ────────────────────────────────────────────────────────────────

/** Accepts the transaction-scoped runner so anchors move with the cues or not at all. */
type Run = typeof query

export async function shiftCommentAnchors(
  orgId: string,
  sequenceId: string,
  fromIndex: number,
  delta: number,
  run: Run = query,
): Promise<number> {
  const rows = await run<{ id: string }>(
    `update comments set cue_index = cue_index + $4
      where org_id = $1 and sequence_id = $2 and cue_index >= $3
      returning id`,
    [requireOrg(orgId), sequenceId, fromIndex, delta],
  )
  return rows.length
}

export async function dropCommentsForCue(
  orgId: string,
  sequenceId: string,
  cueIndex: number,
  run: Run = query,
): Promise<number> {
  const rows = await run<{ id: string }>(
    `delete from comments where org_id = $1 and sequence_id = $2 and cue_index = $3 returning id`,
    [requireOrg(orgId), sequenceId, cueIndex],
  )
  return rows.length
}

/**
 * Replay the editor's structural edits over the anchors — comments and the
 * clients' pending proposals — in the order they happened.
 *
 * ponytail: deleting a cue takes its comments with it, and undoing the delete does
 * not bring them back — the rows are gone by the time the undo is saved. Restoring
 * them would mean keeping tombstones; worth it only once somebody complains.
 */
export async function applyAnchorOps(
  orgId: string,
  sequenceId: string,
  ops: AnchorOp[],
  run: Run = query,
): Promise<void> {
  for (const op of ops) {
    if (op.moves) {
      await moveAnchors(orgId, sequenceId, op.moves.map(m => m[0]), op.moves.map(m => m[1]), run)
      continue
    }
    if (op.dropIndex !== undefined) {
      await dropCommentsForCue(orgId, sequenceId, op.dropIndex, run)
      // A client's proposal for a cue that is gone has nothing left to change.
      await run(
        `delete from review_suggestions where org_id = $1 and sequence_id = $2 and cue_index = $3`,
        [requireOrg(orgId), sequenceId, op.dropIndex],
      )
    }
    if (op.delta !== 0) {
      await shiftCommentAnchors(orgId, sequenceId, op.fromIndex, op.delta, run)
      // Proposals point at cue numbers exactly as notes do (lib/db/suggestions.ts).
      await run(
        `update review_suggestions set cue_index = cue_index + $4
          where org_id = $1 and sequence_id = $2 and cue_index >= $3`,
        [requireOrg(orgId), sequenceId, op.fromIndex, op.delta],
      )
    }
  }
}

/**
 * Move comment and proposal anchors to where their cue went, by its start time.
 *
 * For a write that changes how many cues there are without saying how — a
 * restored version, or «Sobrescribir» over somebody else's split: the numbers
 * moved and no anchor op says by how much. A cue keeps its start time through
 * being renumbered, so an anchor follows the cue that now starts where its own
 * did. One whose cue is gone, or starts somewhere else now, stays where it was.
 * One statement per table, so two anchors trading places cannot collide.
 */
export async function remapAnchorsByTiming(
  orgId: string,
  sequenceId: string,
  before: { index: number; start: string }[],
  after: { index: number; start: string }[],
  run: Run = query,
): Promise<void> {
  const now = new Map<string, number>()
  for (const c of after) if (!now.has(c.start)) now.set(c.start, c.index)
  const from: number[] = []
  const to: number[] = []
  for (const c of before) {
    const n = now.get(c.start)
    if (n !== undefined && n !== c.index) { from.push(c.index); to.push(n) }
  }
  await moveAnchors(orgId, sequenceId, from, to, run)
}

/**
 * Comment and proposal anchors from cue `from[i]` to cue `to[i]`. One
 * statement per table, so two anchors trading places cannot collide.
 */
async function moveAnchors(orgId: string, sequenceId: string, from: number[], to: number[], run: Run): Promise<void> {
  if (!from.length) return
  const params = [requireOrg(orgId), sequenceId, from, to]
  await run(
    `update comments c set cue_index = m.to_index
       from unnest($3::int[], $4::int[]) as m(from_index, to_index)
      where c.org_id = $1 and c.sequence_id = $2 and c.cue_index = m.from_index`,
    params,
  )
  await run(
    `update review_suggestions s set cue_index = m.to_index
       from unnest($3::int[], $4::int[]) as m(from_index, to_index)
      where s.org_id = $1 and s.sequence_id = $2 and s.cue_index = m.from_index`,
    params,
  )
}

/** A track longer than this is not one the editor holds; neither is a reorder of it. */
const MAX_MOVES = 20_000

/**
 * A reorder, or null: pairs of cue numbers in which every number a cue leaves
 * is one another cue arrives at. Anything else would pile one cue's notes onto
 * another's, which no move in time does.
 */
function readMoves(value: unknown): [number, number][] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_MOVES) return null
  const from = new Set<number>()
  const to = new Set<number>()
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) return null
    const [a, b] = pair
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1 || from.has(a) || to.has(b)) return null
    from.add(a)
    to.add(b)
  }
  for (const n of from) if (!to.has(n)) return null
  return value as [number, number][]
}

/** Reject anything that is not a shift or a reorder the editor could have produced. */
export function parseAnchorOps(value: unknown): AnchorOp[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw): AnchorOp[] => {
    if (!raw || typeof raw !== 'object') return []
    const { dropIndex, fromIndex, delta, moves } = raw as Record<string, unknown>
    if (moves !== undefined) {
      const pairs = readMoves(moves)
      return pairs ? [{ fromIndex: 0, delta: 0, moves: pairs }] : []
    }
    if (!Number.isInteger(fromIndex) || !Number.isInteger(delta)) return []
    // A cue moves by one place at a time; anything larger is not an edit the
    // editor makes, and a stray thousand would scatter a sequence's notes.
    if (Math.abs(delta as number) !== 1) return []
    return [{
      ...(Number.isInteger(dropIndex) ? { dropIndex: dropIndex as number } : {}),
      fromIndex: fromIndex as number,
      delta: delta as number,
    }]
  })
}
