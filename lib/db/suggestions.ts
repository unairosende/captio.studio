import { applyTextEdits, readCues, trackIn, type TextEdit, type Translations } from '../subtitles/data.ts'
import type { Subtitle } from '../subtitles/types.ts'
import { readMarks, writeMarks } from './authors.ts'
import { isUuid, query, requireOrg, transaction } from './client.ts'
import { ConflictError, type SequenceRow } from './sequences.ts'

/**
 * What a client proposes through a review link, until the team applies it.
 *
 * A guest's correction does not touch the sequence: it waits here, one row per
 * guest, cue and language, next to what the line said when they proposed it.
 * The team sees them in the review view and takes them in with «Aplicar
 * feedback», which writes them all into the sequence in one save and numbers
 * it — v02, with v01 the sequence before the first round — so going back is
 * restoring a version, as with any other.
 *
 * Proposals point at cue numbers, and lib/db/comments.ts applyAnchorOps moves
 * them when a cue is split or deleted, in the same transaction as the cues.
 *
 * An applied proposal keeps its row, with `applied_at`, as the record of what
 * the client changed: the editor paints those lines (listProposals). Pending is
 * `applied_at is null`, and everything else here reads only those.
 */

export interface SuggestionRow {
  id: string
  lang: string
  cue_index: number
  text: string
  /** What the line said when it was proposed: when it no longer does, the team changed it since. */
  base_text: string
  guest_id: string
  author_name: string
  updated_at: string
}

const textOf = (subtitles: Subtitle[], translations: Translations, lang: string, index: number) =>
  (lang === 'source' ? subtitles : trackIn(translations, lang))?.find(c => c.index === index)?.text

/**
 * Record a guest's corrections as proposals, and return every pending one on
 * the sequence. A line put back the way it was withdraws the proposal; a line
 * proposed again replaces the guest's earlier proposal for it.
 *
 * Throws UnknownCueError, before writing anything, for a cue or language that
 * is not there — the same check, and the same 400, as a direct edit. Throws
 * ConflictError when `expectedVersion` is given and the team has saved since:
 * the guest's cue numbers are from the page they loaded, and a split since
 * then would put the proposal on the line below the one they corrected.
 */
export async function proposeEdits(
  orgId: string,
  sequenceId: string,
  guestId: string,
  edits: TextEdit[],
  expectedVersion?: number,
): Promise<SuggestionRow[] | null> {
  if (!isUuid(sequenceId)) return null
  const found = await transaction(async run => {
    // Shared lock: a save cannot renumber the cues between this read and the inserts.
    const [current] = await run<{ data: unknown; version: number }>(
      `select data, version from sequences where org_id = $1 and id = $2 for share`,
      [requireOrg(orgId), sequenceId],
    )
    if (!current) return false
    if (expectedVersion !== undefined && current.version !== expectedVersion) throw new ConflictError()
    const { subtitles, translations } = readCues(current.data)
    applyTextEdits(subtitles, translations, edits)

    for (const e of edits) {
      await run(
        `delete from review_suggestions
          where org_id = $1 and sequence_id = $2 and guest_id = $3 and lang = $4 and cue_index = $5
            and applied_at is null`,
        [requireOrg(orgId), sequenceId, guestId, e.lang, e.index],
      )
      const base = textOf(subtitles, translations, e.lang, e.index) ?? ''
      if (e.text === base) continue
      await run(
        `insert into review_suggestions (org_id, sequence_id, guest_id, lang, cue_index, text, base_text)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [requireOrg(orgId), sequenceId, guestId, e.lang, e.index, e.text, base],
      )
    }
    return true
  })
  return found ? listSuggestions(orgId, sequenceId) : null
}

/** Every pending proposal on a sequence, in sheet order, with who made it. */
export async function listSuggestions(orgId: string, sequenceId: string): Promise<SuggestionRow[]> {
  return proposals(orgId, sequenceId, true)
}

/**
 * Every proposal the editor marks: those waiting and those already applied,
 * which stay as the record of the lines the client changed. Team only: the
 * client's own view reads listSuggestions.
 */
export async function listProposals(orgId: string, sequenceId: string): Promise<(SuggestionRow & { applied_at: string | null })[]> {
  return proposals(orgId, sequenceId, false)
}

async function proposals(orgId: string, sequenceId: string, pendingOnly: boolean): Promise<(SuggestionRow & { applied_at: string | null })[]> {
  if (!isUuid(sequenceId)) return []
  return query(
    `select s.id, s.lang, s.cue_index, s.text, s.base_text, s.guest_id, g.name as author_name, s.updated_at, s.applied_at
       from review_suggestions s
       join review_guests g on g.id = s.guest_id and g.org_id = s.org_id
      where s.org_id = $1 and s.sequence_id = $2 and (not $3 or s.applied_at is null)
      order by s.cue_index, s.lang, s.updated_at`,
    [requireOrg(orgId), sequenceId, pendingOnly],
  )
}

export async function countSuggestions(orgId: string, sequenceId: string): Promise<number> {
  if (!isUuid(sequenceId)) return 0
  const rows = await query<{ n: number }>(
    `select count(*)::int as n from review_suggestions where org_id = $1 and sequence_id = $2 and applied_at is null`,
    [requireOrg(orgId), sequenceId],
  )
  return rows[0]?.n ?? 0
}

/** The team says no to one pending proposal. One already applied is history, not a proposal. */
export async function discardSuggestion(orgId: string, sequenceId: string, id: string): Promise<boolean> {
  if (!isUuid(id) || !isUuid(sequenceId)) return false
  const rows = await query<{ id: string }>(
    `delete from review_suggestions where org_id = $1 and sequence_id = $2 and id = $3 and applied_at is null returning id`,
    [requireOrg(orgId), sequenceId, id],
  )
  return rows.length > 0
}

export interface AppliedFeedback {
  sequence: SequenceRow
  /** The number the version after it got: 2 for v02. */
  milestone: number
  applied: number
  /** What was written, and which proposals it came from: the editor does the same to its copy. */
  edits: TextEdit[]
  ids: string[]
}

/**
 * Proposals accepted one by one go into one numbered version: the latest one,
 * while it is this person's round of feedback, nothing was saved after it, and
 * it began this recently. Otherwise every line accepted would be a v0N.
 */
const ROUND_MINUTES = 60
const ROUND_NOTE = 'Feedback aplicado'

/**
 * «Aplicar feedback»: every pending proposal written into the sequence in one
 * save, numbered, and marked applied.
 *
 * The first time, the sequence as it stood is kept first as v01, so the round
 * can always be undone by restoring it; the save with the feedback is v02, the
 * next round v03. Two guests proposing the same line: the later one wins, and
 * the team saw both in the list before pressing. A proposal for a cue that no
 * longer exists is dropped with the rest. One arriving while this runs is not
 * among those read, so it stays pending.
 *
 * `ids` are the proposals the team had on screen when they pressed: one a
 * client rewrote since is a new row, not among them, and stays pending rather
 * than going into the version unseen. Left out, every pending one is applied.
 *
 * Null when the sequence is not this organisation's; `applied: 0` with no
 * version made when there was nothing to apply.
 */
export async function applyFeedback(
  orgId: string,
  sequenceId: string,
  userId: string,
  ids?: string[],
): Promise<AppliedFeedback | null> {
  if (!isUuid(sequenceId)) return null
  return transaction(async run => {
    // Locked: a save landing between reading the cues and writing them back
    // would be overwritten without a conflict.
    const [sequence] = await run<SequenceRow>(
      `select * from sequences where org_id = $1 and id = $2 for update`,
      [requireOrg(orgId), sequenceId],
    )
    if (!sequence) return null

    const pending = await run<SuggestionRow>(
      `select s.id, s.lang, s.cue_index, s.text, s.base_text, s.guest_id, g.name as author_name, s.updated_at
         from review_suggestions s
         join review_guests g on g.id = s.guest_id and g.org_id = s.org_id
        where s.org_id = $1 and s.sequence_id = $2 and s.applied_at is null
          and ($3::uuid[] is null or s.id = any($3::uuid[]))
        order by s.updated_at`,
      [requireOrg(orgId), sequenceId, ids ? ids.filter(isUuid) : null],
    )
    if (!pending.length) return { sequence, milestone: 0, applied: 0, edits: [], ids: [] }

    const { subtitles, translations } = readCues(sequence.data)
    const landing = pending.filter(p => textOf(subtitles, translations, p.lang, p.cue_index) !== undefined)
    const edits = landing.map(p => ({ lang: p.lang, index: p.cue_index, text: p.text }))
    const next = applyTextEdits(subtitles, translations, edits)

    const [{ last }] = await run<{ last: number }>(
      `select coalesce(max(milestone), 0)::int as last from sequence_versions where org_id = $1 and sequence_id = $2`,
      [requireOrg(orgId), sequenceId],
    )
    const [round] = await run<{ id: string; created_at: string }>(
      `select id, created_at from sequence_versions
        where org_id = $1 and sequence_id = $2
          and id = (select id from sequence_versions where org_id = $1 and sequence_id = $2
                     order by created_at desc, milestone desc nulls last limit 1)
          and milestone > 1 and created_by = $3 and note like $4
          and created_at > now() - make_interval(mins => $5)`,
      [requireOrg(orgId), sequenceId, userId, `${ROUND_NOTE}%`, ROUND_MINUTES],
    )
    const snapshot = (milestone: number, note: string) =>
      run(
        `insert into sequence_versions (org_id, sequence_id, data, version, created_by, note, milestone)
         select org_id, id, data, version, $3, $4, $5 from sequences where org_id = $1 and id = $2`,
        [requireOrg(orgId), sequenceId, userId, note, milestone],
      )
    if (last === 0) await snapshot(1, 'Antes del feedback')

    const [updated] = await run<SequenceRow>(
      `update sequences set data = $3 where org_id = $1 and id = $2 returning *`,
      [requireOrg(orgId), sequenceId, JSON.stringify({ ...(sequence.data as Record<string, unknown>), ...next })],
    )

    // The words are the client's, whoever pressed the button (lib/subtitles/authors.ts).
    const prev = await readMarks(run, orgId, sequenceId)
    const marks = new Map(prev.map(m => [`${m.lang}\u0000${m.cue_index}`, m]))
    const at = new Date().toISOString()
    for (const p of landing) {
      marks.set(`${p.lang}\u0000${p.cue_index}`, { cue_index: p.cue_index, lang: p.lang, author_id: null, guest_id: p.guest_id, at })
    }
    await writeMarks(run, orgId, sequenceId, prev, [...marks.values()])

    // Kept, applied: the record of which lines the client changed. A proposal
    // for a cue gone since went nowhere, so it goes.
    await run(
      `update review_suggestions set applied_at = now() where org_id = $1 and sequence_id = $2 and id = any($3::uuid[])`,
      [requireOrg(orgId), sequenceId, landing.map(p => p.id)],
    )
    await run(
      `delete from review_suggestions where org_id = $1 and sequence_id = $2 and id = any($3::uuid[]) and applied_at is null`,
      [requireOrg(orgId), sequenceId, pending.map(p => p.id)],
    )

    // The note counts the whole round: what this press applied and, continuing
    // one, what the earlier presses did (applied_at is their transaction's now()).
    const [{ n, names }] = await run<{ n: number; names: string }>(
      `select count(*)::int as n, string_agg(distinct g.name, ', ') as names
         from review_suggestions s
         join review_guests g on g.id = s.guest_id and g.org_id = s.org_id
        where s.org_id = $1 and s.sequence_id = $2
          and (s.id = any($3::uuid[]) or ($4::timestamptz is not null and s.applied_at >= $4::timestamptz))`,
      [requireOrg(orgId), sequenceId, landing.map(p => p.id), round?.created_at ?? null],
    )
    const note = `${ROUND_NOTE} · ${n === 1 ? '1 cambio' : `${n} cambios`} de ${names ?? 'el cliente'}`

    let milestone = Math.max(last, 1) + 1
    if (round) {
      milestone = last
      await run(
        `update sequence_versions v set data = s.data, version = s.version, note = $4
           from sequences s
          where v.org_id = $1 and v.id = $3 and s.org_id = $1 and s.id = $2`,
        [requireOrg(orgId), sequenceId, round.id, note],
      )
    } else {
      await snapshot(milestone, note)
    }

    return { sequence: updated, milestone, applied: edits.length, edits, ids: landing.map(p => p.id) }
  })
}
